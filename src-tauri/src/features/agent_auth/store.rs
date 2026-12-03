use std::collections::HashMap;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::contracts::{
    AgentBotInstallation, AgentCliClient, AppError, HookExecutionPolicy, KeyStorageBackend,
};

pub(crate) const TOKEN_REFRESH_MARGIN_SECS: u64 = 120;

const KEYCHAIN_SERVICE_NAME: &str = "dev.gitbrief.app.agent-bot";

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);
static GLOBAL_TOKEN_CACHE: OnceLock<TokenCache> = OnceLock::new();

pub(crate) fn global_token_cache() -> &'static TokenCache {
    GLOBAL_TOKEN_CACHE.get_or_init(TokenCache::new)
}

pub(crate) trait AgentAuthPaths: Send + Sync {
    fn data_dir(&self) -> PathBuf;
    fn home_dir(&self) -> Option<PathBuf>;

    fn agent_auth_dir(&self) -> PathBuf {
        self.data_dir().join("agent-auth")
    }

    fn config_path(&self) -> PathBuf {
        self.agent_auth_dir().join("config.json")
    }

    fn organization(&self) -> Option<&str> {
        None
    }

    fn token_cache_path(&self) -> PathBuf {
        self.agent_auth_dir().join("token-cache.json")
    }

    fn fallback_private_key_path(&self, app_id: &str) -> Result<PathBuf, AppError> {
        let valid_id = validate_app_id(app_id)?;
        Ok(self.agent_auth_dir().join(format!("app-{valid_id}.pem")))
    }

    fn cli_config_path(&self, client: AgentCliClient) -> Result<PathBuf, AppError> {
        let home = self.home_dir().ok_or_else(|| {
            AppError::IoError("ホームディレクトリを特定できませんでした。".to_string())
        })?;
        Ok(match client {
            AgentCliClient::Agy => home.join(".gemini").join("config").join("hooks.json"),
            AgentCliClient::Claude => home.join(".claude").join("settings.json"),
            AgentCliClient::Codex => home.join(".codex").join("hooks.json"),
        })
    }
}

#[derive(Debug, Default, Clone)]
pub(crate) struct DefaultAgentAuthPaths;

impl AgentAuthPaths for DefaultAgentAuthPaths {
    fn data_dir(&self) -> PathBuf {
        dirs::data_local_dir()
            .unwrap_or_else(std::env::temp_dir)
            .join("dev.gitbrief.app")
    }

    fn home_dir(&self) -> Option<PathBuf> {
        dirs::home_dir()
    }
}

#[cfg(test)]
#[derive(Debug, Clone)]
pub(crate) struct TestAgentAuthPaths {
    pub data_dir: PathBuf,
    pub home_dir: PathBuf,
}

#[cfg(test)]
impl AgentAuthPaths for TestAgentAuthPaths {
    fn data_dir(&self) -> PathBuf {
        self.data_dir.clone()
    }

