use std::collections::BTreeMap;
use std::fmt;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::contracts::{AgentBotInstallation, AppError, BotInstallationScope};

use super::jwt::{current_unix_secs, generate_github_app_jwt};
use super::store::{
    parse_rfc3339_utc_unix_secs, redact_secrets, AgentAuthPaths, AgentBotConfig,
    CachedInstallationToken, SecretStore, TokenCache,
};

const DEFAULT_GITHUB_API_BASE: &str = "https://api.github.com";
const GH_USER_AGENT: &str = concat!("GitBrief/", env!("CARGO_PKG_VERSION"));
const GH_API_VERSION: &str = "2022-11-28";
const GH_VIEWER_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(crate) struct GitHubAppManifestConversion {
    pub owner_login: Option<String>,
    pub id: String,
    pub slug: String,
    pub html_url: String,
    pub pem: String,
}

impl fmt::Debug for GitHubAppManifestConversion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GitHubAppManifestConversion")
            .field("id", &self.id)
            .field("slug", &self.slug)
            .field("html_url", &self.html_url)
            .field("pem", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct GitHubAppInfo {
    pub organization_owned: bool,
    pub owner_login: Option<String>,
    pub id: String,
    pub slug: String,
    pub html_url: String,
}

#[derive(Clone)]
pub(crate) struct GitHubInstallationAccessToken {
    pub token: String,
    pub expires_at: String,
    pub permissions: Vec<String>,
}

impl fmt::Debug for GitHubInstallationAccessToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GitHubInstallationAccessToken")
            .field("token", &"[REDACTED]")
            .field("expires_at", &self.expires_at)
            .field("permissions", &self.permissions)
            .finish()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct CreatePullRequestPayload<'a> {
    pub title: &'a str,
    pub head: &'a str,
    pub base: &'a str,
    pub body: &'a str,
    pub draft: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct GitHubCreatedPullRequest {
    pub number: u32,
    pub title: String,
    pub html_url: String,
    pub author_login: String,
    pub head_ref: String,
    pub base_ref: String,
}

#[derive(Debug, Clone)]
pub(crate) enum GitHubApiError {
    Unauthorized(String),
    NotFound(String),
    Http { status: u16, message: String },
    Transport(String),
    InvalidResponse(String),
}

impl GitHubApiError {
    pub(crate) fn is_unauthorized(&self) -> bool {
        matches!(self, Self::Unauthorized(_))
    }

    pub(crate) fn into_app_error(self, context: &str) -> AppError {
        let msg = match self {
            Self::Unauthorized(detail) => {
                format!("{context}（認証失敗 401: {detail}）")
            }
            Self::NotFound(detail) => {
                format!("{context}（対象が見つかりません 404: {detail}）")
            }
            Self::Http { status, message } => {
                format!("{context}（HTTP {status}: {message}）")
            }
            Self::Transport(detail) => {
                format!("{context}（通信エラー: {detail}）")
            }
            Self::InvalidResponse(detail) => {
                format!("{context}（応答解析エラー: {detail}）")
            }
        };
        AppError::GitError(msg)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct RepoInstallationInfo {
    pub installation: AgentBotInstallation,
    pub permissions: BTreeMap<String, String>,
}

pub(crate) fn build_requested_token_permissions(
    granted: &BTreeMap<String, String>,
) -> BTreeMap<&'static str, &'static str> {
    let mut requested = BTreeMap::new();
    requested.insert("contents", "write");
    requested.insert("pull_requests", "write");
    if granted.get("workflows").map(String::as_str) == Some("write") {
        requested.insert("workflows", "write");
    }
    if granted.get("issues").map(String::as_str) == Some("write") {
        requested.insert("issues", "write");
    }
    if matches!(
        granted.get("actions").map(String::as_str),
        Some("read" | "write")
    ) {
        requested.insert("actions", "read");
    }
    if matches!(
        granted.get("checks").map(String::as_str),
        Some("read" | "write")
    ) {
        requested.insert("checks", "read");
    }
    requested
}

pub(crate) trait GitHubAppApi: Send + Sync {
    fn exchange_manifest_code(
        &self,
        code: &str,
    ) -> Result<GitHubAppManifestConversion, GitHubApiError>;
    fn get_app(&self, jwt: &str) -> Result<GitHubAppInfo, GitHubApiError>;
    fn list_installations(&self, jwt: &str) -> Result<Vec<AgentBotInstallation>, GitHubApiError>;
    fn get_active_org_installation(
        &self,
        jwt: &str,
        organization: &str,
    ) -> Result<AgentBotInstallation, GitHubApiError>;
    fn get_repo_installation(
        &self,
        jwt: &str,
        owner: &str,
        repo: &str,
    ) -> Result<RepoInstallationInfo, GitHubApiError>;
    fn create_installation_access_token(
        &self,
        jwt: &str,
        installation_id: &str,
        repo_name: &str,
        requested_permissions: &BTreeMap<&'static str, &'static str>,
    ) -> Result<GitHubInstallationAccessToken, GitHubApiError>;
    fn create_pull_request(
        &self,
        installation_token: &str,
        owner: &str,
        repo: &str,
        payload: &CreatePullRequestPayload<'_>,
    ) -> Result<GitHubCreatedPullRequest, GitHubApiError>;
    fn fetch_viewer_login(&self) -> Result<Option<String>, AppError>;
}

pub(crate) struct ReqwestGitHubAppApi {
    base_url: String,
}

impl Default for ReqwestGitHubAppApi {
    fn default() -> Self {
        Self::new()
    }
}

impl ReqwestGitHubAppApi {
    pub(crate) fn new() -> Self {
        Self::with_base_url(DEFAULT_GITHUB_API_BASE)
    }

    pub(crate) fn with_base_url(base_url: &str) -> Self {
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
        }
    }

    fn build_ephemeral_client() -> Result<reqwest::blocking::Client, GitHubApiError> {
        reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(0)
            .build()
            .map_err(|err| GitHubApiError::Transport(err.to_string()))
    }

    fn send_json<T: for<'de> Deserialize<'de>>(
        &self,
        method: reqwest::Method,
        path: &str,
        bearer_token: Option<&str>,
        body_json: Option<String>,
        secrets_to_redact: &[&str],
    ) -> Result<T, GitHubApiError> {
        let client = Self::build_ephemeral_client()?;
        let url = format!("{}{}", self.base_url, path);
        let mut req = client
            .request(method, &url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", GH_API_VERSION)
            .header("User-Agent", GH_USER_AGENT);

        if let Some(token) = bearer_token {
            req = req.header("Authorization", format!("Bearer {token}"));
        }
        if let Some(body) = body_json {
            req = req.header("Content-Type", "application/json").body(body);
        }

        let response = req.send().map_err(|err| {
            GitHubApiError::Transport(redact_secrets(&err.to_string(), secrets_to_redact))
        })?;
        let status = response.status().as_u16();
        let text = response.text().map_err(|err| {
            GitHubApiError::Transport(redact_secrets(&err.to_string(), secrets_to_redact))
        })?;
        let safe_text = redact_secrets(&text, secrets_to_redact);

        if status == 401 {
            return Err(GitHubApiError::Unauthorized(extract_error_message(
                &safe_text,
            )));
        }
        if status == 404 {
            return Err(GitHubApiError::NotFound(extract_error_message(&safe_text)));
        }
        if !(200..300).contains(&status) {
            return Err(GitHubApiError::Http {
                status,
                message: extract_error_message(&safe_text),
            });
        }

        serde_json::from_str::<T>(&text).map_err(|err| {
            GitHubApiError::InvalidResponse(redact_secrets(&err.to_string(), secrets_to_redact))
        })
    }
}

impl GitHubAppApi for ReqwestGitHubAppApi {
    fn exchange_manifest_code(
        &self,
        code: &str,
    ) -> Result<GitHubAppManifestConversion, GitHubApiError> {
        let clean_code = validate_url_segment(code, "manifest code")?;
        let path = format!("/app-manifests/{clean_code}/conversions");
        let raw: RawManifestConversion =
            self.send_json(reqwest::Method::POST, &path, None, None, &[clean_code])?;
        let id = json_id_to_string(&raw.id)?;
        let slug = normalize_required_field(raw.slug, "slug")?;
        let html_url = raw
            .html_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("https://github.com/apps/{slug}"));
        let pem = normalize_required_field(Some(raw.pem), "pem")?;
        Ok(GitHubAppManifestConversion {
            owner_login: raw.owner.and_then(|o| o.login),
            id,
            slug,
            html_url,
            pem,
        })
    }

    fn get_app(&self, jwt: &str) -> Result<GitHubAppInfo, GitHubApiError> {
        let raw: RawAppInfo =
            self.send_json(reqwest::Method::GET, "/app", Some(jwt), None, &[jwt])?;
        let id = json_id_to_string(&raw.id)?;
        let slug = normalize_required_field(raw.slug, "slug")?;
        let html_url = raw
            .html_url
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("https://github.com/apps/{slug}"));
        Ok(GitHubAppInfo {
            id,
            slug,
            html_url,
            organization_owned: raw.owner.as_ref().and_then(|a| a.account_type.as_deref())
                == Some("Organization"),
            owner_login: raw.owner.and_then(|a| a.login),
        })
    }

    fn list_installations(&self, jwt: &str) -> Result<Vec<AgentBotInstallation>, GitHubApiError> {
        let raw: Vec<RawInstallation> = self.send_json(
            reqwest::Method::GET,
            "/app/installations?per_page=100",
            Some(jwt),
            None,
            &[jwt],
        )?;
        raw.into_iter().map(convert_installation).collect()
    }

    fn get_active_org_installation(
        &self,
        jwt: &str,
        organization: &str,
    ) -> Result<AgentBotInstallation, GitHubApiError> {
        let org = validate_url_segment(organization, "organization")?;
        let raw: RawInstallation = self.send_json(
            reqwest::Method::GET,
            &format!("/orgs/{org}/installation"),
            Some(jwt),
            None,
            &[jwt],
        )?;
        if raw.suspended_at.is_some() {
            return Err(GitHubApiError::InvalidResponse(
                "組織へのインストールが停止中です。組織の管理者に確認してください。".into(),
            ));
        }
        convert_installation(raw)
    }

    fn get_repo_installation(
        &self,
        jwt: &str,
        owner: &str,
        repo: &str,
    ) -> Result<RepoInstallationInfo, GitHubApiError> {
        let clean_owner = validate_url_segment(owner, "owner")?;
        let clean_repo = validate_url_segment(repo, "repo")?;
        let path = format!("/repos/{clean_owner}/{clean_repo}/installation");
        let raw: RawInstallation =
            self.send_json(reqwest::Method::GET, &path, Some(jwt), None, &[jwt])?;
        let permissions = raw.permissions.clone().unwrap_or_default();
        let installation = convert_installation(raw)?;
        Ok(RepoInstallationInfo {
            installation,
            permissions,
        })
    }

    fn create_installation_access_token(
        &self,
        jwt: &str,
        installation_id: &str,
        repo_name: &str,
        requested_permissions: &BTreeMap<&'static str, &'static str>,
    ) -> Result<GitHubInstallationAccessToken, GitHubApiError> {
        let clean_inst = validate_url_segment(installation_id, "installation_id")?;
        let clean_repo = validate_url_segment(repo_name, "repository")?;
        let path = format!("/app/installations/{clean_inst}/access_tokens");
        let body = serde_json::to_string(&CreateAccessTokenBody {
            repositories: [clean_repo],
            permissions: requested_permissions,
        })
        .map_err(|err| GitHubApiError::InvalidResponse(err.to_string()))?;

        let raw: RawAccessTokenResponse =
            self.send_json(reqwest::Method::POST, &path, Some(jwt), Some(body), &[jwt])?;
        let token = normalize_required_field(Some(raw.token), "token")?;
        let expires_at = normalize_required_field(Some(raw.expires_at), "expires_at")?;
        let permissions = raw
            .permissions
            .unwrap_or_default()
            .into_iter()
            .map(|(k, v)| format!("{k}: {v}"))
            .collect();
        Ok(GitHubInstallationAccessToken {
            token,
            expires_at,
            permissions,
        })
    }

    fn create_pull_request(
        &self,
        installation_token: &str,
        owner: &str,
        repo: &str,
        payload: &CreatePullRequestPayload<'_>,
    ) -> Result<GitHubCreatedPullRequest, GitHubApiError> {
        let clean_owner = validate_url_segment(owner, "owner")?;
        let clean_repo = validate_url_segment(repo, "repo")?;
        let path = format!("/repos/{clean_owner}/{clean_repo}/pulls");
        let body = serde_json::to_string(&CreatePullRequestBody {
            title: payload.title,
            head: payload.head,
            base: payload.base,
            body: payload.body,
            draft: payload.draft,
        })
        .map_err(|err| GitHubApiError::InvalidResponse(err.to_string()))?;

        let raw: RawCreatedPullRequest = self.send_json(
            reqwest::Method::POST,
            &path,
            Some(installation_token),
            Some(body),
            &[installation_token],
        )?;
        Ok(GitHubCreatedPullRequest {
            number: raw.number,
            title: raw.title,
            html_url: raw.html_url,
            author_login: raw
                .user
                .and_then(|u| u.login)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "app-bot[bot]".to_string()),
            head_ref: raw
                .head
                .and_then(|h| h.ref_name)
                .unwrap_or_else(|| payload.head.to_string()),
            base_ref: raw
                .base
                .and_then(|b| b.ref_name)
                .unwrap_or_else(|| payload.base.to_string()),
        })
    }

    fn fetch_viewer_login(&self) -> Result<Option<String>, AppError> {
        Ok(fetch_viewer_login_via_gh())
    }
}

