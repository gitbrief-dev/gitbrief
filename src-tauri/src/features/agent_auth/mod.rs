mod accounts;
pub use accounts::{get_account_bot_status, list_bot_accounts, list_organization_bot_candidates};
mod cli;
mod github_api;
mod integrations;
mod jwt;
mod manifest_server;
mod store;

#[cfg(test)]
mod tests;

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use git2::{Branch, ErrorCode, Repository};
use tauri::Emitter;

use crate::contracts::{
    AgentBotStatus, AppError, CreateBotPullRequestRequest, CreateBotPullRequestResult,
    GitSyncResult, InstallCliHooksRequest, ManifestSetupReadyPayload, RegisterManualAppRequest,
    SetAgentHookPolicyRequest, StartManifestSetupRequest, TestAgentBotTokenRequest,
    TestAgentBotTokenResult, UninstallCliHooksRequest,
};
use crate::features::repo_graph::discover_repository;

use self::cli::is_cli_auth_401;
pub(crate) use self::cli::ASKPASS_TOKEN_ENV;
pub use self::cli::{run_headless_askpass, run_headless_cli};
use self::github_api::{
    acquire_installation_token, execute_with_installation_token_retry, AgentAuthContext,
    CreatePullRequestPayload, GitHubAppApi, ReqwestGitHubAppApi,
};
use self::integrations::{inspect_all_cli_hooks, install_cli_hook, uninstall_cli_hook};
use self::jwt::{current_unix_secs, generate_github_app_jwt};
use self::manifest_server::{
    cancel_active_manifest_setup, run_manifest_setup_default_timeout, BrowserLauncher,
    SystemBrowserLauncher,
};
use self::store::{
    global_token_cache, redact_secrets, validate_app_id, AgentAuthPaths, AgentBotConfig,
    DefaultAgentAuthPaths, SecretStore, SystemSecretStore, TokenCache,
};

/// Open the installation flow for a GitHub App without accepting an arbitrary external URL.
#[tauri::command]
#[specta::specta]
pub async fn open_agent_installation(url: String) -> Result<(), AppError> {
    let parsed = reqwest::Url::parse(&url).map_err(|e| AppError::IoError(e.to_string()))?;
    if parsed.origin().ascii_serialization() != "https://github.com"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || !parsed
            .path()
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-_".contains(&b))
    {
        return Err(AppError::IoError("GitHub の導入 URL が無効です".into()));
    }
    crate::run_blocking(move || {
        SystemBrowserLauncher
            .open_url(parsed.as_str())
            .map_err(AppError::IoError)
    })
    .await
}

pub const MANIFEST_READY_EVENT: &str = "agent-auth://manifest-ready";

/// Drop expired in-memory installation tokens during idle memory cleanup.
pub(crate) fn prune_idle_token_cache() -> usize {
    let Ok(now_secs) = current_unix_secs() else {
        return 0;
    };
    global_token_cache().prune_expired_in_memory(now_secs)
}

const BOT_GIT_PUSH_TIMEOUT: Duration = Duration::from_secs(180);

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(configured = tracing::field::Empty))]
pub async fn get_agent_bot_status() -> Result<AgentBotStatus, AppError> {
    let status = crate::run_blocking(|| {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        get_agent_bot_status_with_deps(&paths, &store, &api, &exe_path, false)
    })
    .await?;
    tracing::Span::current().record("configured", status.configured);
    Ok(status)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(configured = tracing::field::Empty, installations = tracing::field::Empty))]
pub async fn refresh_agent_bot_status() -> Result<AgentBotStatus, AppError> {
    let status = crate::run_blocking(|| {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        get_agent_bot_status_with_deps(&paths, &store, &api, &exe_path, true)
    })
    .await?;
    let span = tracing::Span::current();
    span.record("configured", status.configured);
    span.record("installations", status.installations.len());
    Ok(status)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(has_org = request.organization_login.as_deref().is_some_and(|s| !s.trim().is_empty())))]
pub async fn start_github_app_manifest_setup(
    app: tauri::AppHandle,
    request: StartManifestSetupRequest,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || start_github_app_manifest_setup_sync(&app, request)).await
}