    fn home_dir(&self) -> Option<PathBuf> {
        Some(self.home_dir.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct AgentBotConfig {
    pub registered_owner: Option<String>,
    pub app_id: Option<String>,
    pub app_slug: Option<String>,
    pub bot_actor_login: Option<String>,
    pub app_html_url: Option<String>,
    pub install_app_url: Option<String>,
    pub key_storage: Option<KeyStorageBackend>,
    #[serde(default = "default_hook_policy")]
    pub policy: HookExecutionPolicy,
    #[serde(default)]
    pub installations: Vec<AgentBotInstallation>,
    pub viewer_login: Option<String>,
    pub viewer_login_updated_at: Option<u64>,
}

fn default_hook_policy() -> HookExecutionPolicy {
    HookExecutionPolicy::AutoRewrite
}

impl Default for AgentBotConfig {
    fn default() -> Self {
        Self {
            registered_owner: None,
            app_id: None,
            app_slug: None,
            bot_actor_login: None,
            app_html_url: None,
            install_app_url: None,
            key_storage: None,
            policy: HookExecutionPolicy::AutoRewrite,
            installations: Vec::new(),
            viewer_login: None,
            viewer_login_updated_at: None,
        }
    }
}

impl AgentBotConfig {
    pub(crate) fn load(paths: &dyn AgentAuthPaths) -> Result<Self, AppError> {
        let config_path = paths.config_path();
        if !config_path.exists() {
            return Ok(Self::default());
        }
        let raw = fs::read_to_string(&config_path).map_err(|err| {
            AppError::IoError(format!(
                "Agent Bot 設定ファイルの読み込みに失敗しました ({}): {err}",
                config_path.display()
            ))
        })?;
        if raw.trim().is_empty() {
            return Ok(Self::default());
        }
        serde_json::from_str(&raw).map_err(|err| {
            AppError::IoError(format!(
                "Agent Bot 設定ファイルの JSON 解析に失敗しました ({}): {err}",
                config_path.display()
            ))
        })
    }

    pub(crate) fn save(&self, paths: &dyn AgentAuthPaths) -> Result<(), AppError> {
        let config_path = paths.config_path();
        let json = serde_json::to_string_pretty(self).map_err(|err| {
            AppError::IoError(format!("Agent Bot 設定のシリアライズに失敗しました: {err}"))
        })?;
        write_file_restricted_0600(&config_path, json.as_bytes())
    }
}

pub(crate) fn validate_app_id(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::GitError(
            "GitHub App ID を入力してください。".to_string(),
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(AppError::GitError(
            "GitHub App ID に使用できない文字が含まれています。".to_string(),
        ));
    }
    Ok(trimmed.to_string())
}

pub(crate) trait SecretStore: Send + Sync {
    fn store_private_key(&self, app_id: &str, pem: &str) -> Result<KeyStorageBackend, AppError>;
    fn load_private_key(
        &self,
        app_id: &str,
        preferred: Option<KeyStorageBackend>,
    ) -> Result<Option<String>, AppError>;
    fn delete_private_key(&self, app_id: &str) -> Result<(), AppError>;
}

pub(crate) trait OsSecretBackend: Send + Sync {
    fn backend_kind(&self) -> Option<KeyStorageBackend>;
    fn store(&self, account: &str, encoded_secret: &str) -> Result<(), String>;
    fn load(&self, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

#[derive(Debug, Default)]
pub(crate) struct SystemOsSecretBackend;

impl OsSecretBackend for SystemOsSecretBackend {
    fn backend_kind(&self) -> Option<KeyStorageBackend> {
        #[cfg(target_os = "macos")]
        {
            Some(KeyStorageBackend::MacOsKeychain)
        }
        #[cfg(target_os = "linux")]
        {
            Some(KeyStorageBackend::LinuxSecretService)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            None
        }
    }

    fn store(&self, account: &str, encoded_secret: &str) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            store_macos_keychain(account, encoded_secret)
        }
        #[cfg(target_os = "linux")]
        {
            store_linux_secret_tool(account, encoded_secret)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = (account, encoded_secret);
            Err("OS secret backend unavailable".to_string())
        }
    }

    fn load(&self, account: &str) -> Result<Option<String>, String> {
        #[cfg(target_os = "macos")]
        {
            load_macos_keychain(account)
        }
        #[cfg(target_os = "linux")]
        {
            load_linux_secret_tool(account)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = account;
            Ok(None)
        }
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        {
            delete_macos_keychain(account)
        }
        #[cfg(target_os = "linux")]
        {
            delete_linux_secret_tool(account)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            let _ = account;
            Ok(())
        }
    }
}

pub(crate) struct SystemSecretStore<'a> {
    paths: &'a dyn AgentAuthPaths,
    os_backend: Box<dyn OsSecretBackend>,
}

impl<'a> SystemSecretStore<'a> {
    pub(crate) fn new(paths: &'a dyn AgentAuthPaths) -> Self {
        Self {
            paths,
            os_backend: Box::new(SystemOsSecretBackend),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_os_backend(
        paths: &'a dyn AgentAuthPaths,
        os_backend: Box<dyn OsSecretBackend>,
    ) -> Self {
        Self { paths, os_backend }
    }

    fn account_name(app_id: &str) -> String {
        format!("github-app-{app_id}")
    }

    fn remove_fallback_file(&self, app_id: &str) {
        if let Ok(path) = self.paths.fallback_private_key_path(app_id) {
            if path.exists() {
                let _ = fs::remove_file(path);
            }
        }
    }

    fn read_fallback_file(&self, app_id: &str) -> Result<Option<String>, AppError> {
        let path = self.paths.fallback_private_key_path(app_id)?;
        if !path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&path).map_err(|err| {
            AppError::IoError(format!(
                "秘密鍵ファイルの読み込みに失敗しました ({}): {err}",
                path.display()
            ))
        })?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        Ok(Some(raw))
    }
}

impl SecretStore for SystemSecretStore<'_> {
    fn store_private_key(&self, app_id: &str, pem: &str) -> Result<KeyStorageBackend, AppError> {
        let valid_id = validate_app_id(app_id)?;
        let account = Self::account_name(&valid_id);
        let encoded = BASE64_STANDARD.encode(pem.as_bytes());

        if let Some(kind) = self.os_backend.backend_kind() {
            match self.os_backend.store(&account, &encoded) {
                Ok(()) => {
                    self.remove_fallback_file(&valid_id);
                    return Ok(kind);
                }
                Err(reason) => {
                    tracing::warn!(
                        backend = ?kind,
                        reason = %reason,
                        "OS keychain storage unavailable; falling back to 0600 local file"
                    );
                }
            }
        }

        let fallback_path = self.paths.fallback_private_key_path(&valid_id)?;
        write_file_restricted_0600(&fallback_path, pem.as_bytes())?;
        Ok(KeyStorageBackend::ProtectedLocalFile)
    }

    fn load_private_key(
        &self,
        app_id: &str,
        preferred: Option<KeyStorageBackend>,
    ) -> Result<Option<String>, AppError> {
        let valid_id = validate_app_id(app_id)?;
        let account = Self::account_name(&valid_id);

        if preferred != Some(KeyStorageBackend::ProtectedLocalFile)
            && self.os_backend.backend_kind().is_some()
        {
            match self.os_backend.load(&account) {
                Ok(Some(encoded_or_raw)) => {
                    if let Some(decoded) = decode_keychain_secret(&encoded_or_raw)? {
                        return Ok(Some(decoded));
                    }
                }
                Ok(None) => {}
                Err(reason) => {
                    tracing::warn!(
                        reason = %reason,
                        "OS keychain lookup failed; checking fallback file"
                    );
                }
            }
        }

        self.read_fallback_file(&valid_id)
    }

    fn delete_private_key(&self, app_id: &str) -> Result<(), AppError> {
        let valid_id = validate_app_id(app_id)?;
        let account = Self::account_name(&valid_id);
        if self.os_backend.backend_kind().is_some() {
            if let Err(reason) = self.os_backend.delete(&account) {
                tracing::warn!(
                    reason = %reason,
                    "failed to delete private key from OS keychain"
                );
            }
        }
        self.remove_fallback_file(&valid_id);
        Ok(())
    }
}

fn decode_keychain_secret(raw: &str) -> Result<Option<String>, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.contains("-----BEGIN") {
        return Ok(Some(trimmed.to_string()));
    }
    let bytes = BASE64_STANDARD.decode(trimmed).map_err(|_| {
        AppError::IoError("保管された秘密鍵データのデコードに失敗しました。".to_string())
    })?;
    let pem = String::from_utf8(bytes).map_err(|_| {
        AppError::IoError("保管された秘密鍵データが UTF-8 ではありません。".to_string())
    })?;
    Ok(Some(pem))
}

#[cfg(target_os = "macos")]
fn store_macos_keychain(account: &str, encoded_secret: &str) -> Result<(), String> {
    if !is_safe_keychain_token(account) || !is_safe_keychain_token(encoded_secret) {
        return Err("invalid characters for keychain stdin command".to_string());
    }
    let mut child = Command::new("security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to spawn security CLI: {err}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let cmd_line = format!(
            "add-generic-password -U -s {KEYCHAIN_SERVICE_NAME} -a {account} -w {encoded_secret}\n"
        );
        stdin
            .write_all(cmd_line.as_bytes())
            .map_err(|err| format!("failed writing to security stdin: {err}"))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|err| format!("failed waiting for security CLI: {err}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "security add-generic-password failed (status {:?})",
            output.status.code()
        ))
    }
}