pub(crate) fn fetch_viewer_login_via_gh() -> Option<String> {
    let mut cmd = Command::new("gh");
    crate::git_env::strip_git_local_env(&mut cmd);
    let mut child = cmd
        .args(["api", "user", "--jq", ".login"])
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;

    let stdout_pipe = child.stdout.take();
    let stdout_handle = std::thread::spawn(move || {
        let Some(mut reader) = stdout_pipe else {
            return String::new();
        };
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });

    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if started.elapsed() >= GH_VIEWER_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_handle.join();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.join();
                return None;
            }
        }
    };

    let stdout = stdout_handle.join().unwrap_or_default();
    if !status.success() {
        return None;
    }
    stdout
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(ToOwned::to_owned)
}

#[derive(Deserialize)]
struct RawManifestConversion {
    owner: Option<RawInstallationAccount>,
    id: serde_json::Value,
    slug: Option<String>,
    html_url: Option<String>,
    pem: String,
}

#[derive(Deserialize)]
struct RawAppInfo {
    owner: Option<RawInstallationAccount>,
    id: serde_json::Value,
    slug: Option<String>,
    html_url: Option<String>,
}

#[derive(Deserialize)]
struct RawInstallationAccount {
    login: Option<String>,
    #[serde(rename = "type")]
    account_type: Option<String>,
}

