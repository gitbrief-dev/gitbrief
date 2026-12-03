use std::path::{Path, PathBuf};

use crate::contracts::{
    AgentBotStatus, AppError, BotAccounts, BotOrganization, InstalledBotCandidate,
};
use crate::features::briefing::gh::{GhCliFailure, GhRunner, SystemGhRunner};

use super::github_api::{GitHubAppApi, ReqwestGitHubAppApi};
use super::jwt::generate_github_app_jwt;
use super::manifest_server::validate_org_login;
use super::store::{
    AgentAuthPaths, AgentBotConfig, DefaultAgentAuthPaths, SecretStore, SystemSecretStore,
};
use super::{
    get_agent_bot_status_with_deps, resolve_current_executable_path, resolve_repo_remote_and_slug,
};

/// Existing installations keep their original config and key. Each new organization owns
/// a separate config; keys and token cache entries are already namespaced by App ID.
pub(crate) struct AccountPaths<'a> {
    base: &'a dyn AgentAuthPaths,
    organization: Option<String>,
}

impl<'a> AccountPaths<'a> {
    pub(super) fn new(
        base: &'a dyn AgentAuthPaths,
        organization: Option<&str>,
    ) -> Result<Self, AppError> {
        if let Some(login) = organization {
            validate_org_login(login)?;
        }
        Ok(Self {
            base,
            organization: organization.map(str::to_ascii_lowercase),
        })
    }

    pub(super) fn for_owner(base: &'a dyn AgentAuthPaths, owner: &str) -> Result<Self, AppError> {
        let org = Self::new(base, Some(owner))?;
        if org.config_path().exists() {
            return Ok(org);
        }
        let legacy = AgentBotConfig::load(base)?;
        // Pre-profile configs may predate the viewer login. GitHub still checks the exact
        // repository installation before an App can issue a repository-scoped token.
        if legacy
            .registered_owner
            .as_deref()
            .is_none_or(|login| login.eq_ignore_ascii_case(owner))
            || legacy
                .installations
                .iter()
                .any(|i| i.account_login.eq_ignore_ascii_case(owner))
        {
            Self::new(base, None)
        } else {
            Ok(org)
        }
    }
}

impl AgentAuthPaths for AccountPaths<'_> {
    fn data_dir(&self) -> PathBuf {
        self.base.data_dir()
    }
    fn home_dir(&self) -> Option<PathBuf> {
        self.base.home_dir()
    }
    fn organization(&self) -> Option<&str> {
        self.organization.as_deref()
    }
    fn config_path(&self) -> PathBuf {
        match &self.organization {
            Some(org) => self
                .base
                .agent_auth_dir()
                .join("organizations")
                .join(org)
                .join("config.json"),
            None => self.base.config_path(),
        }
    }
}

/// A pre-profile registration may have been created by either a person or an organization.
/// Determine ownership from GitHub; the human reviewer's login is not the App owner.
pub(super) fn migrate_legacy_account(
    paths: &dyn AgentAuthPaths,
    store: &dyn SecretStore,
    api: &dyn GitHubAppApi,
) -> Result<(), AppError> {
    let mut config = AgentBotConfig::load(paths)?;
    let Some(app_id) = config.app_id.as_deref() else {
        return Ok(());
    };
    if config.registered_owner.is_some() {
        return Ok(());
    }
    let Some(key) = store.load_private_key(app_id, config.key_storage)? else {
        return Ok(());
    };
    let info = api
        .get_app(&generate_github_app_jwt(app_id, &key)?)
        .map_err(|e| e.into_app_error("既存 App の所有者を取得できません"))?;
    let Some(owner) = info.owner_login else {
        return Err(AppError::GitError(
            "GitHub が既存 App の所有者を返しませんでした".into(),
        ));
    };
    config.registered_owner = Some(owner.clone());
    if info.organization_owned {
        let target = AccountPaths::new(paths, Some(&owner))?;
        let existing = AgentBotConfig::load(&target)?;
        match existing.app_id {
            Some(id) if id != app_id => {
                return Err(AppError::GitError(format!(
                    "{owner} に別の Bot が登録済みです。既存の鍵は保持しました。"
                )))
            }
            Some(_) => {}
            None => config.save(&target)?,
        }
        config = AgentBotConfig {
            viewer_login: config.viewer_login,
            viewer_login_updated_at: config.viewer_login_updated_at,
            policy: config.policy,
            ..Default::default()
        };
    }
    config.save(paths)
}