fn start_github_app_manifest_setup_sync(
    app: &tauri::AppHandle,
    request: StartManifestSetupRequest,
) -> Result<AgentBotStatus, AppError> {
    let base = DefaultAgentAuthPaths;
    let paths = accounts::AccountPaths::new(&base, request.organization_login.as_deref())?;
    if AgentBotConfig::load(&paths)?.app_id.is_some() {
        return Err(AppError::GitError(
            "この導入先には既に App が登録されています。状態を更新して導入を続けてください。"
                .into(),
        ));
    }
    let store = SystemSecretStore::new(&paths);
    let cache = global_token_cache();
    let api = ReqwestGitHubAppApi::new();
    let browser = SystemBrowserLauncher;
    let exe_path = resolve_current_executable_path();

    let ctx = AgentAuthContext {
        paths: &paths,
        secret_store: &store,
        cache,
        api: &api,
    };

    let _conversion = run_manifest_setup_default_timeout(
        &ctx,
        &browser,
        &request,
        |payload: &ManifestSetupReadyPayload| {
            if let Err(err) = app.emit(MANIFEST_READY_EVENT, payload) {
                tracing::warn!(error = %err, "failed to emit manifest ready payload");
            }
        },
    )?;

    get_agent_bot_status_with_deps(&paths, &store, &api, &exe_path, true)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn cancel_github_app_manifest_setup() -> Result<(), AppError> {
    crate::run_blocking(cancel_active_manifest_setup).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(has_slug = request.app_slug.as_deref().is_some_and(|s| !s.trim().is_empty())))]
pub async fn register_github_app_manual(
    organization: Option<String>,
    request: RegisterManualAppRequest,
) -> Result<AgentBotStatus, AppError> {
    register_app(organization, request, RegistrationPurpose::Setup).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn connect_shared_bot(
    organization: String,
    request: RegisterManualAppRequest,
) -> Result<AgentBotStatus, AppError> {
    register_app(
        Some(organization),
        request,
        RegistrationPurpose::SharedOrganization,
    )
    .await
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RegistrationPurpose {
    Setup,
    SharedOrganization,
}

async fn register_app(
    organization: Option<String>,
    request: RegisterManualAppRequest,
    purpose: RegistrationPurpose,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || {
        let base = DefaultAgentAuthPaths;
        let paths = accounts::AccountPaths::new(&base, organization.as_deref())?;
        let store = SystemSecretStore::new(&paths);
        let cache = global_token_cache();
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        register_github_app_manual_with_deps(
            &paths, &store, cache, &api, &exe_path, &request, purpose,
        )
    })
    .await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn disconnect_agent_bot(
    organization: Option<String>,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || {
        let base = DefaultAgentAuthPaths;
        let paths = accounts::AccountPaths::new(&base, organization.as_deref())?;
        let store = SystemSecretStore::new(&paths);
        let cache = global_token_cache();
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        disconnect_agent_bot_with_deps(&paths, &store, cache, &api, &exe_path)
    })
    .await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(ok = tracing::field::Empty))]
pub async fn test_agent_bot_token(
    request: TestAgentBotTokenRequest,
) -> Result<TestAgentBotTokenResult, AppError> {
    let result = crate::run_blocking(move || {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let cache = global_token_cache();
        let api = ReqwestGitHubAppApi::new();
        test_agent_bot_token_with_deps(&paths, &store, cache, &api, &request.repo_path)
    })
    .await?;
    tracing::Span::current().record("ok", result.ok);
    Ok(result)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(clients_count = request.clients.len(), policy = ?request.policy))]
pub async fn install_agent_cli_hooks(
    request: InstallCliHooksRequest,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        install_agent_cli_hooks_with_deps(&paths, &store, &api, &exe_path, &request)
    })
    .await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(clients_count = request.clients.len()))]
pub async fn uninstall_agent_cli_hooks(
    request: UninstallCliHooksRequest,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        uninstall_agent_cli_hooks_with_deps(&paths, &store, &api, &exe_path, &request)
    })
    .await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(policy = ?request.policy))]
pub async fn set_agent_hook_policy(
    request: SetAgentHookPolicyRequest,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        set_agent_hook_policy_with_deps(&paths, &store, &api, &exe_path, &request)
    })
    .await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(action = "push_bot", ahead = tracing::field::Empty, behind = tracing::field::Empty))]
