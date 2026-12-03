use std::path::Path;
use std::sync::Arc;

use crate::contracts::{AiProviderKind, AppError, ProviderAuthStatus, ProviderStatus};

use super::cli_runner::{
    compose_prompt, effort_label, looks_like_auth_error, parse_version_line,
    validate_execute_request, CliInvocation, CliRunError, CommandRunner,
};
use super::parser::{agy_model_effort, parse_agy_models, parse_agy_stream_json};
use super::{AiProvider, ProviderPromptRequest, ProviderPromptResponse};

pub(crate) struct AgyProvider {
    runner: Arc<dyn CommandRunner>,
}

impl AgyProvider {
    pub(crate) fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

pub(crate) fn build_agy_args(request: &ProviderPromptRequest) -> Vec<String> {
    let mut args = vec!["--output-format".to_string(), "stream-json".to_string()];
    let model_id = request.model_id.trim();
    if agy_model_effort(model_id).is_none() {
        args.extend(["--effort".into(), effort_label(request.effort).into()]);
    }
    if request.allow_edits {
        args.extend(["--mode".into(), "accept-edits".into()]);
    } else {
        args.extend(["--disable-slash-commands".into(), "--sandbox".into()]);
    }
    if !model_id.is_empty() {
        args.push("--model".to_string());
        args.push(model_id.to_string());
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

    // Attach the prompt directly to `-p=<prompt>` after `--output-format` so `agy`
    // does not treat subsequent flags or leading `-` prompts as option flags.
    let mut effective_prompt = compose_prompt(request.system_prompt.as_deref(), &request.prompt);
    if !request.allow_edits {
        effective_prompt.insert_str(0, "Use only the supplied review context. Answer directly without tools, shell commands, or workspace exploration. Identify any missing information in your answer.\n\n");
    }
    args.push(format!("-p={effective_prompt}"));
    args
}

impl AiProvider for AgyProvider {
    fn kind(&self) -> AiProviderKind {
        AiProviderKind::Agy
    }

    #[tracing::instrument(skip_all, fields(provider = "agy"))]
    fn check_status(&self) -> Result<ProviderStatus, AppError> {
        let parent_span = tracing::Span::current();
        let version_args = vec!["--version".to_string()];
        let models_args = vec!["models".to_string()];

        let (version_res, models_res) = std::thread::scope(|scope| {
            let version_span = parent_span.clone();
            let version_args_ref = &version_args;
            let version_handle = scope.spawn(move || {
                let _entered = version_span.enter();
                self.runner.run(&CliInvocation {
                    provider: AiProviderKind::Agy,
                    command_kind: "version",
                    binary: "agy",
                    args: version_args_ref,
                    input: None,
                    current_dir: None,
                })
            });

            let models_res = self.runner.run(&CliInvocation {
                provider: AiProviderKind::Agy,
                command_kind: "models",
                binary: "agy",
                args: &models_args,
                input: None,
                current_dir: None,
            });

            let version_res = version_handle.join().unwrap_or_else(|_| {
                Err(CliRunError::Io(
                    "agy version check thread panicked".to_string(),
                ))
            });

            (version_res, models_res)
        });

        let version_out = match version_res {
            Ok(out) => out,
            Err(CliRunError::NotFound) => {
                return Ok(ProviderStatus {
                    provider: AiProviderKind::Agy,
                    status: ProviderAuthStatus::CliNotFound,
                    cli_version: None,
                    models: Vec::new(),
                    default_model_id: None,
                });
            }
            Err(CliRunError::Io(err)) => return Err(AppError::IoError(err)),
        };

        let cli_version = parse_version_line(&version_out.stdout);

        let models_out = match models_res {
            Ok(out) => out,
            Err(CliRunError::NotFound) => {
                return Ok(ProviderStatus {
                    provider: AiProviderKind::Agy,
                    status: ProviderAuthStatus::CliNotFound,
                    cli_version: None,
                    models: Vec::new(),
                    default_model_id: None,
                });
            }
            Err(CliRunError::Io(err)) => return Err(AppError::IoError(err)),
        };

        let models = parse_agy_models(&models_out.stdout);
        let auth_failed = models_out.exit_code != Some(0)
            || models.is_empty()
            || looks_like_auth_error(&models_out.stderr)
            || looks_like_auth_error(&models_out.stdout);

        if auth_failed {
            return Ok(ProviderStatus {
                provider: AiProviderKind::Agy,
                status: ProviderAuthStatus::LoginRequired,
                cli_version,
                models: Vec::new(),
                default_model_id: None,
            });
        }

        let default_model_id = models.first().map(|model| model.id.clone());
        Ok(ProviderStatus {
            provider: AiProviderKind::Agy,
            status: ProviderAuthStatus::Ready,
            cli_version,
            models,
            default_model_id,
        })
    }

    #[tracing::instrument(
        skip_all,
        fields(
            provider = "agy",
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
        let args = build_agy_args(request);

        let output = self
            .runner
            .run(&CliInvocation {
                provider: AiProviderKind::Agy,
                command_kind: "execute",
                binary: "agy",
                args: &args,
                input: None,
                current_dir: Some(Path::new(&request.repo_path)),
            })
            .map_err(|err| match err {
                CliRunError::NotFound => AppError::ProviderUnavailable(
                    "Antigravity CLI (agy) was not found in PATH. Install `agy` and sign in first."
                        .to_string(),
                ),
                CliRunError::Io(msg) => AppError::IoError(msg),
            })?;

        parse_agy_stream_json(&output.stdout, output.exit_code, &output.stderr)
    }
}
