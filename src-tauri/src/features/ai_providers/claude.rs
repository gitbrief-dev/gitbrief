use std::path::Path;
use std::sync::Arc;

use crate::contracts::{AiProviderKind, AppError, ModelOption, ProviderAuthStatus, ProviderStatus};

use super::cli_runner::{
    effort_label, parse_version_line, validate_execute_request, CliInvocation, CliRunError,
    CommandRunner,
};
use super::parser::{parse_claude_auth_status, parse_claude_stream_json};
use super::{AiProvider, ProviderPromptRequest, ProviderPromptResponse};

const INITIALIZE: &str = concat!(
    r#"{"type":"control_request","request_id":"catalog","request":{"subtype":"initialize"}}"#,
    "\n"
);

pub(crate) struct ClaudeProvider {
    runner: Arc<dyn CommandRunner>,
}

impl ClaudeProvider {
    pub(crate) fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

fn parse_claude_catalog(stdout: &str) -> Vec<ModelOption> {
    for line in stdout.lines() {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        if event
            .pointer("/response/request_id")
            .and_then(|id| id.as_str())
            != Some("catalog")
        {
            continue;
        }
        if let Some(models) = event
            .pointer("/response/response/models")
            .and_then(|v| v.as_array())
        {
            return models
                .iter()
                .filter_map(|model| {
                    let id = model.get("value")?.as_str()?;
                    let name = model.get("displayName")?.as_str()?;
                    let resolved = model
                        .get("resolvedModel")
                        .and_then(|v| v.as_str())
                        .unwrap_or(id);
                    Some(ModelOption {
                        id: id.into(),
                        label: format!("{name} · {resolved}"),
                        supported_efforts: super::parser::parse_efforts(
                            model.get("supportedEffortLevels"),
                        ),
                    })
                })
                .collect();
        }
    }
    Vec::new()
}

pub(crate) fn build_claude_args(request: &ProviderPromptRequest) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--effort".to_string(),
        effort_label(request.effort).to_string(),
        "--permission-mode".to_string(),
        if request.allow_edits {
            "acceptEdits".to_string()
        } else {
            "plan".to_string()
        },
    ];

    let model_id = request.model_id.trim();
    if !model_id.is_empty() {
        args.push("--model".to_string());
        args.push(model_id.to_string());
    }

    if let Some(sys) = request
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("--system-prompt".to_string());
        args.push(sys.to_string());
    }

    if let Some(schema) = request
        .json_schema
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("--json-schema".to_string());
        args.push(schema.to_string());
    }

    if let Some(session_id) = request
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        args.push("-r".to_string());
        args.push(session_id.to_string());
    }

    if request.prompt.starts_with('-') {
        args.push("--".to_string());
    }
    args.push(request.prompt.clone());
    args
}

impl AiProvider for ClaudeProvider {
    fn kind(&self) -> AiProviderKind {
        AiProviderKind::Claude
    }

    #[tracing::instrument(skip_all, fields(provider = "claude"))]
    fn check_status(&self) -> Result<ProviderStatus, AppError> {
        let version_args = vec!["--version".to_string()];
        let version_out = match self.runner.run(&CliInvocation {
            provider: AiProviderKind::Claude,
            command_kind: "version",
            binary: "claude",
            args: &version_args,
            input: None,
            current_dir: None,
        }) {
            Ok(out) => out,
            Err(CliRunError::NotFound) => {
                return Ok(ProviderStatus {
                    provider: AiProviderKind::Claude,
                    status: ProviderAuthStatus::CliNotFound,
                    cli_version: None,
                    models: Vec::new(),
                    default_model_id: None,
                });
            }
            Err(CliRunError::Io(err)) => return Err(AppError::IoError(err)),
        };

        let cli_version = parse_version_line(&version_out.stdout);

        let auth_args = vec!["auth".to_string(), "status".to_string()];
        let auth_out = match self.runner.run(&CliInvocation {
            provider: AiProviderKind::Claude,
            command_kind: "auth_status",
            binary: "claude",
            args: &auth_args,
            input: None,
            current_dir: None,
        }) {
            Ok(out) => out,
            Err(CliRunError::NotFound) => {
                return Ok(ProviderStatus {
                    provider: AiProviderKind::Claude,
                    status: ProviderAuthStatus::CliNotFound,
                    cli_version: None,
                    models: Vec::new(),
                    default_model_id: None,
                });
            }
            Err(CliRunError::Io(err)) => return Err(AppError::IoError(err)),
        };

        let logged_in = auth_out.exit_code == Some(0) && parse_claude_auth_status(&auth_out.stdout);
        let status = if logged_in {
            ProviderAuthStatus::Ready
        } else {
            ProviderAuthStatus::LoginRequired
        };

        let catalog_args = [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--no-session-persistence",
        ]
        .map(String::from);
        let models = self
            .runner
            .run(&CliInvocation {
                provider: AiProviderKind::Claude,
                command_kind: "models",
                binary: "claude",
                args: &catalog_args,
                input: Some(INITIALIZE),
                current_dir: None,
            })
            .ok()
            .filter(|out| out.exit_code == Some(0))
            .map(|out| parse_claude_catalog(&out.stdout))
            .unwrap_or_default();
        let default_model_id = models.first().map(|m| m.id.clone());
        Ok(ProviderStatus {
            provider: AiProviderKind::Claude,
            status,
            cli_version,
            models,
            default_model_id,
        })
    }

    #[tracing::instrument(
        skip_all,
        fields(
            provider = "claude",
            model_id = %request.model_id,
            effort = effort_label(request.effort),
            allow_edits = request.allow_edits,
            has_session_id = request.session_id.is_some(),
            has_json_schema = request.json_schema.is_some()
        )
    )]
    fn execute_prompt(
        &self,
        request: &ProviderPromptRequest,
    ) -> Result<ProviderPromptResponse, AppError> {
        validate_execute_request(request)?;
        let args = build_claude_args(request);

        let output = self
            .runner
            .run(&CliInvocation {
                provider: AiProviderKind::Claude,
                command_kind: "execute",
                binary: "claude",
                args: &args,
                input: None,
            current_dir: Some(Path::new(&request.repo_path)),
            })
            .map_err(|err| match err {
                CliRunError::NotFound => AppError::ProviderUnavailable(
                    "Claude Code CLI (claude) was not found in PATH. Install `claude` and run `claude auth login`."
                        .to_string(),
                ),
                CliRunError::Io(msg) => AppError::IoError(msg),
            })?;

        parse_claude_stream_json(&output.stdout, output.exit_code, &output.stderr)
    }
}