pub async fn push_branch_as_bot(repo_path: String) -> Result<GitSyncResult, AppError> {
    let result = crate::run_blocking(move || {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let cache = global_token_cache();
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        push_branch_as_bot_with_deps(&paths, &store, cache, &api, &exe_path, &repo_path, None)
    })
    .await?;
    let span = tracing::Span::current();
    span.record("ahead", result.ahead);
    span.record("behind", result.behind);
    Ok(result)
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all, fields(push_first = request.push_first, draft = request.draft, pr_number = tracing::field::Empty))]
pub async fn create_pull_request_as_bot(
    request: CreateBotPullRequestRequest,
) -> Result<CreateBotPullRequestResult, AppError> {
    let result = crate::run_blocking(move || {
        let paths = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&paths);
        let cache = global_token_cache();
        let api = ReqwestGitHubAppApi::new();
        let exe_path = resolve_current_executable_path();
        create_pull_request_as_bot_with_deps(&paths, &store, cache, &api, &exe_path, &request)
    })
    .await?;
    tracing::Span::current().record("pr_number", result.pr_number);
    Ok(result)
}

pub(crate) fn resolve_current_executable_path() -> String {
    std::env::current_exe()
        .ok()
        .map(|p| p.canonicalize().unwrap_or(p))
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "gitbrief".to_string())
}

pub(crate) fn get_agent_bot_status_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    refresh_remote: bool,
) -> Result<AgentBotStatus, AppError> {
    let mut config = AgentBotConfig::load(paths)?;
    let mut config_dirty = false;

    if refresh_remote {
        if let Ok(viewer) = api.fetch_viewer_login() {
            if config.viewer_login != viewer {
                config.viewer_login = viewer;
                config.viewer_login_updated_at = current_unix_secs().ok();
                config_dirty = true;
            }
        }
        if let Some(app_id) = config.app_id.clone() {
            if let Some(pem) = secret_store.load_private_key(&app_id, config.key_storage)? {
                let jwt = generate_github_app_jwt(&app_id, &pem)?;
                let app_info = api
                    .get_app(&jwt)
                    .map_err(|err| err.into_app_error("GitHub App 情報の取得に失敗しました"))?;
                let installations = api
                    .list_installations(&jwt)
                    .map_err(|err| err.into_app_error("GitHub App 導入状況の取得に失敗しました"))?;

                config.app_slug = Some(app_info.slug.clone());
                config.bot_actor_login = Some(format!("{}[bot]", app_info.slug));
                config.app_html_url = Some(app_info.html_url);
                config.install_app_url = Some(format!(
                    "https://github.com/apps/{}/installations/new",
                    app_info.slug
                ));
                config.installations = installations;
                config_dirty = true;
            }
        }
    } else if config.viewer_login.is_none() {
        if let Ok(Some(viewer)) = api.fetch_viewer_login() {
            config.viewer_login = Some(viewer);
            config.viewer_login_updated_at = current_unix_secs().ok();
            config_dirty = true;
        }
    }

    if config_dirty {
        config.save(paths)?;
    }

    let has_key = match config.app_id.as_deref() {
        Some(app_id) => match config.key_storage {
            Some(crate::contracts::KeyStorageBackend::ProtectedLocalFile) => secret_store
                .load_private_key(app_id, config.key_storage)?
                .is_some(),
            Some(_) => true,
            None => false,
        },
        None => false,
    };

    let cli_hooks = inspect_all_cli_hooks(paths);

    Ok(AgentBotStatus {
        configured: config.app_id.is_some() && has_key,
        app_id: config.app_id,
        app_slug: config.app_slug,
        bot_actor_login: config.bot_actor_login,
        app_html_url: config.app_html_url,
        install_app_url: config.install_app_url,
        key_storage: config.key_storage,
        viewer_login: config.viewer_login,
        policy: config.policy,
        installations: config.installations,
        cli_hooks,
        executable_path: exe_path.to_string(),
    })
}

