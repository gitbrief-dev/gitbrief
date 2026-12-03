use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::contracts::{AiProviderKind, AppError, ModelOption, ProviderAuthStatus, ProviderStatus};

use super::cli_runner::{
    compose_prompt, effort_label, parse_version_line, validate_execute_request, CliInvocation,
    CliRunError, CommandRunner,
};
use super::parser::{parse_codex_jsonl, parse_codex_login_status};
use super::{AiProvider, ProviderPromptRequest, ProviderPromptResponse};

static SCHEMA_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

pub(crate) struct CodexProvider {
    runner: Arc<dyn CommandRunner>,
}

impl CodexProvider {
    pub(crate) fn new(runner: Arc<dyn CommandRunner>) -> Self {
        Self { runner }
    }
}

fn parse_codex_catalog(stdout: &str) -> Vec<ModelOption> {
    let Ok(catalog) = serde_json::from_str::<serde_json::Value>(stdout) else {
        return Vec::new();
    };
    catalog["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| model["visibility"] == "list")
        .filter_map(|model| {
            Some(ModelOption {
                id: model["slug"].as_str()?.into(),
                label: model["display_name"].as_str()?.into(),
                supported_efforts: super::parser::parse_efforts(
                    model.get("supported_reasoning_levels"),
                ),
            })
        })
        .collect()
}

struct TempSchemaFile {
    path: PathBuf,
}

impl TempSchemaFile {
    fn create(schema: &str) -> Result<Self, AppError> {
        let temp_dir = std::env::temp_dir();
        for _ in 0..8 {
            let seq = SCHEMA_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = temp_dir.join(format!(
                "gitbrief-codex-schema-{}-{seq}.json",
                std::process::id()
            ));
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut file) => {
                    file.write_all(schema.as_bytes())
                        .map_err(|err| AppError::IoError(err.to_string()))?;
                    return Ok(Self { path });
                }
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(err) => return Err(AppError::IoError(err.to_string())),
            }
        }
        Err(AppError::IoError(
            "failed to allocate temporary schema file for codex".to_string(),
        ))
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempSchemaFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub(crate) fn build_codex_args(
    request: &ProviderPromptRequest,
    schema_path: Option<&Path>,
) -> Vec<String> {
    let effective_prompt = compose_prompt(request.system_prompt.as_deref(), &request.prompt);
    let model_id = request.model_id.trim();
    let effort_cfg = format!(
        "model_reasoning_effort=\"{}\"",
        effort_label(request.effort)
    );

    if let Some(session_id) = request
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // `codex exec` shares `--skip-git-repo-check`, `-C`, and `--sandbox` ahead of `resume`,
        // while `--json`, `-c`, `--output-schema`, `<session_id>`, and `<prompt>` follow `resume`.
        let mut args = vec![
            "exec".to_string(),
            "--skip-git-repo-check".to_string(),
            "-C".to_string(),
            request.repo_path.clone(),
            "--sandbox".to_string(),
            if request.allow_edits {
                "workspace-write".to_string()
            } else {
                "read-only".to_string()
            },
            "resume".to_string(),
            "--json".to_string(),
        ];

        if !model_id.is_empty() {
            args.push("-c".to_string());
            args.push(format!("model=\"{model_id}\""));
        }
        args.push("-c".to_string());
        args.push(effort_cfg);

        if let Some(path) = schema_path {
            args.push("--output-schema".to_string());
            args.push(path.to_string_lossy().into_owned());
        }

        if session_id.starts_with('-') || effective_prompt.starts_with('-') {
            args.push("--".to_string());
        }
        args.push(session_id.to_string());
        args.push(effective_prompt);
        return args;
    }

    let mut args = vec!["exec".to_string(), "--json".to_string()];
    if !model_id.is_empty() {
        args.push("-c".to_string());
        args.push(format!("model=\"{model_id}\""));
    }
    args.push("-c".to_string());
    args.push(effort_cfg);
    args.push("--skip-git-repo-check".to_string());
    args.push("-C".to_string());
    args.push(request.repo_path.clone());

    if request.allow_edits {
        args.extend(["--sandbox".into(), "workspace-write".into()]);
    } else {
        args.push("--sandbox".to_string());
        args.push("read-only".to_string());
    }

    if let Some(path) = schema_path {
        args.push("--output-schema".to_string());
        args.push(path.to_string_lossy().into_owned());
    }

    if effective_prompt.starts_with('-') {
        args.push("--".to_string());
    }
    args.push(effective_prompt);
    args
}

