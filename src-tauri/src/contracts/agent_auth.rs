use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum AgentCliClient {
    Agy,
    Claude,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum HookExecutionPolicy {
    AutoRewrite,
    BlockAiPush,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum BotInstallationScope {
    Unknown,
    AllRepositories,
    SelectedRepositories,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum KeyStorageBackend {
    MacOsKeychain,
    LinuxSecretService,
    ProtectedLocalFile,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct AgentBotInstallation {
    pub installation_id: String,
    pub account_login: String,
    pub account_type: String,
    pub scope: BotInstallationScope,
    pub html_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CliHookStatus {
    pub client: AgentCliClient,
    pub label: String,
    pub config_path: String,
    pub config_exists: bool,
    pub hook_installed: bool,
    pub managed_command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct AgentBotStatus {
    pub configured: bool,
    pub app_id: Option<String>,
    pub app_slug: Option<String>,
    pub bot_actor_login: Option<String>,
    pub app_html_url: Option<String>,
    pub install_app_url: Option<String>,
    pub key_storage: Option<KeyStorageBackend>,
    pub viewer_login: Option<String>,
    pub policy: HookExecutionPolicy,
    pub installations: Vec<AgentBotInstallation>,
    pub cli_hooks: Vec<CliHookStatus>,
    pub executable_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct ManifestSetupReadyPayload {
    pub start_url: String,
    pub account_target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct StartManifestSetupRequest {
    pub app_name: Option<String>,
    pub organization_login: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, Type)]
pub struct RegisterManualAppRequest {
    pub app_id: String,
    pub app_slug: Option<String>,
    pub private_key_pem: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct TestAgentBotTokenRequest {
    pub repo_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct TestAgentBotTokenResult {
    pub ok: bool,
    pub repo_slug: String,
    pub bot_actor_login: String,
    pub installation_id: String,
    pub expires_at: Option<String>,
    pub permissions: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct InstallCliHooksRequest {
    pub clients: Vec<AgentCliClient>,
    pub policy: HookExecutionPolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct UninstallCliHooksRequest {
    pub clients: Vec<AgentCliClient>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct SetAgentHookPolicyRequest {
    pub policy: HookExecutionPolicy,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CreateBotPullRequestRequest {
    pub repo_path: String,
    pub head_branch: Option<String>,
    pub base_branch: String,
    pub title: String,
    pub body: String,
    pub draft: bool,
    pub push_first: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct CreateBotPullRequestResult {
    pub pr_number: u32,
    pub title: String,
    pub head_branch: String,
    pub base_branch: String,
    pub author_login: String,
    pub url: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct BotOrganization {
    pub login: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct BotAccounts {
    pub personal_login: String,
    pub organizations: Vec<BotOrganization>,
    pub repository_owner: Option<String>,
}

/// Public identifiers returned for an App installed on the selected organization.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct InstalledBotCandidate {
    pub app_id: String,
    pub app_slug: String,
}
