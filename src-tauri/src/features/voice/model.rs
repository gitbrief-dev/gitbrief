use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};

use crate::contracts::{AppError, VoiceModelState, VoiceModelStatus};

pub(crate) const VOICE_MODEL_ID: &str = "ggml-large-v3-turbo-q5_0";
pub(crate) const VOICE_MODEL_FILENAME: &str = "ggml-large-v3-turbo-q5_0.bin";
pub(crate) const VOICE_MODEL_URL: &str =
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin";
pub(crate) const VOICE_MODEL_PROGRESS_EVENT: &str = "voice://model-download-progress";

const DOWNLOAD_CHUNK_SIZE: usize = 64 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(250);

static GLOBAL_COORDINATOR: OnceLock<DownloadCoordinator> = OnceLock::new();

pub(crate) fn global_coordinator() -> &'static DownloadCoordinator {
    GLOBAL_COORDINATOR.get_or_init(DownloadCoordinator::new)
}

#[derive(Default)]
struct CoordinatorState {
    active_target: Option<PathBuf>,
    generation: u64,
    latest_status: Option<VoiceModelStatus>,
    last_result: Option<(u64, Result<VoiceModelStatus, AppError>)>,
}

pub(crate) struct DownloadCoordinator {
    state: Mutex<CoordinatorState>,
    condvar: Condvar,
}

struct ActiveDownloadGuard<'a> {
    coordinator: &'a DownloadCoordinator,
    generation: u64,
    finished: bool,
}

impl Drop for ActiveDownloadGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            if let Ok(mut guard) = self.coordinator.state.lock() {
                if guard.generation == self.generation {
                    guard.active_target = None;
                    guard.last_result = Some((
                        self.generation,
                        Err(AppError::IoError(
                            "音声認識モデルのダウンロード処理が中断されました".into(),
                        )),
                    ));
                    self.coordinator.condvar.notify_all();
                }
            }
        }
    }
}

