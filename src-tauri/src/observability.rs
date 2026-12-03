use std::path::{Path, PathBuf};
use std::sync::Once;

use opentelemetry::global;
use opentelemetry::trace::TracerProvider as _;
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::WithExportConfig;
use opentelemetry_sdk::logs::SdkLoggerProvider;
use opentelemetry_sdk::metrics::SdkMeterProvider;
use opentelemetry_sdk::trace::SdkTracerProvider;
use opentelemetry_sdk::Resource;
use tracing_appender::non_blocking::WorkerGuard;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::EnvFilter;

#[cfg(all(unix, feature = "profiling"))]
use pyroscope::backend::{pprof_backend, BackendConfig, PprofConfig};
#[cfg(all(unix, feature = "profiling"))]
use pyroscope::pyroscope::{PyroscopeAgentBuilder, PyroscopeAgentRunning};
#[cfg(all(unix, feature = "profiling"))]
use pyroscope::PyroscopeAgent;

static PANIC_HOOK_ONCE: Once = Once::new();

pub struct ObservabilityGuard {
    _file_guard: Option<WorkerGuard>,
    tracer_provider: Option<SdkTracerProvider>,
    logger_provider: Option<SdkLoggerProvider>,
    meter_provider: Option<SdkMeterProvider>,
    _otel_runtime: Option<tokio::runtime::Runtime>,
    #[cfg(all(unix, feature = "profiling"))]
    pyroscope_agent: Option<PyroscopeAgent<PyroscopeAgentRunning>>,
}

impl ObservabilityGuard {
    pub fn flush(&self) {
        if let Some(provider) = &self.tracer_provider {
            let _ = provider.force_flush();
        }
        if let Some(provider) = &self.logger_provider {
            let _ = provider.force_flush();
        }
        if let Some(provider) = &self.meter_provider {
            let _ = provider.force_flush();
        }
    }
}

impl Drop for ObservabilityGuard {
    fn drop(&mut self) {
        #[cfg(all(unix, feature = "profiling"))]
        if let Some(agent) = self.pyroscope_agent.take() {
            if let Ok(ready) = agent.stop() {
                ready.shutdown();
            }
        }
        if let Some(provider) = self.tracer_provider.take() {
            let _ = provider.shutdown();
        }
        if let Some(provider) = self.logger_provider.take() {
            let _ = provider.shutdown();
        }
        if let Some(provider) = self.meter_provider.take() {
            let _ = provider.shutdown();
        }
    }
}

fn default_log_dir(app_data_dir: Option<&Path>) -> PathBuf {
    if let Some(dir) = app_data_dir {
        return dir.join("logs");
    }
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("dev.gitbrief.app")
        .join("logs")
}

fn install_panic_hook() {
    PANIC_HOOK_ONCE.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let location = info
                .location()
                .map(|loc| format!("{}:{}:{}", loc.file(), loc.line(), loc.column()))
                .unwrap_or_else(|| "unknown".to_string());
            let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
                (*s).to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };
            tracing::error!(
                panic.location = %location,
                panic.message = %payload,
                "unhandled panic captured"
            );
            prev(info);
        }));
    });
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn build_otel_providers(
    endpoint: &str,
    service_name: &str,
) -> Option<(
    tokio::runtime::Runtime,
    SdkTracerProvider,
    SdkLoggerProvider,
    SdkMeterProvider,
)> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .ok()?;

    let resource = Resource::builder()
        .with_service_name(service_name.to_string())
        .with_attribute(opentelemetry::KeyValue::new(
            "service.version",
            env!("CARGO_PKG_VERSION"),
        ))
        .build();

    let use_http = endpoint.ends_with(":4318") || endpoint.contains(":4318/");

    let (tracer_provider, logger_provider, meter_provider) = runtime.block_on(async {
        let span_exporter = if use_http {
            opentelemetry_otlp::SpanExporter::builder()
                .with_http()
                .with_endpoint(format!("{}/v1/traces", endpoint.trim_end_matches('/')))
                .build()
        } else {
            opentelemetry_otlp::SpanExporter::builder()
                .with_tonic()
                .with_endpoint(endpoint.to_string())
                .build()
        };

        let log_exporter = if use_http {
            opentelemetry_otlp::LogExporter::builder()
                .with_http()
                .with_endpoint(format!("{}/v1/logs", endpoint.trim_end_matches('/')))
                .build()
        } else {
            opentelemetry_otlp::LogExporter::builder()
                .with_tonic()
                .with_endpoint(endpoint.to_string())
                .build()
        };

        let metric_exporter = if use_http {
            opentelemetry_otlp::MetricExporter::builder()
                .with_http()
                .with_endpoint(format!("{}/v1/metrics", endpoint.trim_end_matches('/')))
                .build()
        } else {
            opentelemetry_otlp::MetricExporter::builder()
                .with_tonic()
                .with_endpoint(endpoint.to_string())
                .build()
        };

        let tracer_provider = match span_exporter {
            Ok(exp) => SdkTracerProvider::builder()
                .with_resource(resource.clone())
                .with_batch_exporter(exp)
                .build(),
            Err(_) => SdkTracerProvider::builder()
                .with_resource(resource.clone())
                .build(),
        };

        let logger_provider = match log_exporter {
            Ok(exp) => SdkLoggerProvider::builder()
                .with_resource(resource.clone())
                .with_batch_exporter(exp)
                .build(),
            Err(_) => SdkLoggerProvider::builder()
                .with_resource(resource.clone())
                .build(),
        };

        let meter_provider = match metric_exporter {
            Ok(exp) => SdkMeterProvider::builder()
                .with_resource(resource)
                .with_periodic_exporter(exp)
                .build(),
            Err(_) => SdkMeterProvider::builder().with_resource(resource).build(),
        };

        (tracer_provider, logger_provider, meter_provider)
    });

    global::set_tracer_provider(tracer_provider.clone());
    global::set_meter_provider(meter_provider.clone());

    Some((runtime, tracer_provider, logger_provider, meter_provider))
}