#[cfg(target_os = "macos")]
fn load_macos_keychain(account: &str) -> Result<Option<String>, String> {
    let output = Command::new("security")
        .args([
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE_NAME,
            "-a",
            account,
            "-w",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| format!("failed to spawn security CLI: {err}"))?;

    if output.status.success() {
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok((!value.is_empty()).then_some(value));
    }
    if output.status.code() == Some(44) {
        return Ok(None);
    }
    Err(format!(
        "security find-generic-password failed (status {:?})",
        output.status.code()
    ))
}

#[cfg(target_os = "macos")]
fn delete_macos_keychain(account: &str) -> Result<(), String> {
    let output = Command::new("security")
        .args([
            "delete-generic-password",
            "-s",
            KEYCHAIN_SERVICE_NAME,
            "-a",
            account,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| format!("failed to spawn security CLI: {err}"))?;

    if output.status.success() || output.status.code() == Some(44) {
        Ok(())
    } else {
        Err(format!(
            "security delete-generic-password failed (status {:?})",
            output.status.code()
        ))
    }
}

#[cfg(target_os = "macos")]
fn is_safe_keychain_token(val: &str) -> bool {
    !val.is_empty()
        && val
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | '_' | '.'))
}

#[cfg(target_os = "linux")]
fn store_linux_secret_tool(account: &str, encoded_secret: &str) -> Result<(), String> {
    let mut child = Command::new("secret-tool")
        .args([
            "store",
            "--label=GitBrief Agent Bot",
            "service",
            KEYCHAIN_SERVICE_NAME,
            "account",
            account,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to spawn secret-tool: {err}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(encoded_secret.as_bytes())
            .map_err(|err| format!("failed writing secret-tool stdin: {err}"))?;
    }

    let output = child
        .wait_with_output()
        .map_err(|err| format!("failed waiting for secret-tool: {err}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "secret-tool store failed (status {:?})",
            output.status.code()
        ))
    }
}