#[derive(Deserialize)]
struct RawInstallation {
    suspended_at: Option<String>,
    id: serde_json::Value,
    account: Option<RawInstallationAccount>,
    repository_selection: Option<String>,
    html_url: Option<String>,
    permissions: Option<BTreeMap<String, String>>,
}

#[derive(Serialize)]
struct CreateAccessTokenBody<'a> {
    repositories: [&'a str; 1],
    permissions: &'a BTreeMap<&'static str, &'static str>,
}

#[derive(Deserialize)]
struct RawAccessTokenResponse {
    token: String,
    expires_at: String,
    permissions: Option<BTreeMap<String, String>>,
}

#[derive(Serialize)]
struct CreatePullRequestBody<'a> {
    title: &'a str,
    head: &'a str,
    base: &'a str,
    body: &'a str,
    draft: bool,
}

#[derive(Deserialize)]
struct RawPullUser {
    login: Option<String>,
}

#[derive(Deserialize)]
struct RawPullBranchRef {
    #[serde(rename = "ref")]
    ref_name: Option<String>,
}

#[derive(Deserialize)]
struct RawCreatedPullRequest {
    number: u32,
    title: String,
    html_url: String,
    user: Option<RawPullUser>,
    head: Option<RawPullBranchRef>,
    base: Option<RawPullBranchRef>,
}