pub(crate) fn register_github_app_manual_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    request: &RegisterManualAppRequest,
    purpose: RegistrationPurpose,
) -> Result<AgentBotStatus, AppError> {
    let app_id = validate_app_id(&request.app_id)?;
    let jwt = generate_github_app_jwt(&app_id, &request.private_key_pem)?;
    let app_info = api
        .get_app(&jwt)
        .map_err(|err| err.into_app_error("GitHub App の認証に失敗しました"))?;
    if app_info.organization_owned && paths.organization().is_none() {
        return Err(AppError::GitError(
            "組織所有の App です。導入先の Organization を選んでください。".into(),
        ));
    }
    if let Some(org) = paths.organization() {
        if !app_info.organization_owned
            || !app_info
                .owner_login
                .as_deref()
                .is_some_and(|owner| owner.eq_ignore_ascii_case(org))
        {
            return Err(AppError::GitError(format!(
                "この GitHub App の所有者が {org} と一致しません。"
            )));
        }
    }
    if !app_info.id.is_empty() && app_info.id != app_id {
        return Err(AppError::GitError(format!(
            "指定された App ID ({app_id}) と GitHub から返された App ID ({}) が一致しません。",
            app_info.id
        )));
    }
    let installations = match purpose {
        RegistrationPurpose::Setup => api.list_installations(&jwt).unwrap_or_default(),
        RegistrationPurpose::SharedOrganization => {
            let org = paths.organization().ok_or_else(|| {
                AppError::GitError("共通 Bot の Organization を選択してください。".into())
            })?;
            let installation = api.get_active_org_installation(&jwt, org).map_err(|err| {
                err.into_app_error(&format!(
                    "{org} への GitHub App のインストールを確認できませんでした"
                ))
            })?;
            vec![installation]
        }
    };

    let mut config = AgentBotConfig::load(paths)?;
    if config
        .app_id
        .as_deref()
        .is_some_and(|old_id| old_id != app_id)
    {
        return Err(AppError::GitError(
            "この導入先は別の App と連携済みです。先に対象を確認して連携解除してください。".into(),
        ));
    }
    cache.clear_app(paths, &app_id)?;

    let storage = secret_store.store_private_key(&app_id, &request.private_key_pem)?;
    let resolved_slug = if !app_info.slug.trim().is_empty() {
        app_info.slug
    } else {
        request
            .app_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&app_id)
            .to_string()
    };

    config.registered_owner = app_info.owner_login;
    config.app_id = Some(app_id);
    config.app_slug = Some(resolved_slug.clone());
    config.bot_actor_login = Some(format!("{resolved_slug}[bot]"));
    config.app_html_url = Some(app_info.html_url);
    config.install_app_url = Some(format!(
        "https://github.com/apps/{resolved_slug}/installations/new"
    ));
    config.key_storage = Some(storage);
    config.installations = installations;
    if config.viewer_login.is_none() {
        if let Ok(Some(viewer)) = api.fetch_viewer_login() {
            config.viewer_login = Some(viewer);
            config.viewer_login_updated_at = current_unix_secs().ok();
        }
    }
    config.save(paths)?;

    get_agent_bot_status_with_deps(paths, secret_store, api, exe_path, false)
}

pub(crate) fn disconnect_agent_bot_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    exe_path: &str,
) -> Result<AgentBotStatus, AppError> {
    let mut config = AgentBotConfig::load(paths)?;
    if let Some(app_id) = config.app_id.as_deref() {
        cache.clear_app(paths, app_id)?;
        secret_store.delete_private_key(app_id)?;
    }

    config.registered_owner = None;
    config.app_id = None;
    config.app_slug = None;
    config.bot_actor_login = None;
    config.app_html_url = None;
    config.install_app_url = None;
    config.key_storage = None;
    config.installations.clear();
    config.save(paths)?;

    get_agent_bot_status_with_deps(paths, secret_store, api, exe_path, false)
}

