use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::contracts::{AppError, ManifestSetupReadyPayload, StartManifestSetupRequest};

use super::github_api::{AgentAuthContext, GitHubAppApi, GitHubAppManifestConversion};
use super::store::{AgentAuthPaths, AgentBotConfig, SecretStore, TokenCache};

const MANIFEST_APP_HOME_URL: &str = "https://github.com/gitbrief-dev/gitbrief";
const DEFAULT_MANIFEST_APP_NAME: &str = "GitBrief Agent Bot";
const DEFAULT_SETUP_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_REQUEST_LINE_BYTES: usize = 8 * 1024;
const MAX_HEADER_DRAIN_BYTES: usize = 128 * 1024;
const MAX_PENDING_CONNECTIONS: usize = 16;
const IDLE_CONNECTION_TIMEOUT: Duration = Duration::from_secs(3);

static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);
static ACTIVE_SESSION: OnceLock<Mutex<Option<ActiveManifestSession>>> = OnceLock::new();

#[derive(Clone)]
struct ActiveManifestSession {
    id: u64,
    cancelled: Arc<AtomicBool>,
}

fn active_session_slot() -> &'static Mutex<Option<ActiveManifestSession>> {
    ACTIVE_SESSION.get_or_init(|| Mutex::new(None))
}

pub(crate) fn cancel_active_manifest_setup() -> Result<(), AppError> {
    let mut guard = active_session_slot().lock().map_err(|_| {
        AppError::IoError("Manifest セットアップの同期ロックが破損しました。".to_string())
    })?;
    if let Some(session) = guard.take() {
        session.cancelled.store(true, Ordering::Release);
    }
    Ok(())
}

struct SessionRegistrationGuard {
    id: u64,
    cancelled: Arc<AtomicBool>,
}

impl SessionRegistrationGuard {
    fn register() -> Result<Self, AppError> {
        let id = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut guard = active_session_slot().lock().map_err(|_| {
            AppError::IoError("Manifest セットアップの同期ロックが破損しました。".to_string())
        })?;
        if let Some(previous) = guard.take() {
            previous.cancelled.store(true, Ordering::Release);
        }
        *guard = Some(ActiveManifestSession {
            id,
            cancelled: Arc::clone(&cancelled),
        });
        Ok(Self { id, cancelled })
    }
}

impl Drop for SessionRegistrationGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = active_session_slot().lock() {
            if guard.as_ref().is_some_and(|cur| cur.id == self.id) {
                *guard = None;
            }
        }
    }
}

pub(crate) trait BrowserLauncher: Send + Sync {
    fn open_url(&self, url: &str) -> Result<(), String>;
}

#[derive(Debug, Default)]
pub(crate) struct SystemBrowserLauncher;

impl BrowserLauncher for SystemBrowserLauncher {
    fn open_url(&self, url: &str) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        let mut cmd = {
            let mut c = Command::new("open");
            c.arg(url);
            c
        };
        #[cfg(target_os = "linux")]
        let mut cmd = {
            let mut c = Command::new("xdg-open");
            c.arg(url);
            c
        };
        #[cfg(target_os = "windows")]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "start", "", url]);
            c
        };

        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|err| format!("failed to launch browser: {err}"))
            .and_then(|status| {
                if status.success() {
                    Ok(())
                } else {
                    Err(format!("browser launcher exited with {status}"))
                }
            })
    }
}

#[derive(Serialize)]
struct GitHubAppManifestHookAttributes<'a> {
    url: &'a str,
    active: bool,
}

#[derive(Serialize)]
struct GitHubAppManifestPermissions<'a> {
    contents: &'a str,
    pull_requests: &'a str,
    workflows: &'a str,
    issues: &'a str,
    actions: &'a str,
    checks: &'a str,
    metadata: &'a str,
}