#[cfg(target_os = "linux")]
fn load_linux_secret_tool(account: &str) -> Result<Option<String>, String> {
    let output = Command::new("secret-tool")
        .args([
            "lookup",
            "service",
            KEYCHAIN_SERVICE_NAME,
            "account",
            account,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| format!("failed to spawn secret-tool: {err}"))?;

    if output.status.success() {
        let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok((!value.is_empty()).then_some(value));
    }
    if output.status.code() == Some(1) {
        return Ok(None);
    }
    Err(format!(
        "secret-tool lookup failed (status {:?})",
        output.status.code()
    ))
}

#[cfg(target_os = "linux")]
fn delete_linux_secret_tool(account: &str) -> Result<(), String> {
    let output = Command::new("secret-tool")
        .args([
            "clear",
            "service",
            KEYCHAIN_SERVICE_NAME,
            "account",
            account,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| format!("failed to spawn secret-tool: {err}"))?;

    if output.status.success() || output.status.code() == Some(1) {
        Ok(())
    } else {
        Err(format!(
            "secret-tool clear failed (status {:?})",
            output.status.code()
        ))
    }
}

pub(crate) fn write_file_restricted_0600(path: &Path, content: &[u8]) -> Result<(), AppError> {
    let parent = path.parent().ok_or_else(|| {
        AppError::IoError(format!(
            "保存先ファイルの親ディレクトリを解決できません ({})",
            path.display()
        ))
    })?;
    ensure_dir_restricted_0700(parent)?;

    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("agent-auth");
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}.{seq}", std::process::id()));

    let write_res = (|| -> Result<(), AppError> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp_path).map_err(|err| {
            AppError::IoError(format!(
                "一時ファイルの生成に失敗しました ({}): {err}",
                tmp_path.display()
            ))
        })?;
        file.write_all(content).map_err(|err| {
            AppError::IoError(format!(
                "ファイルへの書き込みに失敗しました ({}): {err}",
                path.display()
            ))
        })?;
        file.flush().map_err(|err| {
            AppError::IoError(format!(
                "ファイルのフラッシュに失敗しました ({}): {err}",
                path.display()
            ))
        })?;
        drop(file);
        enforce_file_mode_0600(&tmp_path)?;
        fs::rename(&tmp_path, path).map_err(|err| {
            AppError::IoError(format!(
                "ファイルの配置に失敗しました ({}): {err}",
                path.display()
            ))
        })?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn ensure_dir_restricted_0700(dir: &Path) -> Result<(), AppError> {
    fs::create_dir_all(dir).map_err(|err| {
        AppError::IoError(format!(
            "保存ディレクトリの作成に失敗しました ({}): {err}",
            dir.display()
        ))
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
            AppError::IoError(format!(
                "ディレクトリの権限設定に失敗しました ({}): {err}",
                dir.display()
            ))
        })?;
    }
    Ok(())
}

fn enforce_file_mode_0600(path: &Path) -> Result<(), AppError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
            AppError::IoError(format!(
                "ファイルの権限設定 (0600) に失敗しました ({}): {err}",
                path.display()
            ))
        })?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct CachedInstallationToken {
    pub app_id: String,
    pub installation_id: String,
    pub repo_slug: String,
    pub token: String,
    pub expires_at: String,
    pub expires_at_unix: u64,
    #[serde(default)]
    pub permissions: Vec<String>,
}