fn convert_installation(raw: RawInstallation) -> Result<AgentBotInstallation, GitHubApiError> {
    let installation_id = json_id_to_string(&raw.id)?;
    let (account_login, account_type) = match raw.account {
        Some(acc) => (
            acc.login
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "unknown".to_string()),
            acc.account_type
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "User".to_string()),
        ),
        None => ("unknown".to_string(), "User".to_string()),
    };
    let scope = match raw
        .repository_selection
        .as_deref()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("all") => BotInstallationScope::AllRepositories,
        Some("selected") => BotInstallationScope::SelectedRepositories,
        _ => BotInstallationScope::Unknown,
    };
    Ok(AgentBotInstallation {
        installation_id,
        account_login,
        account_type,
        scope,
        html_url: raw.html_url.filter(|s| !s.trim().is_empty()),
    })
}

fn json_id_to_string(val: &serde_json::Value) -> Result<String, GitHubApiError> {
    match val {
        serde_json::Value::Number(n) => Ok(n.to_string()),
        serde_json::Value::String(s) if !s.trim().is_empty() => Ok(s.trim().to_string()),
        _ => Err(GitHubApiError::InvalidResponse(
            "GitHub API 応答の id フィールドが不正です。".to_string(),
        )),
    }
}

fn normalize_required_field(val: Option<String>, name: &str) -> Result<String, GitHubApiError> {
    val.map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            GitHubApiError::InvalidResponse(format!(
                "GitHub API 応答に必須フィールド '{name}' が含まれていません。"
            ))
        })
}