#[derive(Serialize)]
struct GitHubAppManifestPayload<'a> {
    name: &'a str,
    url: &'a str,
    redirect_url: &'a str,
    public: bool,
    hook_attributes: GitHubAppManifestHookAttributes<'a>,
    default_permissions: GitHubAppManifestPermissions<'a>,
    default_events: [&'a str; 0],
}

pub(crate) struct PreparedManifestHtml {
    pub start_html: String,
    pub start_url: String,
    pub account_target: String,
    pub state: String,
}

pub(crate) fn build_manifest_start_page(
    port: u16,
    state: &str,
    request: &StartManifestSetupRequest,
) -> Result<PreparedManifestHtml, AppError> {
    let app_name = request
        .app_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_MANIFEST_APP_NAME);

    let (action_base, account_target) = match request
        .organization_login
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(org) => {
            validate_org_login(org)?;
            (
                format!("https://github.com/organizations/{org}/settings/apps/new"),
                org.to_string(),
            )
        }
        None => (
            "https://github.com/settings/apps/new".to_string(),
            "個人アカウント".to_string(),
        ),
    };

    let start_url = format!("http://127.0.0.1:{port}/start");
    let redirect_url = format!("http://127.0.0.1:{port}/callback");
    let action_url = format!("{action_base}?state={state}");

    let manifest = GitHubAppManifestPayload {
        name: app_name,
        url: MANIFEST_APP_HOME_URL,
        redirect_url: &redirect_url,
        public: false,
        hook_attributes: GitHubAppManifestHookAttributes {
            url: MANIFEST_APP_HOME_URL,
            active: false,
        },
        default_permissions: GitHubAppManifestPermissions {
            contents: "write",
            pull_requests: "write",
            workflows: "write",
            issues: "write",
            actions: "read",
            checks: "read",
            metadata: "read",
        },
        default_events: [],
    };
    let manifest_json = serde_json::to_string(&manifest).map_err(|err| {
        AppError::IoError(format!(
            "GitHub App Manifest JSON の生成に失敗しました: {err}"
        ))
    })?;

    let escaped_action = escape_html(&action_url);
    let escaped_manifest = escape_html(&manifest_json);
    let escaped_name = escape_html(app_name);

    let start_html = format!(
        r#"<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <title>GitBrief Agent Bot セットアップ</title>
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }}
    .card {{ background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 28px 32px; max-width: 480px; text-align: center; }}
    button {{ margin-top: 16px; background: #10b981; color: #052e16; border: 0; border-radius: 8px; padding: 10px 18px; font-weight: 600; cursor: pointer; }}
  </style>
</head>
<body>
  <div class="card">
    <h2>GitHub App を作成しています...</h2>
    <p>「{escaped_name}」の設定を GitHub へ送信しています。自動的に遷移しない場合は下のボタンを押してください。</p>
    <form id="manifest-form" method="post" action="{escaped_action}">
      <input type="hidden" name="manifest" value="{escaped_manifest}" />
      <button type="submit">GitHub で続行</button>
    </form>
  </div>
  <script>document.getElementById('manifest-form').submit();</script>
</body>
</html>"#
    );

    Ok(PreparedManifestHtml {
        start_html,
        start_url,
        account_target,
        state: state.to_string(),
    })
}

