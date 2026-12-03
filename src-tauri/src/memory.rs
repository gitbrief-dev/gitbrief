use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Once, OnceLock};
use std::time::{Duration, Instant};

use crate::contracts::AppError;

/// Maximum libgit2 global object cache size (4 MiB instead of the 256 MiB default).
const LIBGIT2_CACHE_MAX_BYTES: isize = 4 * 1024 * 1024;
/// Maximum size of a single Tree object cached by libgit2 (128 KiB).
const LIBGIT2_TREE_OBJECT_LIMIT_BYTES: usize = 128 * 1024;
/// Packfile mmap window size (1 MiB instead of the 32 MiB default).
const LIBGIT2_MWINDOW_SIZE_BYTES: usize = 1024 * 1024;
/// Total mapped packfile window limit across open repositories (16 MiB).
const LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum number of open packfile descriptors kept mapped by libgit2.
const LIBGIT2_MWINDOW_FILE_LIMIT: usize = 32;

/// Minimum interval between automatic allocator trims after heavy backend commands.
const AUTO_TRIM_COOLDOWN_MS: u64 = 500;
/// Delay before running a trailing-edge trim after a burst of heavy commands.
const TRAILING_TRIM_DELAY: Duration = Duration::from_millis(600);

/// Compact Tokio runtime parameters for the GUI process.
const TOKIO_WORKER_THREADS: usize = 2;
const TOKIO_MAX_BLOCKING_THREADS: usize = 8;
const TOKIO_BLOCKING_KEEP_ALIVE: Duration = Duration::from_secs(10);

/// Sentinel indicating that `maybe_trim_after_heavy_command` has not run yet.
const NEVER_TRIMMED_MS: u64 = u64::MAX;

static LIBGIT2_OPTS_ONCE: Once = Once::new();
static COMPACT_TOKIO_RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
static PROCESS_START: OnceLock<Instant> = OnceLock::new();
static LAST_TRIM_MS: AtomicU64 = AtomicU64::new(NEVER_TRIMMED_MS);
static PENDING_TRAILING_TRIM: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "linux")]
const LINUX_DEFAULT_ENV_VARS: &[(&str, &str)] = &[
    // Avoid DMA-BUF / GPU compositor overhead in WebKitGTK child processes.
    ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
    ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
    ("WEBKIT_SKIA_ENABLE_CPU_RENDERING", "1"),
    ("WEBKIT_SKIA_CPU_PAINTING_THREADS", "1"),
    // Keep glibc arenas bounded and return >=16 KiB allocations via munmap (do NOT set `Malloc`,
    // which would disable WebKit's bMalloc/libpas scavenger and pin WebProcess heap pages).
    ("MALLOC_ARENA_MAX", "2"),
    ("MALLOC_MMAP_THRESHOLD_", "16384"),
    ("MALLOC_TRIM_THRESHOLD_", "16384"),
    // Continuously scavenge freed libpas/bMalloc pages and tune JSC GC to a 64 MiB RAM budget.
    // Enable Baseline JIT only (DFG/FTL off) so virtualized Diff scrolling stays smooth while
    // keeping executable JIT footprint around ~2 MiB and resident PrivDirty under 100 MiB.
    ("JSC_libpasScavengeContinuously", "1"),
    ("JSC_forceRAMSize", "67108864"),
    ("JSC_criticalGCMemoryThreshold", "0.5"),
    ("JSC_useJIT", "1"),
    ("JSC_useDFGJIT", "0"),
    ("JSC_useFTLJIT", "0"),
    ("JSC_useWasm", "0"),
    ("JSC_numberOfGCMarkers", "2"),
];

#[cfg(all(target_os = "linux", target_env = "gnu"))]
mod glibc_malloc {
    use std::ffi::c_int;

    const M_TRIM_THRESHOLD: c_int = -1;
    const M_TOP_PAD: c_int = -2;
    const M_MMAP_THRESHOLD: c_int = -3;
    const M_ARENA_MAX: c_int = -8;

    const TRIM_THRESHOLD_BYTES: c_int = 16 * 1024;
    const TOP_PAD_BYTES: c_int = 32 * 1024;
    const MMAP_THRESHOLD_BYTES: c_int = 16 * 1024;
    const ARENA_MAX_COUNT: c_int = 2;