fn validate_url_segment<'a>(raw: &'a str, label: &str) -> Result<&'a str, GitHubApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err(GitHubApiError::InvalidResponse(format!(
            "不正な {label} が指定されました。"
        )));
    }
    Ok(trimmed)
}

fn extract_error_message(body: &str) -> String {
    let trimmed = body.trim();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
        let top = val
            .get("message")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut details = Vec::new();
        if let Some(errors) = val.get("errors").and_then(|v| v.as_array()) {
            for item in errors {
                if let Some(msg) = item
                    .as_str()
                    .or_else(|| item.get("message").and_then(|v| v.as_str()))
                {
                    let msg = msg.trim();
                    if !msg.is_empty() {
                        details.push(msg.to_string());
                    }
                }
            }
        }
        if let Some(top_msg) = top {
            if details.is_empty() {
                return top_msg.to_string();
            }
            return format!("{top_msg}: {}", details.join("; "));
        }
        if !details.is_empty() {
            return details.join("; ");
        }
    }
    if trimmed.is_empty() {
        "empty response".to_string()
    } else {
        trimmed.chars().take(240).collect()
    }
}

#[derive(Clone, Copy)]
pub(crate) struct AgentAuthContext<'a> {
    pub paths: &'a dyn AgentAuthPaths,
    pub secret_store: &'a dyn SecretStore,
    pub cache: &'a TokenCache,
    pub api: &'a dyn GitHubAppApi,
}

pub(crate) fn repo_token_cache_key(app_id: &str, owner: &str, repo: &str) -> String {
    TokenCache::cache_key(app_id, "repo", &format!("{owner}/{repo}"))
}