pub(crate) fn run_manifest_setup_with_deps<F>(
    ctx: &AgentAuthContext<'_>,
    browser_launcher: &dyn BrowserLauncher,
    request: &StartManifestSetupRequest,
    external_cancel: Option<Arc<AtomicBool>>,
    timeout: Duration,
    mut on_ready: F,
) -> Result<GitHubAppManifestConversion, AppError>
where
    F: FnMut(&ManifestSetupReadyPayload),
{
    let session_guard = SessionRegistrationGuard::register()?;
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|err| {
        AppError::IoError(format!(
            "ローカル Manifest コールバックサーバーの待受に失敗しました: {err}"
        ))
    })?;
    listener.set_nonblocking(true).map_err(|err| {
        AppError::IoError(format!(
            "ローカル Manifest サーバーの非同期設定に失敗しました: {err}"
        ))
    })?;
    let port = listener
        .local_addr()
        .map_err(|err| AppError::IoError(format!("待受ポートの取得に失敗しました: {err}")))?
        .port();

    let state = generate_csrf_state()?;
    let prepared = build_manifest_start_page(port, &state, request)?;

    let ready_payload = ManifestSetupReadyPayload {
        start_url: prepared.start_url.clone(),
        account_target: prepared.account_target.clone(),
    };
    on_ready(&ready_payload);

    if let Err(err) = browser_launcher.open_url(&prepared.start_url) {
        tracing::warn!(error = %err, "failed to open browser automatically for GitHub App manifest");
    }

    let started = Instant::now();
    let mut pending: Vec<PendingConnection> = Vec::new();
    loop {
        if session_guard.cancelled.load(Ordering::Acquire)
            || external_cancel
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
        {
            return Err(AppError::GitError(
                "GitHub App のセットアップがキャンセルされました。".to_string(),
            ));
        }

        if started.elapsed() >= timeout {
            return Err(AppError::GitError(
                "GitHub App のセットアップがタイムアウトしました。再度お試しください。".to_string(),
            ));
        }

        let mut made_progress = false;
        while pending.len() < MAX_PENDING_CONNECTIONS {
            match listener.accept() {
                Ok((stream, _addr)) => {
                    if let Err(err) = stream.set_nonblocking(true) {
                        tracing::warn!(
                            error = %err,
                            "failed to configure non-blocking mode on manifest callback socket"
                        );
                        continue;
                    }
                    pending.push(PendingConnection {
                        stream,
                        buf: Vec::new(),
                        accepted_at: Instant::now(),
                    });
                    made_progress = true;
                }
                Err(err) if err.kind() == ErrorKind::WouldBlock => break,
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) => {
                    return Err(AppError::IoError(format!(
                        "Manifest コールバック待受中にエラーが発生しました: {err}"
                    )));
                }
            }
        }

        let mut next_pending = Vec::with_capacity(pending.len());
        for mut conn in pending {
            match poll_pending_connection(&mut conn) {
                ConnectionReadState::NeedMore(progressed) => {
                    if progressed {
                        made_progress = true;
                    }
                    next_pending.push(conn);
                }
                ConnectionReadState::EmptyOrIdle => {
                    tracing::debug!(
                        elapsed_ms = conn.accepted_at.elapsed().as_millis() as u64,
                        "closed idle or empty manifest callback connection without error"
                    );
                    made_progress = true;
                }
                ConnectionReadState::Malformed(reason) => {
                    tracing::warn!(
                        reason,
                        bytes_read = conn.buf.len(),
                        "rejected malformed HTTP request line on manifest callback server"
                    );
                    let _ = write_html_response(
                        &mut conn.stream,
                        400,
                        "Bad Request",
                        "<h1>Bad Request</h1>",
                    );
                    made_progress = true;
                }
                ConnectionReadState::Ready { method, target } => {
                    made_progress = true;
                    if let Some(outcome) = dispatch_http_request(
                        &mut conn.stream,
                        &method,
                        &target,
                        &prepared,
                        ctx.api,
                        ctx.paths,
                        ctx.secret_store,
                        ctx.cache,
                    ) {
                        return outcome;
                    }
                }
            }
        }
        pending = next_pending;

        if !made_progress {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

struct PendingConnection {
    stream: TcpStream,
    buf: Vec<u8>,
    accepted_at: Instant,
}

enum ConnectionReadState {
    NeedMore(bool),
    EmptyOrIdle,
    Malformed(&'static str),
    Ready { method: String, target: String },
}

fn poll_pending_connection(conn: &mut PendingConnection) -> ConnectionReadState {
    let mut chunk = [0_u8; 2048];
    let mut progressed = false;

    loop {
        if let Some(line_end) = conn.buf.iter().position(|&b| b == b'\n') {
            return match parse_http_request_line(&conn.buf[..line_end]) {
                Ok((method, target)) => ConnectionReadState::Ready { method, target },
                Err(reason) => ConnectionReadState::Malformed(reason),
            };
        }

        if conn.buf.len() >= MAX_REQUEST_LINE_BYTES {
            return ConnectionReadState::Malformed("request_line_too_long");
        }

        let remaining = MAX_REQUEST_LINE_BYTES - conn.buf.len();
        let to_read = remaining.min(chunk.len());
        match conn.stream.read(&mut chunk[..to_read]) {
            Ok(0) => {
                if conn.buf.is_empty() {
                    return ConnectionReadState::EmptyOrIdle;
                }
                return match parse_http_request_line(&conn.buf) {
                    Ok((method, target)) => ConnectionReadState::Ready { method, target },
                    Err(reason) => ConnectionReadState::Malformed(reason),
                };
            }
            Ok(n) => {
                conn.buf.extend_from_slice(&chunk[..n]);
                progressed = true;
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(err) if err.kind() == ErrorKind::WouldBlock => break,
            Err(_) => {
                if conn.buf.is_empty() {
                    return ConnectionReadState::EmptyOrIdle;
                }
                return ConnectionReadState::Malformed("socket_read_error");
            }
        }
    }

    if conn.accepted_at.elapsed() >= IDLE_CONNECTION_TIMEOUT {
        if conn.buf.is_empty() {
            return ConnectionReadState::EmptyOrIdle;
        }
        return ConnectionReadState::Malformed("incomplete_request_line_timeout");
    }

    ConnectionReadState::NeedMore(progressed)
}

pub(crate) fn parse_http_request_line(raw_line: &[u8]) -> Result<(String, String), &'static str> {
    let trimmed_bytes = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
    let line = std::str::from_utf8(trimmed_bytes).map_err(|_| "non_utf8_request_line")?;
    let mut parts = line.split_whitespace();
    let method = parts.next().ok_or("missing_method")?.to_string();
    let target = parts.next().ok_or("missing_target")?.to_string();
    if method.is_empty() || target.is_empty() {
        return Err("empty_method_or_target");
    }
    Ok((method, target))
}

pub(crate) fn run_manifest_setup_default_timeout<F>(
    ctx: &AgentAuthContext<'_>,
    browser_launcher: &dyn BrowserLauncher,
    request: &StartManifestSetupRequest,
    on_ready: F,
) -> Result<GitHubAppManifestConversion, AppError>
where
    F: FnMut(&ManifestSetupReadyPayload),
{
    run_manifest_setup_with_deps(
        ctx,
        browser_launcher,
        request,
        None,
        DEFAULT_SETUP_TIMEOUT,
        on_ready,
    )
}

#[allow(clippy::too_many_arguments)]
fn dispatch_http_request(
    stream: &mut TcpStream,
    method: &str,
    target: &str,
    prepared: &PreparedManifestHtml,
    api: &dyn GitHubAppApi,
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
) -> Option<Result<GitHubAppManifestConversion, AppError>> {
    drain_incoming_nonblocking(stream);
    if method != "GET" {
        let _ = write_html_response(
            stream,
            405,
            "Method Not Allowed",
            "<h1>Method Not Allowed</h1>",
        );
        return None;
    }

    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    match path {
        "/start" => {
            let _ = write_html_response(stream, 200, "OK", &prepared.start_html);
            None
        }
        "/callback" => Some(handle_callback(
            stream,
            query,
            &prepared.state,
            api,
            paths,
            secret_store,
            cache,
        )),
        _ => {
            let _ = write_html_response(stream, 404, "Not Found", "<h1>Not Found</h1>");
            None
        }
    }
}

fn handle_callback(
    stream: &mut TcpStream,
    query: &str,
    expected_state: &str,
    api: &dyn GitHubAppApi,
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    cache: &TokenCache,
) -> Result<GitHubAppManifestConversion, AppError> {
    let params = parse_query_params(query);

    let provided_state = params.get("state").map(String::as_str).unwrap_or("");
    if !constant_time_eq(provided_state.as_bytes(), expected_state.as_bytes()) {
        let body = render_status_html(
            "セットアップ検証に失敗しました",
            "CSRF 検証パラメータ（state）が一致しません。GitBrief からやり直してください。",
            false,
        );
        let _ = write_html_response(stream, 400, "Bad Request", &body);
        return Err(AppError::GitError(
            "GitHub App Manifest コールバックの state 検証に失敗しました。".to_string(),
        ));
    }

    if let Some(gh_error) = params.get("error").filter(|s| !s.trim().is_empty()) {
        let detail = params
            .get("error_description")
            .map(String::as_str)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(gh_error.as_str());
        let body = render_status_html(
            "セットアップが中断されました",
            "GitHub 側で App 作成がキャンセルまたは拒否されました。このタブを閉じて GitBrief へお戻りください。",
            false,
        );
        let _ = write_html_response(stream, 400, "Bad Request", &body);
        return Err(AppError::GitError(format!(
            "GitHub 側で App 作成が中断されました: {detail}"
        )));
    }

    let code = params
        .get("code")
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            let body = render_status_html(
                "セットアップに失敗しました",
                "GitHub からの認証コード（code）が見つかりませんでした。",
                false,
            );
            let _ = write_html_response(stream, 400, "Bad Request", &body);
            AppError::GitError(
                "GitHub App Manifest コールバックに code が含まれていません。".to_string(),
            )
        })?;

    let conversion = match api.exchange_manifest_code(code) {
        Ok(conv) => conv,
        Err(err) => {
            let app_err = err.into_app_error("GitHub App Manifest code の変換に失敗しました");
            let body = render_status_html(
                "GitHub App の登録に失敗しました",
                "コードの交換処理に失敗しました。GitBrief に戻って再度お試しください。",
                false,
            );
            let _ = write_html_response(stream, 502, "Bad Gateway", &body);
            return Err(app_err);
        }
    };

    if let Err(err) = persist_converted_app(paths, secret_store, cache, api, &conversion) {
        let body = render_status_html(
            "秘密鍵の保存に失敗しました",
            "GitHub App は作成されましたが、ローカル保存に失敗しました。GitBrief で手動登録をご利用ください。",
            false,
        );
        let _ = write_html_response(stream, 500, "Internal Server Error", &body);
        return Err(err);
    }

    let body = render_status_html(
        "GitBrief Agent Bot の作成が完了しました",
        "このタブを閉じて GitBrief アプリへお戻りください。続けて対象リポジトリへ App をインストールできます。",
        true,
    );
    let _ = write_html_response(stream, 200, "OK", &body);
    Ok(conversion)
}