    extern "C" {
        fn mallopt(param: c_int, value: c_int) -> c_int;
        fn malloc_trim(pad: usize) -> c_int;
    }

    pub(super) fn configure() {
        // SAFETY: `mallopt` is a standard glibc allocator tuning function with documented
        // `M_*` parameter constants; called once during startup before worker threads spawn.
        unsafe {
            let _ = mallopt(M_ARENA_MAX, ARENA_MAX_COUNT);
            let _ = mallopt(M_MMAP_THRESHOLD, MMAP_THRESHOLD_BYTES);
            let _ = mallopt(M_TRIM_THRESHOLD, TRIM_THRESHOLD_BYTES);
            let _ = mallopt(M_TOP_PAD, TOP_PAD_BYTES);
        }
    }

    pub(super) fn trim() -> bool {
        // SAFETY: `malloc_trim(0)` is thread-safe in glibc and releases free top-of-heap
        // pages back to the OS without invalidating any live allocations.
        unsafe { malloc_trim(0) != 0 }
    }
}

/// Apply process-wide allocator, Linux WebKitGTK environment, and libgit2 memory limits.
///
/// Must be called from the main thread before spawning worker threads or initializing GTK/WebKit.
pub fn configure_process_memory_before_gui() {
    configure_linux_env_defaults();
    configure_allocator_defaults();
    configure_libgit2_limits();
}

/// Apply non-GUI allocator and libgit2 limits for benchmarks and backend-only tools.
pub fn configure_process_memory_for_backend() {
    configure_allocator_defaults();
    configure_libgit2_limits();
}

/// Install a compact Tokio runtime as Tauri's async runtime to avoid spawning one worker thread
/// per logical CPU core and multiplying per-thread allocator arenas.
pub fn install_compact_async_runtime() {
    if COMPACT_TOKIO_RUNTIME.get().is_some() {
        return;
    }
    let built = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(TOKIO_WORKER_THREADS)
        .max_blocking_threads(TOKIO_MAX_BLOCKING_THREADS)
        .thread_keep_alive(TOKIO_BLOCKING_KEEP_ALIVE)
        .thread_name("gitbrief-async")
        .enable_all()
        .build();
    match built {
        Ok(rt) => {
            let handle = rt.handle().clone();
            if COMPACT_TOKIO_RUNTIME.set(rt).is_ok() {
                tauri::async_runtime::set(handle);
            }
        }
        Err(err) => {
            tracing::warn!(error = %err, "failed to build compact Tokio runtime; falling back to default");
        }
    }
}

/// Configure libgit2 global cache and packfile mmap window limits once per process.
pub fn configure_libgit2_limits() {
    LIBGIT2_OPTS_ONCE.call_once(|| {
        // SAFETY: Guarded by `Once` and invoked before concurrent libgit2 usage; libgit2 global
        // option setters accept plain integer bounds without holding external pointers.
        unsafe {
            let _ = git2::opts::set_cache_max_size(LIBGIT2_CACHE_MAX_BYTES);
            let _ = git2::opts::set_cache_object_limit(git2::ObjectType::Blob, 0);
            let _ = git2::opts::set_cache_object_limit(
                git2::ObjectType::Tree,
                LIBGIT2_TREE_OBJECT_LIMIT_BYTES,
            );
            let _ = git2::opts::set_mwindow_size(LIBGIT2_MWINDOW_SIZE_BYTES);
            let _ = git2::opts::set_mwindow_mapped_limit(LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES);
            let _ = git2::opts::set_mwindow_file_limit(LIBGIT2_MWINDOW_FILE_LIMIT);
        }
    });
}

/// Return free glibc heap pages back to the OS immediately (no-op on non-glibc targets).
pub fn trim_allocator_memory() -> bool {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        glibc_malloc::trim()
    }
    #[cfg(not(all(target_os = "linux", target_env = "gnu")))]
    {
        false
    }
}

/// Throttled allocator trim intended for the end of heavy backend commands so bursty calls
/// avoid repeated `malloc_trim` scans while scheduling a single trailing-edge trim to reclaim
/// memory freed by the last command in a burst.
pub(crate) fn maybe_trim_after_heavy_command() -> bool {
    let now_ms = elapsed_since_start_ms();
    let prev = LAST_TRIM_MS.load(Ordering::Relaxed);
    if !should_run_throttled_trim(prev, now_ms) {
        schedule_trailing_trim();
        return false;
    }
    if LAST_TRIM_MS
        .compare_exchange(prev, now_ms, Ordering::AcqRel, Ordering::Relaxed)
        .is_ok()
    {
        let _ = trim_allocator_memory();
        return true;
    }
    schedule_trailing_trim();
    false
}