pub(crate) fn acquire_installation_token_at(
    ctx: &AgentAuthContext<'_>,
    owner: &str,
    repo: &str,
    force_refresh: bool,
    now_secs: u64,
) -> Result<(CachedInstallationToken, String), AppError> {
    let profile = super::accounts::AccountPaths::for_owner(ctx.paths, owner)?;
    let config = AgentBotConfig::load(&profile)?;
    let app_id = config.app_id.as_deref().ok_or_else(|| {
        AppError::GitError(
            "Agent Bot が未設定です。先に GitHub App を登録してください。".to_string(),
        )
    })?;
    let bot_actor_login = config
        .bot_actor_login
        .clone()
        .or_else(|| config.app_slug.as_deref().map(|s| format!("{s}[bot]")))
        .unwrap_or_else(|| format!("app-{app_id}[bot]"));

    let cache_key = repo_token_cache_key(app_id, owner, repo);
    if !force_refresh {
        if let Some(cached) = ctx
            .cache
            .get_valid_token_at(ctx.paths, &cache_key, now_secs)
        {
            return Ok((cached, bot_actor_login));
        }
    } else {
        ctx.cache.invalidate_key(ctx.paths, &cache_key)?;
    }

    let pem = ctx
        .secret_store
        .load_private_key(app_id, config.key_storage)?
        .ok_or_else(|| {
            AppError::GitError(
                "GitHub App の秘密鍵が見つかりません。Agent Bot 設定から再登録してください。"
                    .to_string(),
            )
        })?;
    let jwt = generate_github_app_jwt(app_id, &pem)?;

    let repo_installation = ctx
        .api
        .get_repo_installation(&jwt, owner, repo)
        .map_err(|err| match err {
            GitHubApiError::NotFound(_) => {
                if let Some(installation) = config.installations.iter().find(|i| i.account_login.eq_ignore_ascii_case(owner)) {
                    let prefix=if installation.account_type.eq_ignore_ascii_case("Organization") {format!("https://github.com/organizations/{owner}/settings/installations")} else {"https://github.com/settings/installations".into()};
                    return AppError::GitError(format!("リポジトリ {owner}/{repo} をこの App で利用できません。導入先の管理画面で対象リポジトリを確認してください。{prefix}/{}",installation.installation_id));
                }
                let install_hint = config
                    .install_app_url
                    .as_deref()
                    .map(|url| format!(" 導入URL: {url}"))
                    .unwrap_or_default();
                AppError::GitError(format!(
                    "リポジトリ {owner}/{repo} に GitHub App がインストールされていません。対象リポジトリへ App をインストールしてから再試行してください。{install_hint}"
                ))
            }
            other => other.into_app_error(&format!(
                "リポジトリ {owner}/{repo} の GitHub App インストール確認に失敗しました"
            )),
        })?;

    let requested_permissions = build_requested_token_permissions(&repo_installation.permissions);
    let issued = ctx
        .api
        .create_installation_access_token(
            &jwt,
            &repo_installation.installation.installation_id,
            repo,
            &requested_permissions,
        )
        .map_err(|err| {
            err.into_app_error(&format!(
                "リポジトリ {owner}/{repo} 向け短期アクセストークンの発行に失敗しました"
            ))
        })?;

    let expires_at_unix = parse_rfc3339_utc_unix_secs(&issued.expires_at).unwrap_or(0);
    let entry = CachedInstallationToken {
        app_id: app_id.to_string(),
        installation_id: repo_installation.installation.installation_id,
        repo_slug: format!("{owner}/{repo}"),
        token: issued.token,
        expires_at: issued.expires_at,
        expires_at_unix,
        permissions: issued.permissions,
    };
    ctx.cache
        .store_token(ctx.paths, &cache_key, entry.clone())?;
    Ok((entry, bot_actor_login))
}

pub(crate) fn acquire_installation_token(
    ctx: &AgentAuthContext<'_>,
    owner: &str,
    repo: &str,
    force_refresh: bool,
) -> Result<(CachedInstallationToken, String), AppError> {
    let now = current_unix_secs()?;
    acquire_installation_token_at(ctx, owner, repo, force_refresh, now)
}

pub(crate) fn execute_with_installation_token_retry<T, F>(
    ctx: &AgentAuthContext<'_>,
    owner: &str,
    repo: &str,
    error_context: &str,
    mut op: F,
) -> Result<T, AppError>
where
    F: FnMut(&str) -> Result<T, GitHubApiError>,
{
    let (first, _) = acquire_installation_token(ctx, owner, repo, false)?;
    match op(&first.token) {
        Ok(val) => Ok(val),
        Err(err) if err.is_unauthorized() => {
            tracing::info!(
                owner = owner,
                repo = repo,
                "GitHub API returned 401; invalidating cached token and retrying once"
            );
            let (refreshed, _) = acquire_installation_token(ctx, owner, repo, true)?;
            op(&refreshed.token).map_err(|retry_err| retry_err.into_app_error(error_context))
        }
        Err(err) => Err(err.into_app_error(error_context)),
    }
}

#[cfg(test)]
pub(crate) mod mock {
    use std::collections::VecDeque;
    use std::sync::Mutex;

    use super::*;

    #[derive(Debug, Default)]
    pub(crate) struct MockGitHubAppApiState {
        pub manifest_conversion: Option<Result<GitHubAppManifestConversion, GitHubApiError>>,
        pub app_info: Option<Result<GitHubAppInfo, GitHubApiError>>,
        pub installations: Option<Result<Vec<AgentBotInstallation>, GitHubApiError>>,
        pub repo_installation: Option<Result<AgentBotInstallation, GitHubApiError>>,
        pub repo_installation_permissions: BTreeMap<String, String>,
        pub access_token_queue: VecDeque<Result<GitHubInstallationAccessToken, GitHubApiError>>,
        pub create_pr_queue: VecDeque<Result<GitHubCreatedPullRequest, GitHubApiError>>,
        pub viewer_login: Option<String>,
        pub issued_token_count: usize,
        pub create_pr_tokens_seen: Vec<String>,
        pub manifest_codes_seen: Vec<String>,
        pub last_installation_repo_requested: Option<(String, String)>,
        pub last_token_permissions_requested: Option<BTreeMap<String, String>>,
    }