pub(crate) fn test_agent_bot_token_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    repo_path: &str,
) -> Result<TestAgentBotTokenResult, AppError> {
    let (_root, _remote_name, owner, repo) = resolve_repo_remote_and_slug(Path::new(repo_path))?;
    let ctx = AgentAuthContext {
        paths,
        secret_store,
        cache,
        api,
    };
    let (cached, bot_actor_login) = acquire_installation_token(&ctx, &owner, &repo, false)?;
    let repo_slug = format!("{owner}/{repo}");
    let message = format!(
        "リポジトリ {repo_slug} 向けに {bot_actor_login} の短期アクセストークン発給を確認しました（有効期限到来時・長期タスク中も自動再発行されます）。"
    );

    Ok(TestAgentBotTokenResult {
        ok: true,
        repo_slug,
        bot_actor_login,
        installation_id: cached.installation_id,
        expires_at: Some(cached.expires_at),
        permissions: cached.permissions,
        message,
    })
}

pub(crate) fn install_agent_cli_hooks_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    request: &InstallCliHooksRequest,
) -> Result<AgentBotStatus, AppError> {
    let mut config = AgentBotConfig::load(paths)?;
    config.policy = request.policy;
    config.save(paths)?;

    for &client in &request.clients {
        install_cli_hook(paths, client, exe_path)?;
    }

    get_agent_bot_status_with_deps(paths, secret_store, api, exe_path, false)
}

pub(crate) fn uninstall_agent_cli_hooks_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    request: &UninstallCliHooksRequest,
) -> Result<AgentBotStatus, AppError> {
    for &client in &request.clients {
        uninstall_cli_hook(paths, client)?;
    }
    get_agent_bot_status_with_deps(paths, secret_store, api, exe_path, false)
}

pub(crate) fn set_agent_hook_policy_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    request: &SetAgentHookPolicyRequest,
) -> Result<AgentBotStatus, AppError> {
    let mut config = AgentBotConfig::load(paths)?;
    config.policy = request.policy;
    config.save(paths)?;
    get_agent_bot_status_with_deps(paths, secret_store, api, exe_path, false)
}

pub(crate) fn push_branch_as_bot_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    repo_path: &str,
    target_branch: Option<&str>,
) -> Result<GitSyncResult, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    let sync = crate::features::repo_graph::sync_lock(&repo)?;
    let _guard = sync.lock().unwrap_or_else(|e| e.into_inner());
    if repo.is_bare() {
        return Err(AppError::GitError(
            "bare リポジトリでは Bot Push を実行できません。".to_string(),
        ));
    }

    let branch_to_push = match target_branch.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => name.strip_prefix("refs/heads/").unwrap_or(name).to_string(),
        None => {
            let head = repo.head().map_err(|err| {
                if err.code() == ErrorCode::UnbornBranch || err.code() == ErrorCode::NotFound {
                    AppError::GitError("コミットが存在しないため Push できません。".to_string())
                } else {
                    AppError::GitError(err.to_string())
                }
            })?;
            if !head.is_branch() {
                return Err(AppError::GitError(
                    "detached HEAD 状態からは Push できません。ブランチをチェックアウトしてください。"
                        .to_string(),
                ));
            }
            head.shorthand()
                .map_err(|_| AppError::GitError("現在のブランチ名を取得できません。".to_string()))?
                .to_string()
        }
    };

    let (_canon_root, remote_name, owner, repo_name) = resolve_repo_remote_and_slug(&root)?;
    let has_upstream = repo
        .find_branch(&branch_to_push, git2::BranchType::Local)
        .ok()
        .and_then(|b| b.upstream().ok())
        .is_some();

    let push_args: Vec<String> = if has_upstream && target_branch.is_none() {
        vec!["push".to_string()]
    } else {
        vec![
            "push".to_string(),
            "-u".to_string(),
            remote_name,
            format!("refs/heads/{branch_to_push}"),
        ]
    };

    let ctx = AgentAuthContext {
        paths,
        secret_store,
        cache,
        api,
    };
    let (first_token, bot_login) = acquire_installation_token(&ctx, &owner, &repo_name, false)?;

    let out = match run_git_with_bot_env(&root, &push_args, exe_path, &first_token.token) {
        Ok(out) => out,
        Err(first_err) if is_cli_auth_401(&first_err.to_string(), "") => {
            let (refreshed, _) = acquire_installation_token(&ctx, &owner, &repo_name, true)?;
            run_git_with_bot_env(&root, &push_args, exe_path, &refreshed.token)?
        }
        Err(err) => return Err(err),
    };

    let (updated_repo, _root) = discover_repository(repo_path)?;
    let (ahead, behind) = compute_ahead_behind_for_repo(&updated_repo);
    let summary_detail = if !out.trim().is_empty() {
        out.trim().to_string()
    } else {
        format!("{bot_login} 名義で {branch_to_push} を Push しました。")
    };

    Ok(GitSyncResult {
        action: "push_bot".to_string(),
        summary: summary_detail,
        ahead,
        behind,
    })
}