fn should_run_throttled_trim(prev_ms: u64, now_ms: u64) -> bool {
    prev_ms == NEVER_TRIMMED_MS || now_ms.saturating_sub(prev_ms) >= AUTO_TRIM_COOLDOWN_MS
}

fn schedule_trailing_trim() {
    if PENDING_TRAILING_TRIM
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let handle = tokio::runtime::Handle::try_current()
        .ok()
        .or_else(|| COMPACT_TOKIO_RUNTIME.get().map(|rt| rt.handle().clone()));
    let Some(handle) = handle else {
        PENDING_TRAILING_TRIM.store(false, Ordering::Release);
        return;
    };
    let blocking_handle = handle.clone();
    handle.spawn(async move {
        tokio::time::sleep(TRAILING_TRIM_DELAY).await;
        PENDING_TRAILING_TRIM.store(false, Ordering::Release);
        let _ = blocking_handle
            .spawn_blocking(|| {
                let _ = trim_allocator_memory();
                LAST_TRIM_MS.store(elapsed_since_start_ms(), Ordering::Release);
            })
            .await;
    });
}

/// Configure WebKitGTK global memory pressure settings before the first WebView is created.
pub(crate) fn configure_webkit_before_window_creation() {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{MemoryPressureSettings, WebsiteDataManager};

        let mut settings = MemoryPressureSettings::new();
        settings.set_memory_limit(96);
        settings.set_conservative_threshold(0.5);
        settings.set_strict_threshold(0.75);
        settings.set_poll_interval(2.0);
        // Never kill the WebProcess on transient large-diff spikes; only trigger GC/cache release.
        settings.set_kill_threshold(0.0);
        WebsiteDataManager::set_memory_pressure_settings(&mut settings);
    }
}

/// Tune a newly constructed Tauri `WebviewWindow` for minimal resident footprint on Linux.
pub(crate) fn configure_webview(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::{
            CacheModel, HardwareAccelerationPolicy, SettingsExt, WebContextExt, WebViewExt,
        };

        if let Err(err) = window.with_webview(|platform_webview| {
            let webview = platform_webview.inner();
            if let Some(context) = webview.context() {
                context.set_cache_model(CacheModel::DocumentViewer);
                context.set_spell_checking_enabled(false);
                context.clear_cache();
            }
            if let Some(settings) = webview.settings() {
                settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
                settings.set_enable_page_cache(false);
                settings.set_enable_webgl(false);
                settings.set_enable_dns_prefetching(false);
                settings.set_enable_offline_web_application_cache(false);
                settings.set_enable_html5_database(false);
                settings.set_enable_media_capabilities(false);
                settings.set_enable_webrtc(false);
                settings.set_enable_encrypted_media(false);
                settings.set_enable_hyperlink_auditing(false);
            }
        }) {
            tracing::warn!(error = %err, "failed to apply Linux WebKitGTK memory tuning");
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
    }
}

/// Clear WebView resource/memory caches across all active windows (Linux WebKitGTK).
fn clear_webview_caches(app: &tauri::AppHandle) {
    #[cfg(target_os = "linux")]
    {
        use tauri::Manager;
        use webkit2gtk::{WebContextExt, WebViewExt};

        for window in app.webview_windows().values() {
            let _ = window.with_webview(|platform_webview| {
                let webview = platform_webview.inner();
                if let Some(context) = webview.context() {
                    context.clear_cache();
                }
            });
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
    }
}

/// Explicitly release idle backend caches, WebView resource caches, and allocator pages.
///
/// Called by the frontend when leaving heavy views (Diff -> Graph), switching repositories,
/// closing heavy overlays, or when the window becomes hidden/idle.
#[tauri::command]
#[specta::specta]
#[tracing::instrument(
    skip_all,
    fields(
        reason = reason.as_deref().unwrap_or("unspecified"),
        whisper_released = tracing::field::Empty,
        tokens_pruned = tracing::field::Empty,
        allocator_trimmed = tracing::field::Empty
    )
)]
pub async fn release_idle_memory(
    app: tauri::AppHandle,
    reason: Option<String>,
) -> Result<(), AppError> {
    clear_webview_caches(&app);
    let (whisper_released, tokens_pruned, trimmed) = crate::run_blocking(|| {
        let whisper_released = crate::features::voice::release_idle_voice_resources();
        let tokens_pruned = crate::features::agent_auth::prune_idle_token_cache();
        let trimmed = trim_allocator_memory();
        Ok((whisper_released, tokens_pruned, trimmed))
    })
    .await?;

    let span = tracing::Span::current();
    span.record("whisper_released", whisper_released);
    span.record("tokens_pruned", tokens_pruned);
    span.record("allocator_trimmed", trimmed);
    Ok(())
}