    #[derive(Default)]
    pub(crate) struct MockGitHubAppApi {
        pub state: Mutex<MockGitHubAppApiState>,
    }

    impl MockGitHubAppApi {
        pub(crate) fn new(state: MockGitHubAppApiState) -> Self {
            Self {
                state: Mutex::new(state),
            }
        }
    }

    impl GitHubAppApi for MockGitHubAppApi {
        fn exchange_manifest_code(
            &self,
            code: &str,
        ) -> Result<GitHubAppManifestConversion, GitHubApiError> {
            let mut guard = self.state.lock().unwrap();
            guard.manifest_codes_seen.push(code.to_string());
            guard.manifest_conversion.clone().unwrap_or_else(|| {
                Err(GitHubApiError::InvalidResponse(
                    "no mock manifest conversion configured".to_string(),
                ))
            })
        }

        fn get_app(&self, _jwt: &str) -> Result<GitHubAppInfo, GitHubApiError> {
            let guard = self.state.lock().unwrap();
            guard.app_info.clone().unwrap_or_else(|| {
                Err(GitHubApiError::InvalidResponse(
                    "no mock app_info configured".to_string(),
                ))
            })
        }

        fn list_installations(
            &self,
            _jwt: &str,
        ) -> Result<Vec<AgentBotInstallation>, GitHubApiError> {
            let guard = self.state.lock().unwrap();
            guard
                .installations
                .clone()
                .unwrap_or_else(|| Ok(Vec::new()))
        }

        fn get_active_org_installation(
            &self,
            jwt: &str,
            organization: &str,
        ) -> Result<AgentBotInstallation, GitHubApiError> {
            self.list_installations(jwt)?
                .into_iter()
                .find(|installation| {
                    installation
                        .account_login
                        .eq_ignore_ascii_case(organization)
                })
                .ok_or_else(|| GitHubApiError::NotFound("missing organization installation".into()))
        }

        fn get_repo_installation(
            &self,
            _jwt: &str,
            owner: &str,
            repo: &str,
        ) -> Result<RepoInstallationInfo, GitHubApiError> {
            let mut guard = self.state.lock().unwrap();
            guard.last_installation_repo_requested = Some((owner.to_string(), repo.to_string()));
            let permissions = guard.repo_installation_permissions.clone();
            let installation = guard.repo_installation.clone().unwrap_or_else(|| {
                Err(GitHubApiError::NotFound(
                    "mock repo installation not found".to_string(),
                ))
            })?;
            Ok(RepoInstallationInfo {
                installation,
                permissions,
            })
        }

        fn create_installation_access_token(
            &self,
            _jwt: &str,
            _installation_id: &str,
            _repo_name: &str,
            requested_permissions: &BTreeMap<&'static str, &'static str>,
        ) -> Result<GitHubInstallationAccessToken, GitHubApiError> {
            let mut guard = self.state.lock().unwrap();
            guard.issued_token_count += 1;
            guard.last_token_permissions_requested = Some(
                requested_permissions
                    .iter()
                    .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                    .collect(),
            );
            guard.access_token_queue.pop_front().unwrap_or_else(|| {
                Err(GitHubApiError::InvalidResponse(
                    "mock access_token_queue empty".to_string(),
                ))
            })
        }

        fn create_pull_request(
            &self,
            installation_token: &str,
            _owner: &str,
            _repo: &str,
            _payload: &CreatePullRequestPayload<'_>,
        ) -> Result<GitHubCreatedPullRequest, GitHubApiError> {
            let mut guard = self.state.lock().unwrap();
            guard
                .create_pr_tokens_seen
                .push(installation_token.to_string());
            guard.create_pr_queue.pop_front().unwrap_or_else(|| {
                Err(GitHubApiError::InvalidResponse(
                    "mock create_pr_queue empty".to_string(),
                ))
            })
        }

        fn fetch_viewer_login(&self) -> Result<Option<String>, AppError> {
            let guard = self.state.lock().unwrap();
            Ok(guard.viewer_login.clone())
        }
    }
}
