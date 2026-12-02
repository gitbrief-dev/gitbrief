use crate::contracts::{
    AgentBotStatus, AppError, CreateBotPullRequestRequest, CreateBotPullRequestResult,
    GitSyncResult, InstallCliHooksRequest, ManifestSetupReadyPayload, RegisterManualAppRequest,
    SetAgentHookPolicyRequest, StartManifestSetupRequest, TestAgentBotTokenRequest,
    TestAgentBotTokenResult, UninstallCliHooksRequest,
};

pub const MANIFEST_READY_EVENT: &str = "agent-auth://manifest-ready";

fn not_implemented_stub(name: &str) -> AppError {
    AppError::NotImplemented(format!("{name} is scheduled for Worker implementation"))
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn get_agent_bot_status() -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(|| Err(not_implemented_stub("get_agent_bot_status"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn refresh_agent_bot_status() -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(|| Err(not_implemented_stub("refresh_agent_bot_status"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn start_github_app_manifest_setup(
    app: tauri::AppHandle,
    request: StartManifestSetupRequest,
) -> Result<AgentBotStatus, AppError> {
    let _ = (
        app,
        request,
        std::any::type_name::<ManifestSetupReadyPayload>(),
    );
    crate::run_blocking(|| Err(not_implemented_stub("start_github_app_manifest_setup"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn cancel_github_app_manifest_setup() -> Result<(), AppError> {
    crate::run_blocking(|| Err(not_implemented_stub("cancel_github_app_manifest_setup"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn register_github_app_manual(
    request: RegisterManualAppRequest,
) -> Result<AgentBotStatus, AppError> {
    let _ = request;
    crate::run_blocking(|| Err(not_implemented_stub("register_github_app_manual"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn disconnect_agent_bot() -> Result<AgentBotStatus, AppError> {
    crate::run_blocking(|| Err(not_implemented_stub("disconnect_agent_bot"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn test_agent_bot_token(
    request: TestAgentBotTokenRequest,
) -> Result<TestAgentBotTokenResult, AppError> {
    let _ = request;
    crate::run_blocking(|| Err(not_implemented_stub("test_agent_bot_token"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn install_agent_cli_hooks(
    request: InstallCliHooksRequest,
) -> Result<AgentBotStatus, AppError> {
    let _ = request;
    crate::run_blocking(|| Err(not_implemented_stub("install_agent_cli_hooks"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn uninstall_agent_cli_hooks(
    request: UninstallCliHooksRequest,
) -> Result<AgentBotStatus, AppError> {
    let _ = request;
    crate::run_blocking(|| Err(not_implemented_stub("uninstall_agent_cli_hooks"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn set_agent_hook_policy(
    request: SetAgentHookPolicyRequest,
) -> Result<AgentBotStatus, AppError> {
    let _ = request;
    crate::run_blocking(|| Err(not_implemented_stub("set_agent_hook_policy"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn push_branch_as_bot(repo_path: String) -> Result<GitSyncResult, AppError> {
    let _ = repo_path;
    crate::run_blocking(|| Err(not_implemented_stub("push_branch_as_bot"))).await
}

#[tauri::command]
#[specta::specta]
#[tracing::instrument(skip_all)]
pub async fn create_pull_request_as_bot(
    request: CreateBotPullRequestRequest,
) -> Result<CreateBotPullRequestResult, AppError> {
    let _ = request;
    crate::run_blocking(|| Err(not_implemented_stub("create_pull_request_as_bot"))).await
}