impl fmt::Debug for CachedInstallationToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CachedInstallationToken")
            .field("app_id", &self.app_id)
            .field("installation_id", &self.installation_id)
            .field("repo_slug", &self.repo_slug)
            .field("token", &"[REDACTED]")
            .field("expires_at", &self.expires_at)
            .field("expires_at_unix", &self.expires_at_unix)
            .field("permissions", &self.permissions)
            .finish()
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct PersistedTokenCache {
    #[serde(default)]
    entries: HashMap<String, CachedInstallationToken>,
}

pub(crate) struct TokenCache {
    entries: Mutex<HashMap<String, CachedInstallationToken>>,
}

impl TokenCache {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn cache_key(app_id: &str, installation_id: &str, repo_slug: &str) -> String {
        format!(
            "{}:{}:{}",
            app_id.trim(),
            installation_id.trim(),
            repo_slug.trim().to_ascii_lowercase()
        )
    }

    pub(crate) fn get_valid_token_at(
        &self,
        paths: &dyn AgentAuthPaths,
        cache_key: &str,
        now_secs: u64,
    ) -> Option<CachedInstallationToken> {
        let mut guard = self.entries.lock().ok()?;
        if guard.is_empty() {
            if let Some(disk) = load_disk_token_cache(paths) {
                *guard = disk;
            }
        }
        let found = guard.get(cache_key).cloned()?;
        if found.expires_at_unix.saturating_sub(now_secs) >= TOKEN_REFRESH_MARGIN_SECS {
            return Some(found);
        }
        guard.remove(cache_key);
        let _ = save_disk_token_cache(paths, &guard);
        None
    }

    pub(crate) fn store_token(
        &self,
        paths: &dyn AgentAuthPaths,
        cache_key: &str,
        entry: CachedInstallationToken,
    ) -> Result<(), AppError> {
        let mut guard = self.entries.lock().map_err(|_| {
            AppError::IoError("トークンキャッシュの同期ロックが破損しました。".to_string())
        })?;
        if guard.is_empty() {
            if let Some(disk) = load_disk_token_cache(paths) {
                *guard = disk;
            }
        }
        guard.insert(cache_key.to_string(), entry);
        save_disk_token_cache(paths, &guard)
    }

    pub(crate) fn invalidate_key(
        &self,
        paths: &dyn AgentAuthPaths,
        cache_key: &str,
    ) -> Result<(), AppError> {
        let mut guard = self.entries.lock().map_err(|_| {
            AppError::IoError("トークンキャッシュの同期ロックが破損しました。".to_string())
        })?;
        if guard.is_empty() {
            if let Some(disk) = load_disk_token_cache(paths) {
                *guard = disk;
            }
        }
        guard.remove(cache_key);
        save_disk_token_cache(paths, &guard)
    }

    pub(crate) fn clear_app(
        &self,
        paths: &dyn AgentAuthPaths,
        app_id: &str,
    ) -> Result<(), AppError> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| AppError::IoError("トークンキャッシュの同期に失敗しました".into()))?;
        if let Some(disk) = load_disk_token_cache(paths) {
            guard.extend(disk);
        }
        guard.retain(|_, token| token.app_id != app_id);
        if guard.is_empty() && paths.token_cache_path().exists() {
            fs::remove_file(paths.token_cache_path())
                .map_err(|e| AppError::IoError(e.to_string()))?;
        } else if !guard.is_empty() {
            save_disk_token_cache(paths, &guard)?;
        }
        Ok(())
    }

    pub(crate) fn prune_expired_in_memory(&self, now_secs: u64) -> usize {
        let Ok(mut guard) = self.entries.try_lock() else {
            return 0;
        };
        let before = guard.len();
        guard.retain(|_, entry| {
            entry.expires_at_unix.saturating_sub(now_secs) >= TOKEN_REFRESH_MARGIN_SECS
        });
        let removed = before.saturating_sub(guard.len());
        if removed > 0 {
            guard.shrink_to_fit();
        }
        removed
    }
}