#[cfg(all(unix, feature = "profiling"))]
fn start_pyroscope(url: &str, service_name: &str) -> Option<PyroscopeAgent<PyroscopeAgentRunning>> {
    let agent = PyroscopeAgentBuilder::new(
        url,
        service_name,
        100,
        "pyroscope-rs",
        env!("CARGO_PKG_VERSION"),
        pprof_backend(PprofConfig::default(), BackendConfig::default()),
    )
    .build()
    .ok()?;
    agent.start().ok()
}

/// Initialize local JSON rotating logs (offline by default), optional OTLP telemetry
/// when `GITBRIEF_OTEL_ENDPOINT` is set, and optional Pyroscope profiling under
/// `--features profiling` + `GITBRIEF_PYROSCOPE_URL`.
///
/// Privacy rule: never log or trace source code contents, file bodies, audio transcripts,
/// or credentials.
pub fn init(app_data_dir: Option<&Path>, service_name: &str) -> ObservabilityGuard {
    let log_dir = default_log_dir(app_data_dir);
    let file_guard = if std::fs::create_dir_all(&log_dir).is_ok() {
        let file_appender = tracing_appender::rolling::daily(&log_dir, "gitbrief.log");
        let (non_blocking, guard) = tracing_appender::non_blocking::NonBlockingBuilder::default()
            .buffered_lines_limit(256)
            .finish(file_appender);
        Some((non_blocking, guard))
    } else {
        None
    };

    let env_filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,gitbrief_lib=debug,gitbrief=debug"));

    let otel_endpoint = non_empty_env("GITBRIEF_OTEL_ENDPOINT");
    let otel = otel_endpoint
        .as_deref()
        .and_then(|endpoint| build_otel_providers(endpoint, service_name));

    let (otel_runtime, tracer_provider, logger_provider, meter_provider) = match otel {
        Some((rt, tp, lp, mp)) => (Some(rt), Some(tp), Some(lp), Some(mp)),
        None => (None, None, None, None),
    };

    let otel_trace_layer = tracer_provider
        .as_ref()
        .map(|tp| tracing_opentelemetry::layer().with_tracer(tp.tracer("gitbrief")));
    let otel_log_layer = logger_provider
        .as_ref()
        .map(OpenTelemetryTracingBridge::new);

    let (non_blocking_writer, worker_guard) = match file_guard {
        Some((writer, guard)) => (Some(writer), Some(guard)),
        None => (None, None),
    };

    let json_file_layer = non_blocking_writer.map(|writer| {
        tracing_subscriber::fmt::layer()
            .json()
            .with_target(true)
            .with_current_span(true)
            .with_span_list(false)
            .with_writer(writer)
    });

    let _ = tracing_subscriber::registry()
        .with(env_filter)
        .with(json_file_layer)
        .with(otel_trace_layer)
        .with(otel_log_layer)
        .try_init();

    install_panic_hook();

    #[cfg(all(unix, feature = "profiling"))]
    let pyroscope_agent =
        non_empty_env("GITBRIEF_PYROSCOPE_URL").and_then(|url| start_pyroscope(&url, service_name));

    tracing::info!(
        service = service_name,
        otel_enabled = otel_endpoint.is_some(),
        log_dir = %log_dir.display(),
        "observability initialized"
    );

    ObservabilityGuard {
        _file_guard: worker_guard,
        tracer_provider,
        logger_provider,
        meter_provider,
        _otel_runtime: otel_runtime,
        #[cfg(all(unix, feature = "profiling"))]
        pyroscope_agent,
    }
}