pub(crate) fn create_pull_request_as_bot_with_deps(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
    api: &dyn GitHubAppApi,
    exe_path: &str,
    request: &CreateBotPullRequestRequest,
) -> Result<CreateBotPullRequestResult, AppError> {
    let title = request.title.trim();
    if title.is_empty() {
        return Err(AppError::GitError(
            "Pull Request のタイトルを入力してください。".to_string(),
        ));
    }
    let base_branch = request
        .base_branch
        .trim()
        .strip_prefix("refs/heads/")
        .unwrap_or_else(|| request.base_branch.trim());
    if base_branch.is_empty() {
        return Err(AppError::GitError(
            "ベースブランチ（base_branch）を指定してください。".to_string(),
        ));
    }

    let (repo, root) = discover_repository(&request.repo_path)?;
    let head_branch = match request
        .head_branch
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(branch) => branch
            .strip_prefix("refs/heads/")
            .unwrap_or(branch)
            .to_string(),
        None => {
            let head = repo.head().map_err(|err| {
                AppError::GitError(format!("HEAD ブランチを取得できませんでした: {err}"))
            })?;
            if !head.is_branch() {
                return Err(AppError::GitError(
                    "detached HEAD 状態では head_branch を明示指定するか、ブランチをチェックアウトしてください。"
                        .to_string(),
                ));
            }
            head.shorthand()
                .map_err(|_| AppError::GitError("現在のブランチ名を取得できません。".to_string()))?
                .to_string()
        }
    };

    if head_branch == base_branch {
        return Err(AppError::GitError(format!(
            "head ブランチと base ブランチが同じ（{head_branch}）ため PR を作成できません。"
        )));
    }

    if request.push_first {
        push_branch_as_bot_with_deps(
            paths,
            secret_store,
            cache,
            api,
            exe_path,
            &request.repo_path,
            Some(&head_branch),
        )?;
    }

    let (_canon_root, _remote_name, owner, repo_name) = resolve_repo_remote_and_slug(&root)?;
    let payload = CreatePullRequestPayload {
        title,
        head: &head_branch,
        base: base_branch,
        body: request.body.trim(),
        draft: request.draft,
    };

    let ctx = AgentAuthContext {
        paths,
        secret_store,
        cache,
        api,
    };
    let created = execute_with_installation_token_retry(
        &ctx,
        &owner,
        &repo_name,
        "Bot 名義での Pull Request 作成に失敗しました",
        |token| api.create_pull_request(token, &owner, &repo_name, &payload),
    )?;

    let summary = format!(
        "{} 名義で PR #{} を作成しました（{} → {}）。",
        created.author_login, created.number, created.head_ref, created.base_ref
    );

    Ok(CreateBotPullRequestResult {
        pr_number: created.number,
        title: created.title,
        head_branch: created.head_ref,
        base_branch: created.base_ref,
        author_login: created.author_login,
        url: created.html_url,
        summary,
    })
}

pub(crate) fn build_bot_child_env(
    exe_path: &str,
    token: &str,
    existing_config_count: Option<&str>,
) -> Vec<(String, String)> {
    let base_count = existing_config_count
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .unwrap_or(0);

    let entries = [
        ("url.https://github.com/.insteadOf", "git@github.com:"),
        ("url.https://github.com/.insteadOf", "ssh://git@github.com/"),
        ("credential.helper", ""),
        ("credential.https://github.com.username", "x-access-token"),
    ];

    let mut env = vec![
        ("GH_TOKEN".to_string(), token.to_string()),
        ("GITHUB_TOKEN".to_string(), token.to_string()),
        ("GH_HOST".to_string(), "github.com".to_string()),
        ("GIT_TERMINAL_PROMPT".to_string(), "0".to_string()),
        ("GIT_ASKPASS".to_string(), exe_path.to_string()),
        (ASKPASS_TOKEN_ENV.to_string(), token.to_string()),
        (
            "GIT_CONFIG_COUNT".to_string(),
            (base_count + entries.len()).to_string(),
        ),
    ];

    for (offset, (key, val)) in entries.iter().enumerate() {
        let idx = base_count + offset;
        env.push((format!("GIT_CONFIG_KEY_{idx}"), (*key).to_string()));
        env.push((format!("GIT_CONFIG_VALUE_{idx}"), (*val).to_string()));
    }

    env
}