fn configure_allocator_defaults() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    glibc_malloc::configure();
}

fn configure_linux_env_defaults() {
    #[cfg(target_os = "linux")]
    {
        for &(key, value) in LINUX_DEFAULT_ENV_VARS {
            if std::env::var_os(key).is_none() {
                std::env::set_var(key, value);
            }
        }
    }
}

fn elapsed_since_start_ms() -> u64 {
    let start = PROCESS_START.get_or_init(Instant::now);
    u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configure_libgit2_limits_sets_bounded_cache_and_mwindow_caps() {
        configure_libgit2_limits();

        // SAFETY: Reading libgit2 global integer options configured by `Once` above.
        unsafe {
            let (_current, allowed) =
                git2::opts::get_cached_memory().expect("read libgit2 cached memory");
            assert_eq!(allowed, LIBGIT2_CACHE_MAX_BYTES);

            let mwindow_size = git2::opts::get_mwindow_size().expect("read mwindow size");
            assert_eq!(mwindow_size, LIBGIT2_MWINDOW_SIZE_BYTES);

            let mapped_limit =
                git2::opts::get_mwindow_mapped_limit().expect("read mwindow mapped limit");
            assert_eq!(mapped_limit, LIBGIT2_MWINDOW_MAPPED_LIMIT_BYTES);

            let file_limit = git2::opts::get_mwindow_file_limit().expect("read mwindow file limit");
            assert_eq!(file_limit, LIBGIT2_MWINDOW_FILE_LIMIT);
        }
    }

    #[test]
    fn allocator_trim_and_throttled_trim_succeed_without_panicking() {
        configure_allocator_defaults();
        assert!(should_run_throttled_trim(NEVER_TRIMMED_MS, 0));
        assert!(!should_run_throttled_trim(0, AUTO_TRIM_COOLDOWN_MS - 1));
        assert!(should_run_throttled_trim(0, AUTO_TRIM_COOLDOWN_MS));

        let mut scratch = vec![0u8; 2 * 1024 * 1024];
        scratch[0] = 1;
        drop(scratch);
        let _ = trim_allocator_memory();
        let _ = maybe_trim_after_heavy_command();
        assert!(!maybe_trim_after_heavy_command());
    }

    #[test]
    fn idle_resource_cleanup_helpers_are_idempotent() {
        let _ = crate::features::voice::release_idle_voice_resources();
        let _ = crate::features::agent_auth::prune_idle_token_cache();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_env_defaults_preserve_bmalloc_scavenger_and_tune_jsc() {
        assert!(
            !LINUX_DEFAULT_ENV_VARS.iter().any(|(k, _)| *k == "Malloc"),
            "setting Malloc disables WebKit's bMalloc/libpas scavenger and pins WebProcess heap"
        );
        assert!(LINUX_DEFAULT_ENV_VARS
            .iter()
            .any(|(k, v)| *k == "JSC_libpasScavengeContinuously" && *v == "1"));
        assert!(LINUX_DEFAULT_ENV_VARS
            .iter()
            .any(|(k, v)| *k == "JSC_forceRAMSize" && *v == "67108864"));
        assert!(LINUX_DEFAULT_ENV_VARS
            .iter()
            .any(|(k, v)| *k == "JSC_useJIT" && *v == "1"));
        assert!(LINUX_DEFAULT_ENV_VARS
            .iter()
            .any(|(k, v)| *k == "JSC_useDFGJIT" && *v == "0"));
        assert!(LINUX_DEFAULT_ENV_VARS
            .iter()
            .any(|(k, v)| *k == "JSC_useFTLJIT" && *v == "0"));
    }
}