impl DownloadCoordinator {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(CoordinatorState::default()),
            condvar: Condvar::new(),
        }
    }

    pub(crate) fn inspect_status(&self, model_path: &Path) -> VoiceModelStatus {
        if let Ok(guard) = self.state.lock() {
            if guard.active_target.as_deref() == Some(model_path) {
                if let Some(status) = guard.latest_status.as_ref() {
                    if status.state == VoiceModelState::Downloading {
                        return status.clone();
                    }
                }
            }
        }

        inspect_disk_status(model_path)
    }

    #[tracing::instrument(
        skip_all,
        fields(
            model_id = VOICE_MODEL_ID,
            already_present = tracing::field::Empty,
            joined_inflight = tracing::field::Empty,
            total_bytes = tracing::field::Empty
        )
    )]
    pub(crate) fn prepare_model_from_url<F>(
        &self,
        model_path: &Path,
        download_url: &str,
        mut emit_progress: F,
    ) -> Result<VoiceModelStatus, AppError>
    where
        F: FnMut(&VoiceModelStatus) + Send,
    {
        let my_generation = {
            let mut guard = self.state.lock().map_err(|_| {
                AppError::IoError("音声認識モデル取得の同期ロックが破損しました".into())
            })?;

            while let Some(active_path) = guard.active_target.as_ref() {
                let same_target = active_path == model_path;
                let inflight_gen = guard.generation;
                guard = self.condvar.wait(guard).map_err(|_| {
                    AppError::IoError("音声認識モデル取得の待機中にロックが破損しました".into())
                })?;

                if same_target {
                    if let Some((res_gen, res)) = guard.last_result.as_ref() {
                        if *res_gen == inflight_gen {
                            let cloned = res.clone();
                            drop(guard);
                            tracing::Span::current().record("joined_inflight", true);
                            match &cloned {
                                Ok(status) => {
                                    tracing::Span::current().record("already_present", false);
                                    tracing::Span::current()
                                        .record("total_bytes", status.total_bytes);
                                    emit_progress(status);
                                }
                                Err(err) => {
                                    emit_progress(&make_error_status(model_path, err));
                                }
                            }
                            return cloned;
                        }
                    }
                }
            }

            if is_model_ready(model_path) {
                let ready = inspect_disk_status(model_path);
                guard.latest_status = Some(ready.clone());
                drop(guard);
                tracing::Span::current().record("joined_inflight", false);
                tracing::Span::current().record("already_present", true);
                tracing::Span::current().record("total_bytes", ready.total_bytes);
                emit_progress(&ready);
                return Ok(ready);
            }

            guard.generation = guard.generation.wrapping_add(1);
            let gen = guard.generation;
            guard.active_target = Some(model_path.to_path_buf());
            guard.last_result = None;
            gen
        };

        tracing::Span::current().record("joined_inflight", false);
        tracing::Span::current().record("already_present", false);

        let mut active_guard = ActiveDownloadGuard {
            coordinator: self,
            generation: my_generation,
            finished: false,
        };

        let result = (|| {
            if let Some(parent) = model_path.parent() {
                fs::create_dir_all(parent).map_err(|err| {
                    AppError::IoError(format!(
                        "音声認識モデル保存ディレクトリの作成に失敗しました {}: {err}",
                        parent.display()
                    ))
                })?;
            }
            self.download_to_part_and_rename(model_path, download_url, &mut emit_progress)
        })();

        match &result {
            Ok(status) => {
                tracing::Span::current().record("total_bytes", status.total_bytes);
                self.record_status(status);
            }
            Err(err) => {
                let err_status = make_error_status(model_path, err);
                self.record_status(&err_status);
                emit_progress(&err_status);
            }
        }

        if let Ok(mut guard) = self.state.lock() {
            guard.active_target = None;
            guard.last_result = Some((my_generation, result.clone()));
            self.condvar.notify_all();
        }
        active_guard.finished = true;

        result
    }

    fn download_to_part_and_rename<F>(
        &self,
        model_path: &Path,
        download_url: &str,
        emit_progress: &mut F,
    ) -> Result<VoiceModelStatus, AppError>
    where
        F: FnMut(&VoiceModelStatus),
    {
        let part_path = part_file_path(model_path);
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .timeout(None)
            .pool_max_idle_per_host(0)
            .build()
            .map_err(|err| {
                AppError::IoError(format!("HTTP クライアントの初期化に失敗しました: {err}"))
            })?;

        let mut response = client
            .get(download_url)
            .send()
            .and_then(|res| res.error_for_status())
            .map_err(|err| {
                AppError::IoError(format!("音声認識モデルのダウンロードに失敗しました: {err}"))
            })?;

        let total_bytes_u64 = response.content_length().unwrap_or(0);
        let initial_status = make_downloading_status(model_path, 0, total_bytes_u64);
        self.record_status(&initial_status);
        emit_progress(&initial_status);

        let file = File::create(&part_path).map_err(|err| {
            AppError::IoError(format!(
                "音声認識モデル一時ファイルの作成に失敗しました {}: {err}",
                part_path.display()
            ))
        })?;
        let mut writer = BufWriter::new(file);
        let mut buf = vec![0_u8; DOWNLOAD_CHUNK_SIZE];
        let mut downloaded_u64: u64 = 0;
        let mut last_pct: u32 = 0;
        let mut last_emit = Instant::now();

        let write_result: Result<(), AppError> = (|| {
            loop {
                let read = response.read(&mut buf).map_err(|err| {
                    AppError::IoError(format!(
                        "音声認識モデルストリームの受信中にエラーが発生しました: {err}"
                    ))
                })?;
                if read == 0 {
                    break;
                }
                writer.write_all(&buf[..read]).map_err(|err| {
                    AppError::IoError(format!(
                        "音声認識モデルファイルへの書き込みに失敗しました: {err}"
                    ))
                })?;
                downloaded_u64 = downloaded_u64.saturating_add(read as u64);

                let status = make_downloading_status(model_path, downloaded_u64, total_bytes_u64);
                let pct_advanced = status.progress_pct > last_pct;
                if pct_advanced || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                    last_pct = status.progress_pct;
                    last_emit = Instant::now();
                    self.record_status(&status);
                    emit_progress(&status);
                }
            }

            writer.flush().map_err(|err| {
                AppError::IoError(format!(
                    "音声認識モデルファイルの保存確定に失敗しました: {err}"
                ))
            })?;
            Ok(())
        })();

        drop(writer);

        if let Err(err) = write_result {
            let _ = fs::remove_file(&part_path);
            return Err(err);
        }

        if downloaded_u64 == 0 {
            let _ = fs::remove_file(&part_path);
            return Err(AppError::IoError(
                "ダウンロードした音声認識モデルが空でした".into(),
            ));
        }

        if model_path.exists() {
            let _ = fs::remove_file(model_path);
        }
        fs::rename(&part_path, model_path).map_err(|err| {
            let _ = fs::remove_file(&part_path);
            AppError::IoError(format!(
                "音声認識モデルの配置に失敗しました {}: {err}",
                model_path.display()
            ))
        })?;

        let ready = inspect_disk_status(model_path);
        self.record_status(&ready);
        emit_progress(&ready);
        Ok(ready)
    }

    fn record_status(&self, status: &VoiceModelStatus) {
        if let Ok(mut guard) = self.state.lock() {
            guard.latest_status = Some(status.clone());
        }
    }

    pub(crate) fn clear_idle_state(&self) {
        if let Ok(mut guard) = self.state.try_lock() {
            if guard.active_target.is_none() {
                guard.latest_status = None;
                guard.last_result = None;
            }
        }
    }
}