pub(crate) fn resolve_repo_remote_and_slug(
    repo_path: &Path,
) -> Result<(PathBuf, String, String, String), AppError> {
    let path_str = repo_path.to_string_lossy();
    let (repo, canonical_root) = discover_repository(&path_str)?;

    let preferred_remote = resolve_preferred_remote_name(&repo).ok_or_else(|| {
        AppError::GitError("対象リポジトリに Git リモートが設定されていません。".to_string())
    })?;

    let remote = repo.find_remote(&preferred_remote).map_err(|err| {
        AppError::GitError(format!(
            "リモート '{preferred_remote}' の情報を取得できませんでした: {err}"
        ))
    })?;
    let remote_url = remote
        .pushurl()
        .ok()
        .flatten()
        .or_else(|| remote.url().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::GitError(format!(
                "リモート '{preferred_remote}' の URL が設定されていません。"
            ))
        })?;

    let (owner, repo_name) = parse_github_owner_repo(remote_url)?;
    Ok((canonical_root, preferred_remote, owner, repo_name))
}

fn resolve_preferred_remote_name(repo: &Repository) -> Option<String> {
    if let Ok(head) = repo.head() {
        if head.is_branch() {
            if let Ok(branch_name) = head.shorthand() {
                if let Ok(cfg) = repo.config() {
                    if let Ok(push_remote) =
                        cfg.get_string(&format!("branch.{branch_name}.pushRemote"))
                    {
                        if !push_remote.trim().is_empty() {
                            return Some(push_remote.trim().to_string());
                        }
                    }
                    if let Ok(track_remote) =
                        cfg.get_string(&format!("branch.{branch_name}.remote"))
                    {
                        if !track_remote.trim().is_empty() && track_remote.trim() != "." {
                            return Some(track_remote.trim().to_string());
                        }
                    }
                }
            }
        }
    }

    let remotes = repo.remotes().ok()?;
    let mut first = None;
    for idx in 0..remotes.len() {
        let Ok(Some(name)) = remotes.get(idx) else {
            continue;
        };
        if name == "origin" {
            return Some(name.to_string());
        }
        if first.is_none() {
            first = Some(name.to_string());
        }
    }
    first
}

pub(crate) fn parse_github_owner_repo(remote_url: &str) -> Result<(String, String), AppError> {
    let trimmed = remote_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(AppError::GitError("リモート URL が空です。".to_string()));
    }

    let path_part = if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
    {
        let (authority, path) = rest.split_once('/').ok_or_else(|| {
            AppError::GitError("GitHub リモート URL から owner/repo を読み取れません。".to_string())
        })?;
        let host_port = authority.rsplit('@').next().unwrap_or(authority);
        let host = host_port.split(':').next().unwrap_or(host_port);
        if !host.eq_ignore_ascii_case("github.com") {
            return Err(AppError::GitError(format!(
                "GitHub.com 以外のリモートホスト ({host}) には Agent Bot トークンを発行できません。"
            )));
        }
        path
    } else if let Some(rest) = trimmed.strip_prefix("git@") {
        let (host, path) = rest
            .split_once(':')
            .ok_or_else(|| AppError::GitError("SSH リモート URL の形式が不正です。".to_string()))?;
        if !host.eq_ignore_ascii_case("github.com") {
            return Err(AppError::GitError(format!(
                "GitHub.com 以外のリモートホスト ({host}) には Agent Bot トークンを発行できません。"
            )));
        }
        path
    } else {
        return Err(AppError::GitError(
            "未対応のリモート URL 形式です（https://github.com/ または git@github.com: のみ対応）。"
                .to_string(),
        ));
    };

    let clean_path = path_part.trim_start_matches('/').trim_end_matches('/');
    let clean_path = clean_path.strip_suffix(".git").unwrap_or(clean_path);
    let segments: Vec<&str> = clean_path.split('/').collect();
    if segments.len() != 2
        || segments[0].is_empty()
        || segments[1].is_empty()
        || segments.iter().any(|s| {
            *s == "."
                || *s == ".."
                || s.contains('?')
                || s.contains('#')
                || s.chars().any(char::is_whitespace)
        })
    {
        return Err(AppError::GitError(
            "GitHub リモート URL から有効な owner/repo を特定できませんでした。".to_string(),
        ));
    }

    Ok((segments[0].to_string(), segments[1].to_string()))
}