fn persist_converted_app(
    paths: &dyn AgentAuthPaths,
    secret_store: &dyn SecretStore,
    _cache: &TokenCache,
    api: &dyn GitHubAppApi,
    conversion: &GitHubAppManifestConversion,
) -> Result<(), AppError> {
    let mut config = AgentBotConfig::load(paths)?;
    if config
        .app_id
        .as_ref()
        .is_some_and(|id| id != &conversion.id)
    {
        return Err(AppError::GitError(
            "この導入先には別の App が登録されています。".into(),
        ));
    }

    if let (Some(expected), Some(actual)) =
        (paths.organization(), conversion.owner_login.as_deref())
    {
        if !expected.eq_ignore_ascii_case(actual) {
            return Err(AppError::GitError(
                "GitHub が返した App 所有者と導入先が一致しません。".into(),
            ));
        }
    }
    let storage_backend = secret_store.store_private_key(&conversion.id, &conversion.pem)?;
    let slug = conversion.slug.clone();
    config.registered_owner = conversion
        .owner_login
        .clone()
        .or_else(|| paths.organization().map(str::to_owned));
    config.app_id = Some(conversion.id.clone());
    config.app_slug = Some(slug.clone());
    config.bot_actor_login = Some(format!("{slug}[bot]"));
    config.app_html_url = Some(conversion.html_url.clone());
    config.install_app_url = Some(format!("https://github.com/apps/{slug}/installations/new"));
    config.key_storage = Some(storage_backend);
    config.installations = Vec::new();
    if config.viewer_login.is_none() {
        if let Ok(Some(viewer)) = api.fetch_viewer_login() {
            config.viewer_login = Some(viewer);
        }
    }
    config.save(paths)
}