fn load_disk_token_cache(
    paths: &dyn AgentAuthPaths,
) -> Option<HashMap<String, CachedInstallationToken>> {
    let cache_path = paths.token_cache_path();
    let raw = fs::read_to_string(&cache_path).ok()?;
    if raw.trim().is_empty() {
        return None;
    }
    serde_json::from_str::<PersistedTokenCache>(&raw)
        .ok()
        .map(|parsed| parsed.entries)
}

fn save_disk_token_cache(
    paths: &dyn AgentAuthPaths,
    entries: &HashMap<String, CachedInstallationToken>,
) -> Result<(), AppError> {
    let cache_path = paths.token_cache_path();
    let persisted = PersistedTokenCache {
        entries: entries.clone(),
    };
    let json = serde_json::to_string(&persisted).map_err(|err| {
        AppError::IoError(format!(
            "トークンキャッシュのシリアライズに失敗しました: {err}"
        ))
    })?;
    write_file_restricted_0600(&cache_path, json.as_bytes())
}

pub(crate) fn parse_rfc3339_utc_unix_secs(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    let (date_part, time_and_tz) = trimmed
        .split_once('T')
        .or_else(|| trimmed.split_once('t'))?;
    let mut date_iter = date_part.split('-');
    let year: i64 = date_iter.next()?.parse().ok()?;
    let month: u32 = date_iter.next()?.parse().ok()?;
    let day: u32 = date_iter.next()?.parse().ok()?;
    if date_iter.next().is_some() {
        return None;
    }

    let time_part = if let Some(stripped) = time_and_tz
        .strip_suffix('Z')
        .or_else(|| time_and_tz.strip_suffix('z'))
    {
        stripped
    } else if let Some((t, offset)) = time_and_tz.split_once('+') {
        if offset != "00:00" && offset != "0000" {
            return None;
        }
        t
    } else {
        return None;
    };

    let main_time = time_part.split('.').next()?;
    let mut time_iter = main_time.split(':');
    let hour: u64 = time_iter.next()?.parse().ok()?;
    let minute: u64 = time_iter.next()?.parse().ok()?;
    let second: u64 = time_iter.next()?.parse().ok()?;
    if time_iter.next().is_some() || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let days = days_from_civil(year, month, day)?;
    if days < 0 {
        return None;
    }
    Some((days as u64) * 86_400 + hour * 3_600 + minute * 60 + second)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    let month = i64::from(month);
    let day = i64::from(day);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
            if leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if day < 1 || day > max_day {
        return None;
    }

    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m_adj = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

pub(crate) fn redact_secrets(input: &str, secrets: &[&str]) -> String {
    let mut out = input.to_string();
    for secret in secrets {
        let trimmed = secret.trim();
        if !trimmed.is_empty() {
            out = out.replace(trimmed, "[REDACTED]");
        }
    }
    out
}

#[cfg(test)]
mod store_memory_tests {
    use super::*;

    #[test]
    fn prune_expired_in_memory_drops_only_expired_entries() {
        let dir =
            std::env::temp_dir().join(format!("gitbrief-token-prune-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let paths = TestAgentAuthPaths {
            data_dir: dir.join("data"),
            home_dir: dir.join("home"),
        };
        let cache = TokenCache::new();
        let now = 1_700_000_000_u64;

        cache
            .store_token(
                &paths,
                "app:1:o/expired",
                CachedInstallationToken {
                    app_id: "1".into(),
                    installation_id: "1".into(),
                    repo_slug: "o/expired".into(),
                    token: "ghs_old".into(),
                    expires_at: "2023-11-14T22:13:20Z".into(),
                    expires_at_unix: now + 60,
                    permissions: vec![],
                },
            )
            .expect("store expired token");
        cache
            .store_token(
                &paths,
                "app:1:o/fresh",
                CachedInstallationToken {
                    app_id: "1".into(),
                    installation_id: "1".into(),
                    repo_slug: "o/fresh".into(),
                    token: "ghs_fresh".into(),
                    expires_at: "2023-11-14T23:13:20Z".into(),
                    expires_at_unix: now + 3600,
                    permissions: vec![],
                },
            )
            .expect("store fresh token");

        assert_eq!(cache.prune_expired_in_memory(now), 1);
        assert_eq!(cache.prune_expired_in_memory(now), 0);
        assert!(cache
            .get_valid_token_at(&paths, "app:1:o/fresh", now)
            .is_some());
        let _ = fs::remove_dir_all(&dir);
    }
}
