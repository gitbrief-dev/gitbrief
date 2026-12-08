//! Linux 待機時の CPU 張り付き解消と省メモリ維持シナリオの統合テスト。
//!
//! 定数配列の検査ではなく、アプリ起動の入口である `configure_process_memory_before_gui` を
//! 隔離された子プロセス環境で実行し、無指定起動時と明示指定時の実際の環境変数状態を検証する。

#[cfg(target_os = "linux")]
mod linux_startup_env_scenario {
    use std::process::Command;

    const WORKER_ENV: &str = "GITBRIEF_SCENARIO_ENV_WORKER";

    const MANAGED_ENV_KEYS: &[&str] = &[
        "Malloc",
        "JSC_libpasScavengeContinuously",
        "JSC_forceRAMSize",
        "JSC_criticalGCMemoryThreshold",
        "JSC_useJIT",
        "JSC_useDFGJIT",
        "JSC_useFTLJIT",
        "JSC_useWasm",
        "JSC_numberOfGCMarkers",
        "WEBKIT_DISABLE_DMABUF_RENDERER",
        "WEBKIT_DISABLE_COMPOSITING_MODE",
        "WEBKIT_SKIA_ENABLE_CPU_RENDERING",
        "WEBKIT_SKIA_CPU_PAINTING_THREADS",
        "MALLOC_ARENA_MAX",
        "MALLOC_MMAP_THRESHOLD_",
        "MALLOC_TRIM_THRESHOLD_",
    ];

    fn run_isolated_test(test_name: &str, overrides: &[(&str, &str)]) {
        let exe = std::env::current_exe().expect("resolve current test binary");
        let mut cmd = Command::new(exe);
        cmd.arg("--exact").arg(test_name).arg("--nocapture");
        for &key in MANAGED_ENV_KEYS {
            cmd.env_remove(key);
        }
        cmd.env(WORKER_ENV, "1");
        for &(key, value) in overrides {
            cmd.env(key, value);
        }

        let output = cmd.output().expect("spawn isolated scenario test process");
        assert!(
            output.status.success(),
            "isolated scenario test `{test_name}` failed (status={}):\nstdout:\n{}\nstderr:\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
    }

    #[test]
    fn default_linux_startup_avoids_libpas_spin_and_preserves_memory_tuning() {
        if std::env::var_os(WORKER_ENV).is_none() {
            run_isolated_test(
                "linux_startup_env_scenario::default_linux_startup_avoids_libpas_spin_and_preserves_memory_tuning",
                &[],
            );
            return;
        }

        gitbrief_lib::memory::configure_process_memory_before_gui();

        assert_eq!(
            std::env::var_os("JSC_libpasScavengeContinuously"),
            None,
            "JSC_libpasScavengeContinuously must not be set on default Linux startup because it busy-spins 100% CPU per process"
        );
        assert_eq!(
            std::env::var_os("Malloc"),
            None,
            "Malloc must remain unset so WebKit's periodic bMalloc/libpas scavenger continues returning freed pages"
        );

        let expected = [
            ("JSC_forceRAMSize", "67108864"),
            ("JSC_criticalGCMemoryThreshold", "0.5"),
            ("JSC_useJIT", "1"),
            ("JSC_useDFGJIT", "0"),
            ("JSC_useFTLJIT", "0"),
            ("JSC_useWasm", "0"),
            ("JSC_numberOfGCMarkers", "2"),
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
            ("WEBKIT_SKIA_ENABLE_CPU_RENDERING", "1"),
            ("WEBKIT_SKIA_CPU_PAINTING_THREADS", "1"),
            ("MALLOC_ARENA_MAX", "2"),
            ("MALLOC_MMAP_THRESHOLD_", "16384"),
            ("MALLOC_TRIM_THRESHOLD_", "16384"),
        ];
        for (key, value) in expected {
            assert_eq!(
                std::env::var(key).ok().as_deref(),
                Some(value),
                "expected Linux memory env default `{key}={value}` to be applied on startup"
            );
        }
    }

    #[test]
    fn explicit_user_env_overrides_are_preserved_on_linux_startup() {
        if std::env::var_os(WORKER_ENV).is_none() {
            run_isolated_test(
                "linux_startup_env_scenario::explicit_user_env_overrides_are_preserved_on_linux_startup",
                &[
                    ("JSC_forceRAMSize", "134217728"),
                    ("JSC_libpasScavengeContinuously", "0"),
                ],
            );
            return;
        }

        gitbrief_lib::memory::configure_process_memory_before_gui();

        assert_eq!(
            std::env::var("JSC_forceRAMSize").ok().as_deref(),
            Some("134217728"),
            "explicit user override for JSC_forceRAMSize must not be overwritten"
        );
        assert_eq!(
            std::env::var("JSC_libpasScavengeContinuously")
                .ok()
                .as_deref(),
            Some("0"),
            "explicit user override for JSC_libpasScavengeContinuously must not be overwritten"
        );
        assert_eq!(
            std::env::var("JSC_useDFGJIT").ok().as_deref(),
            Some("0"),
            "unset defaults must still be populated alongside explicit user overrides"
        );
    }
}