fn drain_incoming_nonblocking(stream: &mut TcpStream) {
    if stream.set_nonblocking(true).is_err() {
        return;
    }
    let mut discard = [0_u8; 4096];
    let mut drained = 0usize;
    while drained < MAX_HEADER_DRAIN_BYTES {
        match stream.read(&mut discard) {
            Ok(0) => break,
            Ok(n) => drained += n,
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

fn write_html_response(
    stream: &mut TcpStream,
    status_code: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    drain_incoming_nonblocking(stream);
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let bytes = body.as_bytes();
    let header = format!(
        "HTTP/1.1 {status_code} {reason}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(bytes)?;
    stream.flush()?;
    let _ = stream.shutdown(Shutdown::Write);
    Ok(())
}

fn render_status_html(title: &str, message: &str, ok: bool) -> String {
    let escaped_title = escape_html(title);
    let escaped_message = escape_html(message);
    let accent = if ok { "#10b981" } else { "#f59e0b" };
    format!(
        r#"<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <title>{escaped_title}</title>
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }}
    .card {{ background: #1e293b; border: 1px solid {accent}; border-radius: 12px; padding: 28px 32px; max-width: 480px; text-align: center; }}
    h2 {{ color: {accent}; margin-top: 0; }}
  </style>
</head>
<body>
  <div class="card">
    <h2>{escaped_title}</h2>
    <p>{escaped_message}</p>
  </div>
</body>
</html>"#
    )
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut idx = 0;
    while idx < bytes.len() {
        match bytes[idx] {
            b'+' => {
                out.push(b' ');
                idx += 1;
            }
            b'%' if idx + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[idx + 1]), hex_val(bytes[idx + 2])) {
                    out.push((hi << 4) | lo);
                    idx += 3;
                    continue;
                }
                out.push(b'%');
                idx += 1;
            }
            b => {
                out.push(b);
                idx += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

pub(super) fn validate_org_login(org: &str) -> Result<(), AppError> {
    if org.is_empty()
        || org.len() > 39
        || org.starts_with('-')
        || org.ends_with('-')
        || !org.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(AppError::GitError(format!(
            "Organization 名の形式が不正です: '{org}'"
        )));
    }
    Ok(())
}

fn escape_html(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            other => escaped.push(other),
        }
    }
    escaped
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0_u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn generate_csrf_state() -> Result<String, AppError> {
    let mut bytes = [0_u8; 32];
    #[cfg(unix)]
    {
        let mut file = std::fs::File::open("/dev/urandom").map_err(|err| {
            AppError::IoError(format!("乱数ソースの読み込みに失敗しました: {err}"))
        })?;
        file.read_exact(&mut bytes)
            .map_err(|err| AppError::IoError(format!("CSRF state の生成に失敗しました: {err}")))?;
    }
    #[cfg(not(unix))]
    {
        use std::collections::hash_map::RandomState;
        use std::hash::{BuildHasher, Hasher};
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for chunk in bytes.chunks_mut(8) {
            let mut hasher = RandomState::new().build_hasher();
            hasher.write_u128(now);
            hasher.write_u32(std::process::id());
            let val = hasher.finish().to_le_bytes();
            chunk.copy_from_slice(&val[..chunk.len()]);
        }
    }
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok(hex)
}