pub(crate) fn resolve_voice_model_path(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|err| AppError::IoError(format!("アプリデータ領域の取得に失敗しました: {err}")))?;
    Ok(app_data_dir
        .join("models")
        .join("whisper")
        .join(VOICE_MODEL_FILENAME))
}

pub(crate) fn ensure_voice_model_ready(app: &tauri::AppHandle) -> Result<PathBuf, AppError> {
    let model_path = resolve_voice_model_path(app)?;
    if is_model_ready(&model_path) {
        return Ok(model_path);
    }

    prepare_voice_model_with_app(app)?;
    if is_model_ready(&model_path) {
        Ok(model_path)
    } else {
        Err(AppError::IoError(format!(
            "ダウンロード後も音声認識モデルが見つかりません: {}",
            model_path.display()
        )))
    }
}

pub(crate) fn prepare_voice_model_with_app(
    app: &tauri::AppHandle,
) -> Result<VoiceModelStatus, AppError> {
    let model_path = resolve_voice_model_path(app)?;
    global_coordinator().prepare_model_from_url(&model_path, VOICE_MODEL_URL, |status| {
        if let Err(err) = app.emit(VOICE_MODEL_PROGRESS_EVENT, status) {
            tracing::warn!(error = %err, "failed to emit voice model download progress");
        }
    })
}

pub(crate) fn part_file_path(model_path: &Path) -> PathBuf {
    PathBuf::from(format!("{}.part", model_path.display()))
}

pub(crate) fn is_model_ready(model_path: &Path) -> bool {
    fs::metadata(model_path)
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

pub(crate) fn inspect_disk_status(model_path: &Path) -> VoiceModelStatus {
    match fs::metadata(model_path) {
        Ok(meta) if meta.is_file() && meta.len() > 0 => {
            let size = saturate_u32(meta.len());
            VoiceModelStatus {
                model_id: VOICE_MODEL_ID.to_string(),
                state: VoiceModelState::Ready,
                model_path: Some(model_path.to_string_lossy().into_owned()),
                downloaded_bytes: size,
                total_bytes: size,
                progress_pct: 100,
                message: Some("音声認識モデルは利用可能です".to_string()),
            }
        }
        _ => VoiceModelStatus {
            model_id: VOICE_MODEL_ID.to_string(),
            state: VoiceModelState::NotDownloaded,
            model_path: Some(model_path.to_string_lossy().into_owned()),
            downloaded_bytes: 0,
            total_bytes: 0,
            progress_pct: 0,
            message: Some("初回利用時に音声認識モデルを準備します".to_string()),
        },
    }
}

pub(crate) fn make_downloading_status(
    model_path: &Path,
    downloaded: u64,
    total: u64,
) -> VoiceModelStatus {
    let progress_pct = downloaded
        .saturating_mul(100)
        .checked_div(total)
        .unwrap_or(0)
        .min(100) as u32;
    VoiceModelStatus {
        model_id: VOICE_MODEL_ID.to_string(),
        state: VoiceModelState::Downloading,
        model_path: Some(model_path.to_string_lossy().into_owned()),
        downloaded_bytes: saturate_u32(downloaded),
        total_bytes: saturate_u32(total),
        progress_pct,
        message: Some(if total > 0 {
            format!("音声認識モデルを準備中 ({progress_pct}%)")
        } else {
            "音声認識モデルを準備中...".to_string()
        }),
    }
}

fn make_error_status(model_path: &Path, err: &AppError) -> VoiceModelStatus {
    VoiceModelStatus {
        model_id: VOICE_MODEL_ID.to_string(),
        state: VoiceModelState::Error,
        model_path: Some(model_path.to_string_lossy().into_owned()),
        downloaded_bytes: 0,
        total_bytes: 0,
        progress_pct: 0,
        message: Some(err.to_string()),
    }
}

fn saturate_u32(val: u64) -> u32 {
    u32::try_from(val).unwrap_or(u32::MAX)
}