fn run_git_with_bot_env(
    repo_root: &Path,
    args: &[String],
    exe_path: &str,
    token: &str,
) -> Result<String, AppError> {
    let mut cmd = crate::git_env::git_command();
    cmd.current_dir(repo_root)
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let existing_cfg_count = std::env::var("GIT_CONFIG_COUNT").ok();
    for (k, v) in build_bot_child_env(exe_path, token, existing_cfg_count.as_deref()) {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|err| {
        AppError::GitError(redact_secrets(
            &format!("git push の起動に失敗しました: {err}"),
            &[token],
        ))
    })?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_handle = std::thread::spawn(move || read_pipe_lossy(stdout_pipe));
    let stderr_handle = std::thread::spawn(move || read_pipe_lossy(stderr_pipe));

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= BOT_GIT_PUSH_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    let _ = stderr_handle.join();
                    return Err(AppError::GitError(format!(
                        "Bot git push が {} 秒でタイムアウトしました。",
                        BOT_GIT_PUSH_TIMEOUT.as_secs()
                    )));
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                let _ = stderr_handle.join();
                return Err(AppError::GitError(redact_secrets(
                    &format!("git push の待機に失敗しました: {err}"),
                    &[token],
                )));
            }
        }
    };

    let stdout = redact_secrets(&stdout_handle.join().unwrap_or_default(), &[token]);
    let stderr = redact_secrets(&stderr_handle.join().unwrap_or_default(), &[token]);

    if !status.success() {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else if !stdout.trim().is_empty() {
            stdout.trim().to_string()
        } else {
            format!("git push failed with status {status}")
        };
        return Err(AppError::GitError(redact_url_user(&detail)));
    }

    let combined = if !stdout.trim().is_empty() {
        stdout.trim().to_string()
    } else {
        stderr.trim().to_string()
    };
    Ok(redact_url_user(&combined))
}

fn read_pipe_lossy<R: Read>(pipe: Option<R>) -> String {
    let Some(mut reader) = pipe else {
        return String::new();
    };
    let mut buf = Vec::new();
    let _ = reader.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn redact_url_user(input: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(scheme_idx) = rest.find("://") {
        let prefix_end = scheme_idx + 3;
        result.push_str(&rest[..prefix_end]);
        rest = &rest[prefix_end..];
        let authority_end = rest
            .find(['/', ' ', '\t', '\r', '\n'])
            .unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if let Some(at_idx) = authority.rfind('@') {
            result.push_str("***@");
            result.push_str(&authority[at_idx + 1..]);
        } else {
            result.push_str(authority);
        }
        rest = &rest[authority_end..];
    }
    result.push_str(rest);
    result
}

fn compute_ahead_behind_for_repo(repo: &Repository) -> (u32, u32) {
    let Ok(head) = repo.head() else {
        return (0, 0);
    };
    if !head.is_branch() {
        return (0, 0);
    }
    let Some(local_oid) = head.target() else {
        return (0, 0);
    };
    let Ok(upstream) = Branch::wrap(head).upstream() else {
        return (0, 0);
    };
    let Some(upstream_oid) = upstream.get().target() else {
        return (0, 0);
    };
    repo.graph_ahead_behind(local_oid, upstream_oid)
        .map(|(a, b)| {
            (
                u32::try_from(a).unwrap_or(u32::MAX),
                u32::try_from(b).unwrap_or(u32::MAX),
            )
        })
        .unwrap_or((0, 0))
}