fn remote_owner(repo_path: Option<&str>) -> Option<String> {
    let (_, _, owner, _) = resolve_repo_remote_and_slug(Path::new(repo_path?)).ok()?;
    Some(owner)
}

fn account_list_error(error: GhCliFailure) -> AppError {
    let message = match error {
        GhCliFailure::NotAuthenticated | GhCliFailure::NotFound => "GitHub CLI で gh auth login を実行し、一覧を再取得してください。",
        _ => "所属組織を取得できません。gh の認証範囲（read:org）とネットワークを確認して再取得してください。",
    };
    AppError::GitError(message.into())
}

#[tauri::command]
#[specta::specta]
pub async fn list_bot_accounts(repo_path: Option<String>) -> Result<BotAccounts, AppError> {
    crate::run_blocking(move || {
        let cwd = std::env::temp_dir();
        let run = |args: &[&str]| SystemGhRunner.run(&cwd, args).map_err(account_list_error);
        let personal_login = run(&["api", "--hostname", "github.com", "user", "--jq", ".login"])?
            .trim()
            .to_owned();
        let base = DefaultAgentAuthPaths;
        migrate_legacy_account(
            &base,
            &SystemSecretStore::new(&base),
            &ReqwestGitHubAppApi::new(),
        )?;
        let raw = run(&[
            "api",
            "--hostname",
            "github.com",
            "--paginate",
            "user/memberships/orgs?state=active&per_page=100",
            "--jq",
            ".[] | {login: .organization.login, role: .role}",
        ])?;
        let mut organizations: Vec<BotOrganization> = raw
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|line| {
                serde_json::from_str(line)
                    .map_err(|e| AppError::GitError(format!("所属組織の一覧を読み取れません: {e}")))
            })
            .collect::<Result<_, _>>()?;
        organizations.sort_by_key(|org| org.login.to_ascii_lowercase());
        Ok(BotAccounts {
            personal_login,
            organizations,
            repository_owner: remote_owner(repo_path.as_deref()),
        })
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn get_account_bot_status(
    organization: Option<String>,
    repo_path: Option<String>,
    refresh: bool,
) -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(move || {
        let base = DefaultAgentAuthPaths;
        let store = SystemSecretStore::new(&base);
        let api = ReqwestGitHubAppApi::new();
        migrate_legacy_account(&base, &store, &api)?;
        let paths = match (organization.as_deref(), remote_owner(repo_path.as_deref())) {
            (Some(org), _) => AccountPaths::new(&base, Some(org))?,
            (None, Some(owner)) => AccountPaths::for_owner(&base, &owner)?,
            _ => AccountPaths::new(&base, None)?,
        };
        let mut status = get_agent_bot_status_with_deps(
            &paths,
            &store,
            &api,
            &resolve_current_executable_path(),
            refresh,
        )?;
        let global = AgentBotConfig::load(&base)?;
        status.policy = global.policy;
        if status.viewer_login.is_none() {
            status.viewer_login = global.viewer_login;
        }
        Ok(status)
    })
    .await
}

#[tauri::command]
#[specta::specta]
pub async fn list_organization_bot_candidates(
    organization: String,
) -> Result<Vec<InstalledBotCandidate>, AppError> {
    crate::run_blocking(move || organization_bot_candidates(&organization, &SystemGhRunner)).await
}

pub(super) fn organization_bot_candidates(
    organization: &str,
    runner: &dyn GhRunner,
) -> Result<Vec<InstalledBotCandidate>, AppError> {
    validate_org_login(organization)?;
    let endpoint = format!("orgs/{organization}/installations?per_page=100");
    let raw = runner.run(&std::env::temp_dir(), &[
        "api", "--hostname", "github.com", "--paginate", &endpoint, "--jq",
        ".installations[] | select(.suspended_at == null) | {app_id:(.app_id|tostring),app_slug}",
    ]).map_err(|err| match err {
        GhCliFailure::NotAuthenticated | GhCliFailure::NotFound => account_list_error(err),
        _ => AppError::GitError("組織のインストール一覧を取得できません。組織管理者に App ID とこの端末用の鍵を確認し、App ID を指定して接続できます。".into()),
    })?;
    let mut apps: Vec<InstalledBotCandidate> = raw
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            serde_json::from_str(line).map_err(|_| {
                AppError::GitError("GitHub のインストール一覧を読み取れません。".into())
            })
        })
        .collect::<Result<_, _>>()?;
    apps.sort_unstable_by(|left, right| left.app_slug.cmp(&right.app_slug));
    Ok(apps)
}