impl AiProvider for CodexProvider {
    fn kind(&self) -> AiProviderKind {
        AiProviderKind::Codex
    }

    #[tracing::instrument(skip_all, fields(provider = "codex"))]
    fn check_status(&self) -> Result<ProviderStatus, AppError> {
        let version_args = vec!["--version".to_string()];
        let version_out = match self.runner.run(&CliInvocation {
            provider: AiProviderKind::Codex,
            command_kind: "version",
            binary: "codex",
            args: &version_args,
            input: None,
            current_dir: None,
        }) {
            Ok(out) => out,
            Err(CliRunError::NotFound) => {
                return Ok(ProviderStatus {
                    provider: AiProviderKind::Codex,
                    status: ProviderAuthStatus::CliNotFound,
                    cli_version: None,
                    models: Vec::new(),
                    default_model_id: None,
                });
            }
            Err(CliRunError::Io(err)) => return Err(AppError::IoError(err)),
        };

        let cli_version = parse_version_line(&version_out.stdout);

        let login_args = vec!["login".to_string(), "status".to_string()];
        let login_out = match self.runner.run(&CliInvocation {
            provider: AiProviderKind::Codex,
            command_kind: "auth_status",
            binary: "codex",
            args: &login_args,
            input: None,
            current_dir: None,
        }) {
            Ok(out) => out,
            Err(CliRunError::NotFound) => {
                return Ok(ProviderStatus {
                    provider: AiProviderKind::Codex,
                    status: ProviderAuthStatus::CliNotFound,
                    cli_version: None,
                    models: Vec::new(),
                    default_model_id: None,
                });
            }
            Err(CliRunError::Io(err)) => return Err(AppError::IoError(err)),
        };

        let logged_in =
            parse_codex_login_status(login_out.exit_code, &login_out.stdout, &login_out.stderr);
        let status = if logged_in {
            ProviderAuthStatus::Ready
        } else {
            ProviderAuthStatus::LoginRequired
        };

        let catalog_args = ["debug", "models"].map(String::from);
        let models = self
            .runner
            .run(&CliInvocation {
                provider: AiProviderKind::Codex,
                command_kind: "models",
                binary: "codex",
                args: &catalog_args,
                input: None,
                current_dir: None,
            })
            .ok()
            .filter(|out| out.exit_code == Some(0))
            .map(|out| parse_codex_catalog(&out.stdout))
            .unwrap_or_default();
        let default_model_id = models.first().map(|m| m.id.clone());
        Ok(ProviderStatus {
            provider: AiProviderKind::Codex,
            status,
            cli_version,
            models,
            default_model_id,
        })
    }

    #[tracing::instrument(
        skip_all,
        fields(
            provider = "codex",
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

        let schema_file = request
            .json_schema
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(TempSchemaFile::create)
            .transpose()?;

        let args = build_codex_args(request, schema_file.as_ref().map(TempSchemaFile::path));

        let output = self
            .runner
            .run(&CliInvocation {
                provider: AiProviderKind::Codex,
                command_kind: "execute",
                binary: "codex",
                args: &args,
                input: None,
            current_dir: Some(Path::new(&request.repo_path)),
            })
            .map_err(|err| match err {
                CliRunError::NotFound => AppError::ProviderUnavailable(
                    "Codex CLI (codex) was not found in PATH. Install `codex` and run `codex login`."
                        .to_string(),
                ),
                CliRunError::Io(msg) => AppError::IoError(msg),
            })?;

        parse_codex_jsonl(&output.stdout, output.exit_code, &output.stderr)
    }
}
