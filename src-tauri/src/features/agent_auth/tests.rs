use std::collections::VecDeque;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use git2::Repository;
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use rsa::pkcs1::EncodeRsaPrivateKey;
use rsa::pkcs8::{EncodePrivateKey, EncodePublicKey, LineEnding};
use rsa::rand_core::OsRng;
use rsa::RsaPrivateKey;
use serde_json::Value;

use crate::contracts::{
    AgentBotInstallation, AgentCliClient, AppError, BotInstallationScope,
    CreateBotPullRequestRequest, HookExecutionPolicy, InstallCliHooksRequest, KeyStorageBackend,
    ManifestSetupReadyPayload, RegisterManualAppRequest, SetAgentHookPolicyRequest,
    StartManifestSetupRequest, UninstallCliHooksRequest,
};

use super::cli::{execute_askpass, run_headless_cli_with_deps};
use super::github_api::mock::{MockGitHubAppApi, MockGitHubAppApiState};
use super::github_api::{
    acquire_installation_token_at, AgentAuthContext, GitHubApiError, GitHubAppInfo,
    GitHubAppManifestConversion, GitHubCreatedPullRequest, GitHubInstallationAccessToken,
};
use super::integrations::{
    classify_shell_command, evaluate_hook_stdin, CommandInterception, InterceptKind,
};
use super::jwt::{generate_github_app_jwt_at, GitHubAppJwtClaims};
use super::manifest_server::{
    build_manifest_start_page, run_manifest_setup_with_deps, BrowserLauncher,
};
use super::store::{
    parse_rfc3339_utc_unix_secs, AgentAuthPaths, AgentBotConfig, OsSecretBackend, SecretStore,
    SystemSecretStore, TestAgentAuthPaths, TokenCache,
};
use super::{
    build_bot_child_env, create_pull_request_as_bot_with_deps, get_agent_bot_status_with_deps,
    install_agent_cli_hooks_with_deps, parse_github_owner_repo, push_branch_as_bot_with_deps,
    register_github_app_manual_with_deps, set_agent_hook_policy_with_deps,
    test_agent_bot_token_with_deps, uninstall_agent_cli_hooks_with_deps,
};

static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let id = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "gitbrief-agent-auth-test-{prefix}-{}-{id}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        Self { path: dir }
    }

    fn paths(&self) -> TestAgentAuthPaths {
        let data_dir = self.path.join("xdg-data");
        let home_dir = self.path.join("home");
        fs::create_dir_all(&data_dir).expect("create test data dir");
        fs::create_dir_all(&home_dir).expect("create test home dir");
        TestAgentAuthPaths { data_dir, home_dir }
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct GeneratedRsaTestKey {
    pkcs1_pem: String,
    pkcs8_pem: String,
    public_spki_pem: String,
}

fn generate_test_rsa_key() -> GeneratedRsaTestKey {
    let private_key = RsaPrivateKey::new(&mut OsRng, 2048).expect("generate test 2048-bit RSA key");
    let pkcs1_pem = private_key
        .to_pkcs1_pem(LineEnding::LF)
        .expect("encode PKCS#1 PEM")
        .to_string();
    let pkcs8_pem = private_key
        .to_pkcs8_pem(LineEnding::LF)
        .expect("encode PKCS#8 PEM")
        .to_string();
    let public_spki_pem = private_key
        .to_public_key()
        .to_public_key_pem(LineEnding::LF)
        .expect("encode public SPKI PEM");

    GeneratedRsaTestKey {
        pkcs1_pem,
        pkcs8_pem,
        public_spki_pem,
    }
}

struct FailingOsSecretBackend {
    kind: Option<KeyStorageBackend>,
}

impl OsSecretBackend for FailingOsSecretBackend {
    fn backend_kind(&self) -> Option<KeyStorageBackend> {
        self.kind
    }

    fn store(&self, _account: &str, _encoded_secret: &str) -> Result<(), String> {
        Err("simulated headless keychain failure".to_string())
    }

    fn load(&self, _account: &str) -> Result<Option<String>, String> {
        Err("simulated headless keychain failure".to_string())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Default)]
struct InMemoryOsSecretBackend {
    kind: Option<KeyStorageBackend>,
    items: Mutex<std::collections::HashMap<String, String>>,
}

impl OsSecretBackend for InMemoryOsSecretBackend {
    fn backend_kind(&self) -> Option<KeyStorageBackend> {
        self.kind
    }

    fn store(&self, account: &str, encoded_secret: &str) -> Result<(), String> {
        self.items
            .lock()
            .unwrap()
            .insert(account.to_string(), encoded_secret.to_string());
        Ok(())
    }

    fn load(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self.items.lock().unwrap().get(account).cloned())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.items.lock().unwrap().remove(account);
        Ok(())
    }
}

#[derive(Default)]
struct MockBrowserLauncher {
    opened_urls: Mutex<Vec<String>>,
}

impl BrowserLauncher for MockBrowserLauncher {
    fn open_url(&self, url: &str) -> Result<(), String> {
        self.opened_urls.lock().unwrap().push(url.to_string());
        Ok(())
    }
}

fn init_test_github_repo(dir: &Path, remote_url: &str) {
    Repository::init(dir).expect("init git repo");
    let status = crate::git_env::git_command()
        .args(["symbolic-ref", "HEAD", "refs/heads/main"])
        .current_dir(dir)
        .status()
        .expect("set HEAD main");
    assert!(status.success());

    let repo = Repository::open(dir).expect("open git repo");
    let mut cfg = repo.config().expect("git config");
    cfg.set_str("user.name", "Tester").unwrap();
    cfg.set_str("user.email", "tester@example.com").unwrap();

    fs::write(dir.join("README.md"), "# Test\n").unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("README.md")).unwrap();
    index.write().unwrap();
    let tree_id = index.write_tree().unwrap();
    let tree = repo.find_tree(tree_id).unwrap();
    let sig = repo.signature().unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "chore: init", &tree, &[])
        .unwrap();

    repo.remote("origin", remote_url).unwrap();
}

#[test]
fn jwt_signs_rs256_claims_for_both_pkcs1_and_pkcs8_keys() {
    let keypair = generate_test_rsa_key();
    let now = 1_764_720_000_u64;
    let decoding_key =
        DecodingKey::from_rsa_pem(keypair.public_spki_pem.as_bytes()).expect("public decoding key");
    let mut validation = Validation::new(Algorithm::RS256);
    validation.validate_exp = false;

    for pem in [&keypair.pkcs1_pem, &keypair.pkcs8_pem] {
        let token = generate_github_app_jwt_at("987654", pem, now).expect("sign RS256 JWT");
        let decoded =
            decode::<GitHubAppJwtClaims>(&token, &decoding_key, &validation).expect("verify JWT");
        assert_eq!(decoded.header.alg, Algorithm::RS256);
        assert_eq!(decoded.claims.iss, "987654");
        assert_eq!(decoded.claims.iat, now - 60);
        assert_eq!(decoded.claims.exp, now + 540);
    }

    let pub_err = generate_github_app_jwt_at("987654", &keypair.public_spki_pem, now)
        .expect_err("public key must be rejected");
    assert!(!pub_err.to_string().contains(&keypair.public_spki_pem));
}

#[test]
fn secret_store_falls_back_to_0600_file_and_supports_os_backend() {
    let guard = TempDirGuard::new("secret-store");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();

    // 1. OS keychain fails -> fallback to 0600 local file inside XDG test dir
    let fallback_store = SystemSecretStore::with_os_backend(
        &paths,
        Box::new(FailingOsSecretBackend {
            kind: Some(KeyStorageBackend::MacOsKeychain),
        }),
    );
    let backend = fallback_store
        .store_private_key("112233", &keypair.pkcs8_pem)
        .expect("store fallback key");
    assert_eq!(backend, KeyStorageBackend::ProtectedLocalFile);

    let key_file = paths.fallback_private_key_path("112233").unwrap();
    assert!(key_file.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&key_file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let dir_mode = fs::metadata(paths.agent_auth_dir())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o700);
    }

    let loaded = fallback_store
        .load_private_key("112233", Some(KeyStorageBackend::ProtectedLocalFile))
        .expect("load fallback key");
    assert_eq!(loaded.as_deref(), Some(keypair.pkcs8_pem.as_str()));

    fallback_store.delete_private_key("112233").unwrap();
    assert!(!key_file.exists());

    // 2. Working OS backend stores base64-encoded secret and deletes stale fallback file
    let os_store = SystemSecretStore::with_os_backend(
        &paths,
        Box::new(InMemoryOsSecretBackend {
            kind: Some(KeyStorageBackend::LinuxSecretService),
            items: Mutex::new(Default::default()),
        }),
    );
    let backend2 = os_store
        .store_private_key("445566", &keypair.pkcs1_pem)
        .expect("store in OS backend");
    assert_eq!(backend2, KeyStorageBackend::LinuxSecretService);
    assert!(!paths.fallback_private_key_path("445566").unwrap().exists());
    assert_eq!(
        os_store
            .load_private_key("445566", Some(KeyStorageBackend::LinuxSecretService))
            .unwrap()
            .as_deref(),
        Some(keypair.pkcs1_pem.as_str())
    );
}

#[test]
fn token_cache_auto_reissues_within_120s_and_across_3_to_7_days_and_persists_0600() {
    let guard = TempDirGuard::new("token-cache");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let storage = store
        .store_private_key("778899", &keypair.pkcs8_pem)
        .unwrap();

    let cfg = AgentBotConfig {
        app_id: Some("778899".to_string()),
        app_slug: Some("gitbrief-agent".to_string()),
        bot_actor_login: Some("gitbrief-agent[bot]".to_string()),
        key_storage: Some(storage),
        ..Default::default()
    };
    cfg.save(&paths).unwrap();

    // Base timestamp: 2025-12-03T00:00:00Z = 1764720000
    let t0 = parse_rfc3339_utc_unix_secs("2025-12-03T00:00:00Z").unwrap();
    assert_eq!(t0, 1_764_720_000);

    let mut queue = VecDeque::new();
    queue.push_back(Ok(GitHubInstallationAccessToken {
        token: "test-inst-token-1".to_string(),
        expires_at: "2025-12-03T01:00:00Z".to_string(),
        permissions: vec![
            "contents: write".to_string(),
            "pull_requests: write".to_string(),
        ],
    }));
    queue.push_back(Ok(GitHubInstallationAccessToken {
        token: "test-inst-token-2".to_string(),
        expires_at: "2025-12-03T01:58:01Z".to_string(),
        permissions: vec![
            "contents: write".to_string(),
            "pull_requests: write".to_string(),
        ],
    }));
    queue.push_back(Ok(GitHubInstallationAccessToken {
        token: "test-inst-token-3-day".to_string(),
        expires_at: "2025-12-06T01:00:00Z".to_string(),
        permissions: vec![
            "contents: write".to_string(),
            "pull_requests: write".to_string(),
        ],
    }));
    queue.push_back(Ok(GitHubInstallationAccessToken {
        token: "test-inst-token-7-day".to_string(),
        expires_at: "2025-12-10T01:00:00Z".to_string(),
        permissions: vec![
            "contents: write".to_string(),
            "pull_requests: write".to_string(),
        ],
    }));

    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        repo_installation: Some(Ok(AgentBotInstallation {
            installation_id: "55501".to_string(),
            account_login: "gitbrief-dev".to_string(),
            account_type: "Organization".to_string(),
            scope: BotInstallationScope::AllRepositories,
            html_url: None,
        })),
        access_token_queue: queue,
        ..Default::default()
    });

    let cache = TokenCache::new();
    let ctx = AgentAuthContext {
        paths: &paths,
        secret_store: &store,
        cache: &cache,
        api: &api,
    };
    let (tok1, actor) =
        acquire_installation_token_at(&ctx, "gitbrief-dev", "gitbrief", false, t0).unwrap();
    assert_eq!(actor, "gitbrief-agent[bot]");
    assert_eq!(tok1.token, "test-inst-token-1");
    assert_eq!(api.state.lock().unwrap().issued_token_count, 1);

    // Ensure Debug output never reveals token
    assert!(!format!("{tok1:?}").contains("test-inst-token-1"));

    // Check 0600 file permission on token-cache.json
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let cache_mode = fs::metadata(paths.token_cache_path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(cache_mode, 0o600);
    }

    // Separate process TokenCache hits disk cache when >= 120s remains (121s left)
    let cold_process_cache = TokenCache::new();
    let cold_ctx = AgentAuthContext {
        paths: &paths,
        secret_store: &store,
        cache: &cold_process_cache,
        api: &api,
    };
    let (tok_hit, _) =
        acquire_installation_token_at(&cold_ctx, "gitbrief-dev", "gitbrief", false, t0 + 3479)
            .unwrap();
    assert_eq!(tok_hit.token, "test-inst-token-1");
    assert_eq!(api.state.lock().unwrap().issued_token_count, 1);

    // Remaining < 120s (119s left at t0 + 3481) -> auto-reissue seamlessly
    let (tok2, _) =
        acquire_installation_token_at(&cold_ctx, "gitbrief-dev", "gitbrief", false, t0 + 3481)
            .unwrap();
    assert_eq!(tok2.token, "test-inst-token-2");
    assert_eq!(api.state.lock().unwrap().issued_token_count, 2);

    // 3 days later -> auto-reissue seamlessly without user interaction
    let (tok3, _) = acquire_installation_token_at(
        &cold_ctx,
        "gitbrief-dev",
        "gitbrief",
        false,
        t0 + 3 * 86_400,
    )
    .unwrap();
    assert_eq!(tok3.token, "test-inst-token-3-day");
    assert_eq!(api.state.lock().unwrap().issued_token_count, 3);

    // 7 days later -> auto-reissue seamlessly
    let (tok4, _) = acquire_installation_token_at(
        &cold_ctx,
        "gitbrief-dev",
        "gitbrief",
        false,
        t0 + 7 * 86_400,
    )
    .unwrap();
    assert_eq!(tok4.token, "test-inst-token-7-day");
    assert_eq!(api.state.lock().unwrap().issued_token_count, 4);
}

#[test]
fn create_pull_request_retries_once_on_401_by_invalidating_cached_token() {
    let guard = TempDirGuard::new("pr-401-retry");
    let paths = guard.paths();
    let repo_dir = guard.path.join("repo");
    init_test_github_repo(&repo_dir, "https://github.com/gitbrief-dev/gitbrief.git");

    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let storage = store.store_private_key("3311", &keypair.pkcs8_pem).unwrap();

    let cfg = AgentBotConfig {
        app_id: Some("3311".to_string()),
        app_slug: Some("gitbrief-agent".to_string()),
        bot_actor_login: Some("gitbrief-agent[bot]".to_string()),
        key_storage: Some(storage),
        ..Default::default()
    };
    cfg.save(&paths).unwrap();

    // Pre-populate a non-expired token that GitHub rejects with 401
    let cache = TokenCache::new();
    let now = super::jwt::current_unix_secs().unwrap();
    let cache_key = super::github_api::repo_token_cache_key("3311", "gitbrief-dev", "gitbrief");
    cache
        .store_token(
            &paths,
            &cache_key,
            super::store::CachedInstallationToken {
                app_id: "3311".to_string(),
                installation_id: "9001".to_string(),
                repo_slug: "gitbrief-dev/gitbrief".to_string(),
                token: "revoked-cached-token".to_string(),
                expires_at: "2099-01-01T00:00:00Z".to_string(),
                expires_at_unix: now + 3600,
                permissions: vec![
                    "contents: write".to_string(),
                    "pull_requests: write".to_string(),
                ],
            },
        )
        .unwrap();

    let mut pr_queue = VecDeque::new();
    pr_queue.push_back(Err(GitHubApiError::Unauthorized(
        "Bad credentials".to_string(),
    )));
    pr_queue.push_back(Ok(GitHubCreatedPullRequest {
        number: 42,
        title: "feat: bot PR".to_string(),
        html_url: "https://github.com/gitbrief-dev/gitbrief/pull/42".to_string(),
        author_login: "gitbrief-agent[bot]".to_string(),
        head_ref: "feat/bot-test".to_string(),
        base_ref: "main".to_string(),
    }));

    let mut token_queue = VecDeque::new();
    token_queue.push_back(Ok(GitHubInstallationAccessToken {
        token: "reissued-fresh-token".to_string(),
        expires_at: "2099-01-01T01:00:00Z".to_string(),
        permissions: vec![
            "contents: write".to_string(),
            "pull_requests: write".to_string(),
        ],
    }));

    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        repo_installation: Some(Ok(AgentBotInstallation {
            installation_id: "9001".to_string(),
            account_login: "gitbrief-dev".to_string(),
            account_type: "Organization".to_string(),
            scope: BotInstallationScope::AllRepositories,
            html_url: None,
        })),
        access_token_queue: token_queue,
        create_pr_queue: pr_queue,
        ..Default::default()
    });

    let res = create_pull_request_as_bot_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &CreateBotPullRequestRequest {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            head_branch: Some("feat/bot-test".to_string()),
            base_branch: "main".to_string(),
            title: "feat: bot PR".to_string(),
            body: "Automated PR".to_string(),
            draft: false,
            push_first: false,
        },
    )
    .expect("create_pull_request_as_bot should succeed on retry");

    assert_eq!(res.pr_number, 42);
    assert_eq!(res.author_login, "gitbrief-agent[bot]");
    let state = api.state.lock().unwrap();
    assert_eq!(state.issued_token_count, 1);
    assert_eq!(
        state.create_pr_tokens_seen,
        vec![
            "revoked-cached-token".to_string(),
            "reissued-fresh-token".to_string()
        ]
    );
}

#[test]
fn manifest_start_page_builds_personal_and_org_forms_with_required_permissions() {
    let personal = build_manifest_start_page(
        45123,
        "state-abc",
        &StartManifestSetupRequest {
            app_name: Some("My Brief Bot".to_string()),
            organization_login: None,
        },
    )
    .unwrap();
    assert!(personal
        .start_html
        .contains("https://github.com/settings/apps/new?state=state-abc"));
    assert!(personal.start_html.contains("My Brief Bot"));
    assert!(personal
        .start_html
        .contains("http://127.0.0.1:45123/callback"));
    assert!(personal.start_html.contains("&quot;public&quot;:false"));
    assert!(personal.start_html.contains("&quot;active&quot;:false"));
    assert!(personal
        .start_html
        .contains("https://github.com/gitbrief-dev/gitbrief"));
    assert!(personal
        .start_html
        .contains("&quot;contents&quot;:&quot;write&quot;"));
    assert!(personal
        .start_html
        .contains("&quot;pull_requests&quot;:&quot;write&quot;"));
    assert!(personal
        .start_html
        .contains("&quot;workflows&quot;:&quot;write&quot;"));
    assert!(personal
        .start_html
        .contains("&quot;issues&quot;:&quot;write&quot;"));
    assert!(personal
        .start_html
        .contains("&quot;actions&quot;:&quot;read&quot;"));
    assert!(personal
        .start_html
        .contains("&quot;checks&quot;:&quot;read&quot;"));
    assert!(personal
        .start_html
        .contains("&quot;metadata&quot;:&quot;read&quot;"));
    assert!(!personal.start_html.contains("administration"));
    assert!(!personal.start_html.contains("secrets"));

    let org = build_manifest_start_page(
        45123,
        "state-xyz",
        &StartManifestSetupRequest {
            app_name: None,
            organization_login: Some("gitbrief-dev".to_string()),
        },
    )
    .unwrap();
    assert!(org.start_html.contains(
        "https://github.com/organizations/gitbrief-dev/settings/apps/new?state=state-xyz"
    ));
    assert_eq!(org.account_target, "gitbrief-dev");
}

#[test]
fn manifest_server_verifies_csrf_state_exchanges_code_and_supports_cancel() {
    let guard = TempDirGuard::new("manifest-server");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let cache = TokenCache::new();
    let browser = Arc::new(MockBrowserLauncher::default());

    // 1. Reject forged CSRF state callback
    let api_csrf = Arc::new(MockGitHubAppApi::new(MockGitHubAppApiState::default()));
    let ready_slot: Arc<Mutex<Option<ManifestSetupReadyPayload>>> = Arc::new(Mutex::new(None));
    let ready_tx = Arc::clone(&ready_slot);
    let api_thread = Arc::clone(&api_csrf);
    let browser_thread = Arc::clone(&browser);

    let data_dir = paths.data_dir.clone();
    let home_dir = paths.home_dir.clone();
    let handle = std::thread::spawn(move || {
        let p = TestAgentAuthPaths { data_dir, home_dir };
        let s =
            SystemSecretStore::with_os_backend(&p, Box::new(FailingOsSecretBackend { kind: None }));
        let c = TokenCache::new();
        let ctx = AgentAuthContext {
            paths: &p,
            secret_store: &s,
            cache: &c,
            api: api_thread.as_ref(),
        };
        run_manifest_setup_with_deps(
            &ctx,
            browser_thread.as_ref(),
            &StartManifestSetupRequest {
                app_name: Some("Test Bot".to_string()),
                organization_login: None,
            },
            None,
            Duration::from_secs(10),
            |payload| {
                *ready_tx.lock().unwrap() = Some(payload.clone());
            },
        )
    });

    let start_url = loop {
        if let Some(payload) = ready_slot.lock().unwrap().clone() {
            break payload.start_url;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let port_base = start_url.strip_suffix("/start").unwrap();
    let bad_resp = reqwest::blocking::get(format!("{port_base}/callback?code=evil&state=wrong"))
        .expect("call bad callback");
    assert_eq!(bad_resp.status().as_u16(), 400);
    let csrf_res = handle.join().unwrap();
    assert!(csrf_res.is_err());
    assert!(api_csrf
        .state
        .lock()
        .unwrap()
        .manifest_codes_seen
        .is_empty());

    // 2. Complete valid state -> code exchange -> secret stored
    let api_ok = Arc::new(MockGitHubAppApi::new(MockGitHubAppApiState {
        manifest_conversion: Some(Ok(GitHubAppManifestConversion {
            owner_login: None,
            id: "654321".to_string(),
            slug: "gitbrief-bot-test".to_string(),
            html_url: "https://github.com/apps/gitbrief-bot-test".to_string(),
            pem: keypair.pkcs8_pem.clone(),
        })),
        viewer_login: Some("m-horikawa".to_string()),
        ..Default::default()
    }));
    let ready_slot2: Arc<Mutex<Option<ManifestSetupReadyPayload>>> = Arc::new(Mutex::new(None));
    let ready_tx2 = Arc::clone(&ready_slot2);
    let api_thread2 = Arc::clone(&api_ok);
    let browser_thread2 = Arc::clone(&browser);

    let data_dir2 = paths.data_dir.clone();
    let home_dir2 = paths.home_dir.clone();
    let handle2 = std::thread::spawn(move || {
        let p = TestAgentAuthPaths {
            data_dir: data_dir2,
            home_dir: home_dir2,
        };
        let s =
            SystemSecretStore::with_os_backend(&p, Box::new(FailingOsSecretBackend { kind: None }));
        let c = TokenCache::new();
        let ctx = AgentAuthContext {
            paths: &p,
            secret_store: &s,
            cache: &c,
            api: api_thread2.as_ref(),
        };
        run_manifest_setup_with_deps(
            &ctx,
            browser_thread2.as_ref(),
            &StartManifestSetupRequest {
                app_name: Some("GitBrief Bot Test".to_string()),
                organization_login: None,
            },
            None,
            Duration::from_secs(10),
            |payload| {
                *ready_tx2.lock().unwrap() = Some(payload.clone());
            },
        )
    });

    let start_url2 = loop {
        if let Some(payload) = ready_slot2.lock().unwrap().clone() {
            break payload.start_url;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let start_resp = reqwest::blocking::get(&start_url2).unwrap();
    assert_eq!(start_resp.status().as_u16(), 200);
    let start_html = start_resp.text().unwrap();
    let state_marker = "https://github.com/settings/apps/new?state=";
    let state_start = start_html.find(state_marker).unwrap() + state_marker.len();
    let state_end = start_html[state_start..].find('"').unwrap() + state_start;
    let state_val = &start_html[state_start..state_end];

    let port_base2 = start_url2.strip_suffix("/start").unwrap();
    let ok_resp = reqwest::blocking::get(format!(
        "{port_base2}/callback?code=manifest_code_777&state={state_val}"
    ))
    .unwrap();
    assert_eq!(ok_resp.status().as_u16(), 200);
    let conv = handle2
        .join()
        .unwrap()
        .expect("manifest conversion succeeds");
    assert_eq!(conv.id, "654321");
    assert_eq!(
        api_ok.state.lock().unwrap().manifest_codes_seen,
        vec!["manifest_code_777".to_string()]
    );

    let status = get_agent_bot_status_with_deps(
        &paths,
        &store,
        api_ok.as_ref(),
        "/usr/local/bin/gitbrief",
        false,
    )
    .unwrap();
    assert!(status.configured);
    assert_eq!(status.app_id.as_deref(), Some("654321"));
    assert_eq!(
        status.bot_actor_login.as_deref(),
        Some("gitbrief-bot-test[bot]")
    );
    assert_eq!(status.viewer_login.as_deref(), Some("m-horikawa"));
    assert!(cache.get_valid_token_at(&paths, "any", 0).is_none());

    // 3. Cancellation terminates listener quickly
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_clone = Arc::clone(&cancel_flag);
    let ready_slot3: Arc<Mutex<Option<ManifestSetupReadyPayload>>> = Arc::new(Mutex::new(None));
    let ready_tx3 = Arc::clone(&ready_slot3);
    let api_thread3 = Arc::clone(&api_csrf);
    let browser_thread3 = Arc::clone(&browser);

    let data_dir3 = paths.data_dir.clone();
    let home_dir3 = paths.home_dir.clone();
    let handle3 = std::thread::spawn(move || {
        let p = TestAgentAuthPaths {
            data_dir: data_dir3,
            home_dir: home_dir3,
        };
        let s =
            SystemSecretStore::with_os_backend(&p, Box::new(FailingOsSecretBackend { kind: None }));
        let c = TokenCache::new();
        let ctx = AgentAuthContext {
            paths: &p,
            secret_store: &s,
            cache: &c,
            api: api_thread3.as_ref(),
        };
        run_manifest_setup_with_deps(
            &ctx,
            browser_thread3.as_ref(),
            &StartManifestSetupRequest {
                app_name: None,
                organization_login: None,
            },
            Some(cancel_clone),
            Duration::from_secs(10),
            |payload| {
                *ready_tx3.lock().unwrap() = Some(payload.clone());
            },
        )
    });

    while ready_slot3.lock().unwrap().is_none() {
        std::thread::sleep(Duration::from_millis(15));
    }
    cancel_flag.store(true, Ordering::Release);
    let cancel_res = handle3.join().unwrap();
    assert!(cancel_res.is_err());
}

#[test]
fn cli_hooks_install_idempotently_preserve_existing_json_and_uninstall_cleanly() {
    let guard = TempDirGuard::new("cli-hooks");
    let paths = guard.paths();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let api = MockGitHubAppApi::new(MockGitHubAppApiState::default());

    let agy_path = paths.cli_config_path(AgentCliClient::Agy).unwrap();
    let claude_path = paths.cli_config_path(AgentCliClient::Claude).unwrap();
    let codex_path = paths.cli_config_path(AgentCliClient::Codex).unwrap();

    fs::create_dir_all(agy_path.parent().unwrap()).unwrap();
    fs::create_dir_all(claude_path.parent().unwrap()).unwrap();
    fs::create_dir_all(codex_path.parent().unwrap()).unwrap();

    fs::write(
        &agy_path,
        r#"{"existing-lint":{"PostToolUse":[{"matcher":"run_command","hooks":[{"type":"command","command":"./lint.sh"}]}]}}"#,
    )
    .unwrap();
    fs::write(
        &claude_path,
        r#"{"model":"sonnet","hooks":{"PreToolUse":[{"matcher":"Read","hooks":[{"type":"command","command":"./audit-read.sh"}]}]}}"#,
    )
    .unwrap();
    fs::write(
        &codex_path,
        r#"{"hooks":{"SessionStart":[{"matcher":"*","hooks":[{"type":"command","command":"./welcome.sh"}]}]}}"#,
    )
    .unwrap();

    let exe = "/Applications/GitBrief.app/Contents/MacOS/GitBrief";
    let install_req = InstallCliHooksRequest {
        clients: vec![
            AgentCliClient::Agy,
            AgentCliClient::Claude,
            AgentCliClient::Codex,
        ],
        policy: HookExecutionPolicy::AutoRewrite,
    };

    // Run twice to ensure idempotency
    install_agent_cli_hooks_with_deps(&paths, &store, &api, exe, &install_req).unwrap();
    let status =
        install_agent_cli_hooks_with_deps(&paths, &store, &api, exe, &install_req).unwrap();

    assert_eq!(status.cli_hooks.len(), 3);
    assert!(status.cli_hooks.iter().all(|h| h.hook_installed));

    let agy_json: Value = serde_json::from_str(&fs::read_to_string(&agy_path).unwrap()).unwrap();
    assert!(agy_json.get("existing-lint").is_some());
    assert_eq!(
        agy_json["gitbrief-agent-auth"]["PreToolUse"][0]["matcher"],
        "run_command"
    );

    let claude_json: Value =
        serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
    assert_eq!(claude_json["model"], "sonnet");
    let claude_pre = claude_json["hooks"]["PreToolUse"].as_array().unwrap();
    assert_eq!(claude_pre.len(), 2);
    assert_eq!(claude_pre[0]["matcher"], "Read");
    assert_eq!(claude_pre[1]["matcher"], "Bash");

    let codex_json: Value =
        serde_json::from_str(&fs::read_to_string(&codex_path).unwrap()).unwrap();
    assert!(codex_json["hooks"]["SessionStart"].is_array());
    let codex_pre = codex_json["hooks"]["PreToolUse"].as_array().unwrap();
    assert_eq!(codex_pre.len(), 1);
    assert_eq!(codex_pre[0]["matcher"], "^Bash$");

    // Uninstall all 3 and confirm existing user settings remain intact
    let after_uninstall = uninstall_agent_cli_hooks_with_deps(
        &paths,
        &store,
        &api,
        exe,
        &UninstallCliHooksRequest {
            clients: vec![
                AgentCliClient::Agy,
                AgentCliClient::Claude,
                AgentCliClient::Codex,
            ],
        },
    )
    .unwrap();
    assert!(after_uninstall.cli_hooks.iter().all(|h| !h.hook_installed));

    let agy_after: Value = serde_json::from_str(&fs::read_to_string(&agy_path).unwrap()).unwrap();
    assert!(agy_after.get("existing-lint").is_some());
    assert!(agy_after.get("gitbrief-agent-auth").is_none());

    let claude_after: Value =
        serde_json::from_str(&fs::read_to_string(&claude_path).unwrap()).unwrap();
    assert_eq!(claude_after["model"], "sonnet");
    let claude_pre_after = claude_after["hooks"]["PreToolUse"].as_array().unwrap();
    assert_eq!(claude_pre_after.len(), 1);
    assert_eq!(claude_pre_after[0]["matcher"], "Read");

    let codex_after: Value =
        serde_json::from_str(&fs::read_to_string(&codex_path).unwrap()).unwrap();
    assert!(codex_after["hooks"]["SessionStart"].is_array());
    assert!(codex_after["hooks"]["PreToolUse"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn command_classifier_captures_only_real_push_and_pr_create_without_false_positives() {
    // Must intercept
    assert_eq!(
        classify_shell_command("git push origin main"),
        CommandInterception::Intercept(InterceptKind::GitPush)
    );
    assert_eq!(
        classify_shell_command("git -C /tmp/repo push -u origin HEAD"),
        CommandInterception::Intercept(InterceptKind::GitPush)
    );
    assert_eq!(
        classify_shell_command("cargo test && git push origin feat/bot"),
        CommandInterception::Intercept(InterceptKind::GitPush)
    );
    assert_eq!(
        classify_shell_command("gh pr create --title \"v0.3\" --body \"ok\""),
        CommandInterception::Intercept(InterceptKind::GhPrCreate)
    );
    assert_eq!(
        classify_shell_command("gh -R gitbrief-dev/gitbrief pr create --fill"),
        CommandInterception::Intercept(InterceptKind::GhPrCreate)
    );
    assert_eq!(
        classify_shell_command("gh api repos/gitbrief-dev/gitbrief/pulls -X POST -f title=hi"),
        CommandInterception::Intercept(InterceptKind::GhApiCreatePull)
    );
    assert_eq!(
        classify_shell_command("gh api /repos/{owner}/{repo}/pulls --input -"),
        CommandInterception::Intercept(InterceptKind::GhApiCreatePull)
    );
    assert_eq!(
        classify_shell_command("bash -c 'git push origin main'"),
        CommandInterception::Intercept(InterceptKind::GitPush)
    );

    // Must NOT intercept (already wrapped, read-only, reviews, merges, quoted args, heredocs)
    let ignored_cases = [
        "/usr/local/bin/gitbrief agent-auth run --cmd-b64 Z2l0IHB1c2g",
        "gitbrief agent-auth run -- git push origin main",
        "git status",
        "git fetch --prune",
        "git pull --ff-only",
        "git push --help",
        "git commit -m \"mentions git push and gh pr create\"",
        "gh pr list --state open",
        "gh pr view 10",
        "gh pr review 10 --approve",
        "gh pr merge 10 --squash",
        "gh pr close 10",
        "gh api repos/gitbrief-dev/gitbrief/pulls",
        "gh api -X GET repos/gitbrief-dev/gitbrief/pulls",
        "gh api repos/gitbrief-dev/gitbrief/pulls/10/reviews -X POST",
        "gh api repos/gitbrief-dev/gitbrief/pulls/10/comments -X POST",
        "echo \"git push origin main\"",
        "echo 'gh pr create --title test'",
        "bash -c 'echo git push'",
        "cat <<'EOF'\ngit push origin main\ngh pr create\nEOF",
    ];
    for cmd in ignored_cases {
        assert_eq!(
            classify_shell_command(cmd),
            CommandInterception::Ignore,
            "command should not be intercepted: {cmd}"
        );
    }
}

#[test]
fn hook_evaluates_exact_json_schemas_for_agy_claude_and_codex() {
    let mut cfg = AgentBotConfig {
        app_id: Some("12345".to_string()),
        policy: HookExecutionPolicy::AutoRewrite,
        ..Default::default()
    };

    let exe = "/usr/local/bin/gitbrief";
    let agy_in =
        r#"{"toolCall":{"name":"run_command","args":{"CommandLine":"git push origin HEAD"}}}"#;
    let agy_out = evaluate_hook_stdin(agy_in, Some(AgentCliClient::Agy), exe, &cfg, true);
    assert_eq!(agy_out["decision"], "allow");
    let agy_cmd = agy_out["overwrite"]["CommandLine"].as_str().unwrap();
    assert!(agy_cmd.starts_with("/usr/local/bin/gitbrief agent-auth run --cmd-b64 "));
    let encoded_part = agy_cmd.split("--cmd-b64 ").nth(1).unwrap();
    assert_eq!(
        String::from_utf8(URL_SAFE_NO_PAD.decode(encoded_part).unwrap()).unwrap(),
        "git push origin HEAD"
    );

    let claude_in = r#"{"tool_input":{"command":"gh pr create --title hello --body world"}}"#;
    let claude_out = evaluate_hook_stdin(claude_in, Some(AgentCliClient::Claude), exe, &cfg, true);
    assert_eq!(
        claude_out["hookSpecificOutput"]["hookEventName"],
        "PreToolUse"
    );
    assert_eq!(
        claude_out["hookSpecificOutput"]["permissionDecision"],
        "allow"
    );
    assert!(claude_out["hookSpecificOutput"]["updatedInput"]["command"]
        .as_str()
        .unwrap()
        .contains("agent-auth run --cmd-b64"));

    let codex_in = r#"{"tool_input":{"command":"gh api repos/o/r/pulls -X POST -f title=hi"}}"#;
    let codex_out = evaluate_hook_stdin(codex_in, Some(AgentCliClient::Codex), exe, &cfg, true);
    assert_eq!(
        codex_out["hookSpecificOutput"]["permissionDecision"],
        "allow"
    );

    // Non-matching commands: Agy requires explicit {"decision":"allow"}, while Claude/Codex return {}
    let agy_read_in = r#"{"toolCall":{"name":"run_command","args":{"CommandLine":"git status"}}}"#;
    let agy_read_out = evaluate_hook_stdin(agy_read_in, Some(AgentCliClient::Agy), exe, &cfg, true);
    assert_eq!(agy_read_out, serde_json::json!({"decision": "allow"}));

    let read_in = r#"{"tool_input":{"command":"gh pr review 10 --approve"}}"#;
    let claude_read_out =
        evaluate_hook_stdin(read_in, Some(AgentCliClient::Claude), exe, &cfg, true);
    assert_eq!(claude_read_out, serde_json::json!({}));
    let codex_read_out = evaluate_hook_stdin(read_in, Some(AgentCliClient::Codex), exe, &cfg, true);
    assert_eq!(codex_read_out, serde_json::json!({}));

    // Passthrough on unconfigured app/missing key or malformed/incomplete stdin
    let unconfigured = AgentBotConfig {
        app_id: None,
        policy: HookExecutionPolicy::AutoRewrite,
        ..Default::default()
    };
    assert_eq!(
        evaluate_hook_stdin(agy_in, Some(AgentCliClient::Agy), exe, &unconfigured, false),
        serde_json::json!({"decision": "allow"})
    );
    assert_eq!(
        evaluate_hook_stdin(agy_in, Some(AgentCliClient::Agy), exe, &cfg, false),
        serde_json::json!({"decision": "allow"})
    );
    assert_eq!(
        evaluate_hook_stdin("not-json", Some(AgentCliClient::Agy), exe, &cfg, true),
        serde_json::json!({"decision": "allow"})
    );
    assert_eq!(
        evaluate_hook_stdin(
            r#"{"toolCall":{"name":"run_command","args":{}}}"#,
            None,
            exe,
            &cfg,
            true
        ),
        serde_json::json!({"decision": "allow"})
    );
    assert_eq!(
        evaluate_hook_stdin(
            claude_in,
            Some(AgentCliClient::Claude),
            exe,
            &unconfigured,
            false
        ),
        serde_json::json!({})
    );
    assert_eq!(
        evaluate_hook_stdin("not-json", Some(AgentCliClient::Codex), exe, &cfg, true),
        serde_json::json!({})
    );

    // BlockAiPush policy denies
    cfg.policy = HookExecutionPolicy::BlockAiPush;
    let agy_deny = evaluate_hook_stdin(agy_in, Some(AgentCliClient::Agy), exe, &cfg, true);
    assert_eq!(agy_deny["decision"], "deny");
    assert!(!agy_deny["reason"].as_str().unwrap().is_empty());

    let claude_deny = evaluate_hook_stdin(claude_in, Some(AgentCliClient::Claude), exe, &cfg, true);
    assert_eq!(
        claude_deny["hookSpecificOutput"]["permissionDecision"],
        "deny"
    );
    assert!(
        !claude_deny["hookSpecificOutput"]["permissionDecisionReason"]
            .as_str()
            .unwrap()
            .is_empty()
    );
}

#[test]
fn headless_cli_hook_returns_allow_decision_for_agy_passthrough_and_empty_object_for_others() {
    let guard = TempDirGuard::new("headless-hook-agy");
    let paths = guard.paths();
    let repo_dir = guard.path.join("repo");
    init_test_github_repo(&repo_dir, "https://github.com/gitbrief-dev/gitbrief.git");

    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let cache = TokenCache::new();
    let api = MockGitHubAppApi::new(MockGitHubAppApiState::default());
    let exe = "/usr/local/bin/gitbrief";

    let run_hook = |client_flag: &str, stdin_res: Result<String, AppError>| -> (i32, Value) {
        let mut stdout = Cursor::new(Vec::new());
        let mut stderr = Cursor::new(Vec::new());
        let code = run_headless_cli_with_deps(
            &[
                "hook".to_string(),
                "--client".to_string(),
                client_flag.to_string(),
            ],
            &|| stdin_res.clone(),
            &paths,
            &store,
            &cache,
            &api,
            exe,
            &mut stdout,
            &mut stderr,
        );
        let out_str = String::from_utf8(stdout.into_inner()).unwrap();
        let parsed: Value = serde_json::from_str(out_str.trim()).expect("hook output valid JSON");
        (code, parsed)
    };

    let agy_push_payload = serde_json::json!({
        "toolCall": {
            "id": "toolu_01",
            "name": "run_command",
            "args": { "CommandLine": "git push origin HEAD" }
        },
        "cwd": repo_dir.to_string_lossy()
    })
    .to_string();
    let agy_noop_payload = serde_json::json!({
        "toolCall": {
            "id": "toolu_02",
            "name": "run_command",
            "args": { "CommandLine": "git status" }
        },
        "cwd": repo_dir.to_string_lossy()
    })
    .to_string();
    let agy_missing_cmd_payload = serde_json::json!({
        "toolCall": { "id": "toolu_03", "name": "run_command", "args": {} },
        "cwd": repo_dir.to_string_lossy()
    })
    .to_string();
    let claude_noop_payload = r#"{"tool_input":{"command":"git status"}}"#.to_string();
    let claude_push_payload = r#"{"tool_input":{"command":"git push origin HEAD"}}"#.to_string();

    // 1. Agy passthrough paths all return {"decision":"allow"} (never {})
    let (code, out) = run_hook("agy", Err(AppError::IoError("stdin broken".to_string())));
    assert_eq!(code, 0);
    assert_eq!(out, serde_json::json!({"decision": "allow"}));

    let (code, out) = run_hook("agy", Ok("invalid-json".to_string()));
    assert_eq!(code, 0);
    assert_eq!(out, serde_json::json!({"decision": "allow"}));

    let (code, out) = run_hook("agy", Ok(agy_missing_cmd_payload));
    assert_eq!(code, 0);
    assert_eq!(out, serde_json::json!({"decision": "allow"}));

    let (code, out) = run_hook("agy", Ok(agy_noop_payload));
    assert_eq!(code, 0);
    assert_eq!(out, serde_json::json!({"decision": "allow"}));

    // AutoRewrite when Bot is not configured yet -> passthrough allow
    let (code, out) = run_hook("agy", Ok(agy_push_payload.clone()));
    assert_eq!(code, 0);
    assert_eq!(out, serde_json::json!({"decision": "allow"}));

    // 2. Claude & Codex passthrough paths stay {}
    for client_flag in ["claude", "codex"] {
        let (code, out) = run_hook(
            client_flag,
            Err(AppError::IoError("stdin broken".to_string())),
        );
        assert_eq!(code, 0);
        assert_eq!(out, serde_json::json!({}));

        let (code, out) = run_hook(client_flag, Ok("{}".to_string()));
        assert_eq!(code, 0);
        assert_eq!(out, serde_json::json!({}));

        let (code, out) = run_hook(client_flag, Ok(claude_noop_payload.clone()));
        assert_eq!(code, 0);
        assert_eq!(out, serde_json::json!({}));

        let (code, out) = run_hook(client_flag, Ok(claude_push_payload.clone()));
        assert_eq!(code, 0);
        assert_eq!(out, serde_json::json!({}));
    }

    // 3. Agy rewrite when Bot + key are configured for the repo owner
    let keypair = generate_test_rsa_key();
    let org_paths = super::accounts::AccountPaths::new(&paths, Some("gitbrief-dev")).unwrap();
    let storage = store
        .store_private_key("55555", &keypair.pkcs8_pem)
        .unwrap();
    AgentBotConfig {
        registered_owner: Some("gitbrief-dev".to_string()),
        app_id: Some("55555".to_string()),
        app_slug: Some("gitbrief-agent".to_string()),
        bot_actor_login: Some("gitbrief-agent[bot]".to_string()),
        key_storage: Some(storage),
        policy: HookExecutionPolicy::AutoRewrite,
        ..Default::default()
    }
    .save(&org_paths)
    .unwrap();

    let (code, out) = run_hook("agy", Ok(agy_push_payload.clone()));
    assert_eq!(code, 0);
    assert_eq!(out["decision"], "allow");
    let rewritten = out["overwrite"]["CommandLine"].as_str().unwrap();
    assert!(rewritten.starts_with("/usr/local/bin/gitbrief agent-auth run --cwd "));
    assert!(rewritten.contains("--cmd-b64 "));

    // 4. Agy deny when global policy is BlockAiPush
    AgentBotConfig {
        policy: HookExecutionPolicy::BlockAiPush,
        ..Default::default()
    }
    .save(&paths)
    .unwrap();
    let (code, out) = run_hook("agy", Ok(agy_push_payload));
    assert_eq!(code, 0);
    assert_eq!(out["decision"], "deny");
    assert!(!out["reason"].as_str().unwrap().is_empty());
}

#[test]
fn remote_slug_parser_and_bot_child_env_and_askpass_behave_securely() {
    assert_eq!(
        parse_github_owner_repo("https://github.com/gitbrief-dev/gitbrief.git").unwrap(),
        ("gitbrief-dev".to_string(), "gitbrief".to_string())
    );
    assert_eq!(
        parse_github_owner_repo("git@github.com:gitbrief-dev/gitbrief.git").unwrap(),
        ("gitbrief-dev".to_string(), "gitbrief".to_string())
    );
    assert_eq!(
        parse_github_owner_repo("ssh://git@github.com/gitbrief-dev/gitbrief").unwrap(),
        ("gitbrief-dev".to_string(), "gitbrief".to_string())
    );
    assert!(parse_github_owner_repo("https://gitlab.com/org/repo.git").is_err());

    let env = build_bot_child_env("/opt/gitbrief", "tok-secret-xyz", Some("1"));
    let map: std::collections::HashMap<String, String> = env.into_iter().collect();
    assert_eq!(
        map.get("GH_TOKEN").map(String::as_str),
        Some("tok-secret-xyz")
    );
    assert_eq!(
        map.get("GITHUB_TOKEN").map(String::as_str),
        Some("tok-secret-xyz")
    );
    assert_eq!(map.get("GH_HOST").map(String::as_str), Some("github.com"));
    assert_eq!(
        map.get("GIT_TERMINAL_PROMPT").map(String::as_str),
        Some("0")
    );
    assert_eq!(
        map.get("GIT_ASKPASS").map(String::as_str),
        Some("/opt/gitbrief")
    );
    assert_eq!(
        map.get("GITBRIEF_ASKPASS_TOKEN").map(String::as_str),
        Some("tok-secret-xyz")
    );
    assert_eq!(map.get("GIT_CONFIG_COUNT").map(String::as_str), Some("5"));
    assert_eq!(
        map.get("GIT_CONFIG_KEY_1").map(String::as_str),
        Some("url.https://github.com/.insteadOf")
    );
    assert_eq!(
        map.get("GIT_CONFIG_VALUE_1").map(String::as_str),
        Some("git@github.com:")
    );
    assert_eq!(
        map.get("GIT_CONFIG_KEY_3").map(String::as_str),
        Some("credential.helper")
    );
    assert_eq!(map.get("GIT_CONFIG_VALUE_3").map(String::as_str), Some(""));

    let mut out = Vec::new();
    let mut err = Vec::new();
    assert_eq!(
        execute_askpass(
            "Username for 'https://github.com': ",
            Some("tok-secret-xyz"),
            &mut out,
            &mut err
        ),
        0
    );
    assert_eq!(String::from_utf8(out).unwrap(), "x-access-token\n");

    let mut out2 = Vec::new();
    let mut err2 = Vec::new();
    assert_eq!(
        execute_askpass(
            "Password for 'https://x-access-token@github.com': ",
            Some("tok-secret-xyz"),
            &mut out2,
            &mut err2
        ),
        0
    );
    assert_eq!(String::from_utf8(out2).unwrap(), "tok-secret-xyz\n");

    let mut out3 = Vec::new();
    let mut err3 = Vec::new();
    assert_eq!(
        execute_askpass(
            "Password for 'https://github.com': ",
            None,
            &mut out3,
            &mut err3
        ),
        1
    );
}

#[test]
fn headless_cli_status_test_and_run_inject_env_and_never_leak_token() {
    let guard = TempDirGuard::new("headless-cli");
    let paths = guard.paths();
    let repo_dir = guard.path.join("repo");
    init_test_github_repo(&repo_dir, "git@github.com:gitbrief-dev/gitbrief.git");

    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let cache = TokenCache::new();
    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        app_info: Some(Ok(GitHubAppInfo {
            organization_owned: false,
            owner_login: None,
            id: "10101".to_string(),
            slug: "gitbrief-agent".to_string(),
            html_url: "https://github.com/apps/gitbrief-agent".to_string(),
        })),
        repo_installation: Some(Ok(AgentBotInstallation {
            installation_id: "8888".to_string(),
            account_login: "gitbrief-dev".to_string(),
            account_type: "Organization".to_string(),
            scope: BotInstallationScope::AllRepositories,
            html_url: None,
        })),
        access_token_queue: VecDeque::from([Ok(GitHubInstallationAccessToken {
            token: "secret-ephemeral-token-never-print".to_string(),
            expires_at: "2099-01-01T01:00:00Z".to_string(),
            permissions: vec![
                "contents: write".to_string(),
                "pull_requests: write".to_string(),
            ],
        })]),
        viewer_login: Some("m-horikawa".to_string()),
        ..Default::default()
    });

    register_github_app_manual_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &RegisterManualAppRequest {
            app_id: "10101".to_string(),
            app_slug: None,
            private_key_pem: keypair.pkcs1_pem.clone(),
        },
        super::RegistrationPurpose::Setup,
    )
    .unwrap();

    // 1. status --json
    let mut stdout = Cursor::new(Vec::new());
    let mut stderr = Cursor::new(Vec::new());
    let code = run_headless_cli_with_deps(
        &["status".to_string(), "--json".to_string()],
        &|| Ok(String::new()),
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &mut stdout,
        &mut stderr,
    );
    assert_eq!(code, 0);
    let status_out = String::from_utf8(stdout.into_inner()).unwrap();
    assert!(!status_out.contains(&keypair.pkcs1_pem));
    let parsed_status: Value = serde_json::from_str(&status_out).unwrap();
    assert_eq!(parsed_status["configured"], true);
    assert_eq!(parsed_status["bot_actor_login"], "gitbrief-agent[bot]");

    // 2. test --repo <path> must NOT expose raw token
    let mut stdout2 = Cursor::new(Vec::new());
    let mut stderr2 = Cursor::new(Vec::new());
    let code2 = run_headless_cli_with_deps(
        &[
            "test".to_string(),
            "--repo".to_string(),
            repo_dir.to_string_lossy().into_owned(),
        ],
        &|| Ok(String::new()),
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &mut stdout2,
        &mut stderr2,
    );
    assert_eq!(code2, 0);
    let test_out = String::from_utf8(stdout2.into_inner()).unwrap();
    assert!(!test_out.contains("secret-ephemeral-token-never-print"));
    let parsed_test: Value = serde_json::from_str(&test_out).unwrap();
    assert_eq!(parsed_test["ok"], true);
    assert_eq!(parsed_test["repo_slug"], "gitbrief-dev/gitbrief");

    // 3. run --cwd <repo> --cmd-b64 <b64> injects env vars and redacts token if echoed
    let script =
        "printf \"host=%s askpass=%s tok=%s\\n\" \"$GH_HOST\" \"$GIT_ASKPASS\" \"$GH_TOKEN\"";
    let b64 = URL_SAFE_NO_PAD.encode(script.as_bytes());
    let mut stdout3 = Cursor::new(Vec::new());
    let mut stderr3 = Cursor::new(Vec::new());
    let code3 = run_headless_cli_with_deps(
        &[
            "run".to_string(),
            "--cwd".to_string(),
            repo_dir.to_string_lossy().into_owned(),
            "--cmd-b64".to_string(),
            b64,
        ],
        &|| Ok(String::new()),
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &mut stdout3,
        &mut stderr3,
    );
    assert_eq!(code3, 0);
    let run_out = String::from_utf8(stdout3.into_inner()).unwrap();
    assert!(run_out.contains("host=github.com askpass=/usr/local/bin/gitbrief tok=[REDACTED]"));
    assert!(!run_out.contains("secret-ephemeral-token-never-print"));
}

#[test]
fn manual_registration_disconnect_policy_and_validation_guards_work() {
    let guard = TempDirGuard::new("manual-disconnect");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let cache = TokenCache::new();
    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        app_info: Some(Ok(GitHubAppInfo {
            organization_owned: false,
            owner_login: None,
            id: "20202".to_string(),
            slug: "manual-bot".to_string(),
            html_url: "https://github.com/apps/manual-bot".to_string(),
        })),
        installations: Some(Ok(vec![AgentBotInstallation {
            installation_id: "700".to_string(),
            account_login: "m-horikawa".to_string(),
            account_type: "User".to_string(),
            scope: BotInstallationScope::AllRepositories,
            html_url: None,
        }])),
        viewer_login: Some("m-horikawa".to_string()),
        ..Default::default()
    });

    let status = register_github_app_manual_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &RegisterManualAppRequest {
            app_id: "20202".to_string(),
            app_slug: None,
            private_key_pem: keypair.pkcs8_pem.clone(),
        },
        super::RegistrationPurpose::Setup,
    )
    .unwrap();
    assert!(status.configured);
    assert_eq!(status.bot_actor_login.as_deref(), Some("manual-bot[bot]"));
    assert_eq!(status.installations.len(), 1);

    let updated = set_agent_hook_policy_with_deps(
        &paths,
        &store,
        &api,
        "/usr/local/bin/gitbrief",
        &SetAgentHookPolicyRequest {
            policy: HookExecutionPolicy::BlockAiPush,
        },
    )
    .unwrap();
    assert_eq!(updated.policy, HookExecutionPolicy::BlockAiPush);

    let disconnected = super::disconnect_agent_bot_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
    )
    .unwrap();
    assert!(!disconnected.configured);
    assert!(disconnected.app_id.is_none());
    assert!(store
        .load_private_key("20202", Some(KeyStorageBackend::ProtectedLocalFile))
        .unwrap()
        .is_none());

    // Push validation error on non-github remote
    let repo_dir = guard.path.join("gitlab-repo");
    init_test_github_repo(&repo_dir, "https://gitlab.com/user/proj.git");
    let push_err = push_branch_as_bot_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &repo_dir.to_string_lossy(),
        None,
    )
    .expect_err("non-github remote must fail");
    assert!(push_err.to_string().contains("GitHub.com 以外"));

    let test_err =
        test_agent_bot_token_with_deps(&paths, &store, &cache, &api, &repo_dir.to_string_lossy())
            .expect_err("non-github remote must fail token test");
    assert!(test_err.to_string().contains("GitHub.com 以外"));
}

#[test]
fn headless_cli_run_retries_once_on_401_and_pr_validation_rejects_invalid_inputs() {
    let guard = TempDirGuard::new("cli-401-retry");
    let paths = guard.paths();
    let repo_dir = guard.path.join("repo");
    init_test_github_repo(&repo_dir, "https://github.com/gitbrief-dev/gitbrief.git");

    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let storage = store
        .store_private_key("40404", &keypair.pkcs8_pem)
        .unwrap();
    let cfg = AgentBotConfig {
        app_id: Some("40404".to_string()),
        app_slug: Some("gitbrief-agent".to_string()),
        bot_actor_login: Some("gitbrief-agent[bot]".to_string()),
        key_storage: Some(storage),
        ..Default::default()
    };
    cfg.save(&paths).unwrap();

    let cache = TokenCache::new();
    let now = super::jwt::current_unix_secs().unwrap();
    let cache_key = super::github_api::repo_token_cache_key("40404", "gitbrief-dev", "gitbrief");
    cache
        .store_token(
            &paths,
            &cache_key,
            super::store::CachedInstallationToken {
                app_id: "40404".to_string(),
                installation_id: "9999".to_string(),
                repo_slug: "gitbrief-dev/gitbrief".to_string(),
                token: "stale-cli-token".to_string(),
                expires_at: "2099-01-01T00:00:00Z".to_string(),
                expires_at_unix: now + 3600,
                permissions: vec![
                    "contents: write".to_string(),
                    "pull_requests: write".to_string(),
                ],
            },
        )
        .unwrap();

    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        repo_installation: Some(Ok(AgentBotInstallation {
            installation_id: "9999".to_string(),
            account_login: "gitbrief-dev".to_string(),
            account_type: "Organization".to_string(),
            scope: BotInstallationScope::AllRepositories,
            html_url: None,
        })),
        access_token_queue: VecDeque::from([Ok(GitHubInstallationAccessToken {
            token: "fresh-cli-token".to_string(),
            expires_at: "2099-01-01T01:00:00Z".to_string(),
            permissions: vec![
                "contents: write".to_string(),
                "pull_requests: write".to_string(),
            ],
        })]),
        ..Default::default()
    });

    // Simulate command returning 401 when GH_TOKEN=stale-cli-token and succeeding on retry
    let script = "if [ \"$GH_TOKEN\" = \"stale-cli-token\" ]; then echo 'HTTP 401: Bad credentials' >&2; exit 1; fi; echo 'ok_after_retry'";
    let b64 = URL_SAFE_NO_PAD.encode(script.as_bytes());
    let mut stdout = Cursor::new(Vec::new());
    let mut stderr = Cursor::new(Vec::new());
    let code = run_headless_cli_with_deps(
        &[
            "run".to_string(),
            "--cwd".to_string(),
            repo_dir.to_string_lossy().into_owned(),
            "--cmd-b64".to_string(),
            b64,
        ],
        &|| Ok(String::new()),
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &mut stdout,
        &mut stderr,
    );
    assert_eq!(code, 0);
    let out_str = String::from_utf8(stdout.into_inner()).unwrap();
    assert!(out_str.contains("ok_after_retry"));
    assert!(!out_str.contains("fresh-cli-token"));
    assert_eq!(api.state.lock().unwrap().issued_token_count, 1);

    // PR validation guards
    let empty_title_err = create_pull_request_as_bot_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &CreateBotPullRequestRequest {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            head_branch: Some("feat/x".to_string()),
            base_branch: "main".to_string(),
            title: "   ".to_string(),
            body: String::new(),
            draft: false,
            push_first: false,
        },
    )
    .expect_err("empty title must fail");
    assert!(empty_title_err.to_string().contains("タイトル"));

    let same_branch_err = create_pull_request_as_bot_with_deps(
        &paths,
        &store,
        &cache,
        &api,
        "/usr/local/bin/gitbrief",
        &CreateBotPullRequestRequest {
            repo_path: repo_dir.to_string_lossy().into_owned(),
            head_branch: Some("main".to_string()),
            base_branch: "main".to_string(),
            title: "valid title".to_string(),
            body: String::new(),
            draft: false,
            push_first: false,
        },
    )
    .expect_err("head == base must fail");
    assert!(same_branch_err.to_string().contains("同じ"));
}

#[test]
fn repo_owner_selects_distinct_profiles_and_tokens_and_keeps_the_personal_key() {
    use super::accounts::AccountPaths;
    let guard = TempDirGuard::new("owner-profiles");
    let base = guard.paths();
    let cache = TokenCache::new();
    let store =
        SystemSecretStore::with_os_backend(&base, Box::new(FailingOsSecretBackend { kind: None }));
    let api = MockGitHubAppApi::new(MockGitHubAppApiState::default());
    let personal = AgentBotConfig {
        registered_owner: Some("sample-user".into()),
        app_id: Some("10".into()),
        viewer_login: Some("sample-user".into()),
        ..Default::default()
    };
    personal.save(&base).unwrap();
    let personal_key = generate_test_rsa_key();
    store
        .store_private_key("10", &personal_key.pkcs8_pem)
        .unwrap();
    for (login, id) in [("sample-org", "20"), ("another-org", "30")] {
        let paths = AccountPaths::new(&base, Some(login)).unwrap();
        AgentBotConfig {
            registered_owner: Some(login.into()),
            app_id: Some(id.into()),
            ..Default::default()
        }
        .save(&paths)
        .unwrap();
    }
    for (owner, id) in [
        ("sample-user", "10"),
        ("Sample-Org", "20"),
        ("another-org", "30"),
    ] {
        let key = super::github_api::repo_token_cache_key(id, owner, "example");
        cache
            .store_token(
                &base,
                &key,
                super::store::CachedInstallationToken {
                    app_id: id.into(),
                    installation_id: id.into(),
                    repo_slug: format!("{owner}/example"),
                    token: format!("fixture-{id}"),
                    expires_at: "2099-01-01T00:00:00Z".into(),
                    expires_at_unix: 4070908800,
                    permissions: vec![],
                },
            )
            .unwrap();
        let ctx = AgentAuthContext {
            paths: &base,
            secret_store: &store,
            cache: &cache,
            api: &api,
        };
        let (issued, _) =
            acquire_installation_token_at(&ctx, owner, "example", false, 100).unwrap();
        assert_eq!(issued.app_id, id);
    }
    let org = AccountPaths::new(&base, Some("sample-org")).unwrap();
    super::disconnect_agent_bot_with_deps(&org, &store, &cache, &api, "gitbrief").unwrap();
    assert_eq!(
        AgentBotConfig::load(&base).unwrap().app_id.as_deref(),
        Some("10")
    );
    assert!(store
        .load_private_key("10", Some(KeyStorageBackend::ProtectedLocalFile))
        .unwrap()
        .is_some());
    assert!(cache
        .get_valid_token_at(
            &base,
            &super::github_api::repo_token_cache_key("30", "another-org", "example"),
            100
        )
        .is_some());
    assert!(AccountPaths::new(&base, Some("../other")).is_err());
    let unknown = AccountPaths::for_owner(&base, "not-registered").unwrap();
    assert!(AgentBotConfig::load(&unknown).unwrap().app_id.is_none());
}

#[test]
fn migrates_existing_organization_registration_by_app_owner_and_preserves_key() {
    use super::accounts::{migrate_legacy_account, AccountPaths};
    let guard = TempDirGuard::new("migrate-old-organization");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let storage = store.store_private_key("909", &keypair.pkcs8_pem).unwrap();
    AgentBotConfig {
        app_id: Some("909".into()),
        viewer_login: Some("human".into()),
        key_storage: Some(storage),
        policy: HookExecutionPolicy::BlockAiPush,
        ..Default::default()
    }
    .save(&paths)
    .unwrap();
    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        app_info: Some(Ok(GitHubAppInfo {
            owner_login: Some("First-Org".into()),
            organization_owned: true,
            id: "909".into(),
            slug: "existing".into(),
            html_url: "https://github.com/apps/existing".into(),
        })),
        ..Default::default()
    });
    for _ in 0..2 {
        migrate_legacy_account(&paths, &store, &api).unwrap();
    }
    let org = AccountPaths::for_owner(&paths, "first-org").unwrap();
    assert_eq!(
        AgentBotConfig::load(&org).unwrap().app_id.as_deref(),
        Some("909")
    );
    assert!(store
        .load_private_key("909", Some(storage))
        .unwrap()
        .is_some());
    let global = AgentBotConfig::load(&paths).unwrap();
    assert!(global.app_id.is_none());
    assert_eq!(global.policy, HookExecutionPolicy::BlockAiPush);
}

#[test]
fn shared_bot_registration_on_two_devices_verifies_app_and_installation_before_storing_keys() {
    use super::accounts::AccountPaths;
    use super::RegistrationPurpose::SharedOrganization;
    let home = TempDirGuard::new("shared-home");
    let office = TempDirGuard::new("shared-office");
    let home_base = home.paths();
    let office_base = office.paths();
    let home_paths = AccountPaths::new(&home_base, Some("team")).unwrap();
    let office_paths = AccountPaths::new(&office_base, Some("team")).unwrap();
    let home_store = SystemSecretStore::with_os_backend(
        &home_base,
        Box::new(InMemoryOsSecretBackend {
            kind: Some(KeyStorageBackend::MacOsKeychain),
            ..Default::default()
        }),
    );
    let office_store = SystemSecretStore::with_os_backend(
        &office_base,
        Box::new(InMemoryOsSecretBackend {
            kind: Some(KeyStorageBackend::LinuxSecretService),
            ..Default::default()
        }),
    );
    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        app_info: Some(Ok(GitHubAppInfo {
            organization_owned: true,
            owner_login: Some("team".into()),
            id: "7331".into(),
            slug: "team-review".into(),
            html_url: "https://github.com/apps/team-review".into(),
        })),
        installations: Some(Ok(vec![AgentBotInstallation {
            installation_id: "5500".into(),
            account_login: "team".into(),
            account_type: "Organization".into(),
            scope: BotInstallationScope::SelectedRepositories,
            html_url: None,
        }])),
        ..Default::default()
    });
    let cache = TokenCache::new();
    let home_key = RegisterManualAppRequest {
        app_id: "7331".into(),
        app_slug: None,
        private_key_pem: generate_test_rsa_key().pkcs8_pem,
    };
    let office_key = RegisterManualAppRequest {
        app_id: "7331".into(),
        app_slug: None,
        private_key_pem: generate_test_rsa_key().pkcs8_pem,
    };
    let register = |paths: &dyn AgentAuthPaths,
                    store: &dyn SecretStore,
                    request: &RegisterManualAppRequest| {
        register_github_app_manual_with_deps(
            paths,
            store,
            &cache,
            &api,
            "gitbrief",
            request,
            SharedOrganization,
        )
    };
    let home_status = register(&home_paths, &home_store, &home_key).unwrap();
    let office_status = register(&office_paths, &office_store, &office_key).unwrap();
    assert!(home_status.configured && office_status.configured);
    assert_eq!(home_status.app_id, office_status.app_id);
    assert_eq!(
        office_status.bot_actor_login.as_deref(),
        Some("team-review[bot]")
    );
    assert_eq!(office_status.installations[0].installation_id, "5500");
    assert_eq!(
        home_status.key_storage,
        Some(KeyStorageBackend::MacOsKeychain)
    );
    assert_eq!(
        office_status.key_storage,
        Some(KeyStorageBackend::LinuxSecretService)
    );
    let other = AccountPaths::new(&office_base, Some("other-org")).unwrap();
    assert!(register(&other, &office_store, &office_key).is_err());
    assert!(!other.config_path().exists());
    let invalid_key = RegisterManualAppRequest {
        private_key_pem: "malformed".into(),
        ..office_key.clone()
    };
    assert!(register(&office_paths, &office_store, &invalid_key).is_err());
    let wrong_id = RegisterManualAppRequest {
        app_id: "7000".into(),
        ..office_key.clone()
    };
    assert!(register(&office_paths, &office_store, &wrong_id).is_err());

    api.state.lock().unwrap().installations = Some(Ok(vec![]));
    assert!(register(&office_paths, &office_store, &home_key).is_err());
    assert!(
        office_store
            .load_private_key("7331", office_status.key_storage)
            .unwrap()
            .as_deref()
            == Some(office_key.private_key_pem.as_str())
    );
    assert!(
        home_store
            .load_private_key("7331", home_status.key_storage)
            .unwrap()
            .as_deref()
            == Some(home_key.private_key_pem.as_str())
    );
}

#[test]
fn organization_candidate_query_uses_the_requested_org_and_handles_empty_or_unavailable_lists() {
    use super::accounts::organization_bot_candidates;
    use crate::features::briefing::gh::{GhCliFailure, GhRunner};
    struct Catalog(Result<String, GhCliFailure>);
    impl GhRunner for Catalog {
        fn run(&self, _: &Path, args: &[&str]) -> Result<String, GhCliFailure> {
            assert!(args.contains(&"--paginate"));
            assert!(args.contains(&"orgs/example-org/installations?per_page=100"));
            self.0.clone()
        }
    }
    let raw =
        "{\"app_id\":\"303\",\"app_slug\":\"z-bot\"}\n{\"app_id\":\"101\",\"app_slug\":\"a-bot\"}";
    let apps = organization_bot_candidates("example-org", &Catalog(Ok(raw.into()))).unwrap();
    assert_eq!(apps.len(), 2);
    assert_eq!(apps[0].app_id, "101");
    assert!(
        organization_bot_candidates("example-org", &Catalog(Ok(String::new())))
            .unwrap()
            .is_empty()
    );
    assert!(organization_bot_candidates(
        "example-org",
        &Catalog(Err(GhCliFailure::NotAuthenticated))
    )
    .is_err());
    assert!(organization_bot_candidates("../invalid", &Catalog(Ok(String::new()))).is_err());
}

#[test]
fn requested_token_permissions_follow_granted_installation_permissions_safely() {
    use std::collections::BTreeMap;

    use super::github_api::build_requested_token_permissions;

    // 1. 従来の最小権限 App（contents + pull_requests のみ）では未付与の拡張権限を要求しない（422 回避）
    let legacy: BTreeMap<String, String> = [
        ("contents", "write"),
        ("pull_requests", "write"),
        ("metadata", "read"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let legacy_req = build_requested_token_permissions(&legacy);
    assert_eq!(legacy_req.len(), 2);
    assert_eq!(legacy_req.get("contents"), Some(&"write"));
    assert_eq!(legacy_req.get("pull_requests"), Some(&"write"));
    assert!(!legacy_req.contains_key("workflows"));
    assert!(!legacy_req.contains_key("issues"));

    // 2. 新規作成 App（推奨権限セット）では workflows/issues/actions/checks を正しく要求する
    let full: BTreeMap<String, String> = [
        ("contents", "write"),
        ("pull_requests", "write"),
        ("workflows", "write"),
        ("issues", "write"),
        ("actions", "read"),
        ("checks", "read"),
        ("metadata", "read"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let full_req = build_requested_token_permissions(&full);
    assert_eq!(full_req.get("contents"), Some(&"write"));
    assert_eq!(full_req.get("pull_requests"), Some(&"write"));
    assert_eq!(full_req.get("workflows"), Some(&"write"));
    assert_eq!(full_req.get("issues"), Some(&"write"));
    assert_eq!(full_req.get("actions"), Some(&"read"));
    assert_eq!(full_req.get("checks"), Some(&"read"));
    assert_eq!(full_req.len(), 6);

    // 3. 過剰な権限が App に付いていても actions/checks は read に抑え、administration/secrets 等は一切要求しない
    let over_privileged: BTreeMap<String, String> = [
        ("contents", "write"),
        ("pull_requests", "write"),
        ("workflows", "write"),
        ("actions", "write"),
        ("checks", "write"),
        ("administration", "write"),
        ("secrets", "write"),
        ("deployments", "write"),
        ("issues", "read"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let capped_req = build_requested_token_permissions(&over_privileged);
    assert_eq!(capped_req.get("workflows"), Some(&"write"));
    assert_eq!(capped_req.get("actions"), Some(&"read"));
    assert_eq!(capped_req.get("checks"), Some(&"read"));
    assert!(!capped_req.contains_key("issues"));
    assert!(!capped_req.contains_key("administration"));
    assert!(!capped_req.contains_key("secrets"));
    assert!(!capped_req.contains_key("deployments"));
}

#[test]
fn acquire_installation_token_requests_workflows_only_when_granted_on_installation() {
    use std::collections::BTreeMap;

    let guard = TempDirGuard::new("token-perms-negotiation");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();
    let store =
        SystemSecretStore::with_os_backend(&paths, Box::new(FailingOsSecretBackend { kind: None }));
    let cache = TokenCache::new();
    let storage = store
        .store_private_key("99100", &keypair.pkcs8_pem)
        .unwrap();

    let cfg = AgentBotConfig {
        app_id: Some("99100".to_string()),
        app_slug: Some("gitbrief-agent".to_string()),
        bot_actor_login: Some("gitbrief-agent[bot]".to_string()),
        key_storage: Some(storage),
        ..AgentBotConfig::default()
    };
    cfg.save(&paths).unwrap();

    let api = MockGitHubAppApi::new(MockGitHubAppApiState {
        repo_installation: Some(Ok(AgentBotInstallation {
            installation_id: "777001".to_string(),
            account_login: "gitbrief-dev".to_string(),
            account_type: "Organization".to_string(),
            scope: BotInstallationScope::AllRepositories,
            html_url: None,
        })),
        repo_installation_permissions: [
            ("contents", "write"),
            ("pull_requests", "write"),
            ("workflows", "write"),
            ("issues", "write"),
            ("actions", "read"),
            ("checks", "read"),
            ("metadata", "read"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect(),
        access_token_queue: VecDeque::from([
            Ok(GitHubInstallationAccessToken {
                token: "ghs_with_workflows".to_string(),
                expires_at: "2026-04-20T01:00:00Z".to_string(),
                permissions: vec![
                    "actions: read".to_string(),
                    "checks: read".to_string(),
                    "contents: write".to_string(),
                    "issues: write".to_string(),
                    "metadata: read".to_string(),
                    "pull_requests: write".to_string(),
                    "workflows: write".to_string(),
                ],
            }),
            Ok(GitHubInstallationAccessToken {
                token: "ghs_legacy_only".to_string(),
                expires_at: "2026-04-20T02:00:00Z".to_string(),
                permissions: vec![
                    "contents: write".to_string(),
                    "metadata: read".to_string(),
                    "pull_requests: write".to_string(),
                ],
            }),
        ]),
        ..MockGitHubAppApiState::default()
    });

    let ctx = AgentAuthContext {
        paths: &paths,
        secret_store: &store,
        cache: &cache,
        api: &api,
    };

    let (issued_full, _) =
        acquire_installation_token_at(&ctx, "gitbrief-dev", "gitbrief", true, 1_776_643_200)
            .unwrap();
    assert!(issued_full
        .permissions
        .iter()
        .any(|p| p == "workflows: write"));
    let requested_full = api
        .state
        .lock()
        .unwrap()
        .last_token_permissions_requested
        .clone()
        .unwrap();
    assert_eq!(
        requested_full,
        BTreeMap::from([
            ("actions".to_string(), "read".to_string()),
            ("checks".to_string(), "read".to_string()),
            ("contents".to_string(), "write".to_string()),
            ("issues".to_string(), "write".to_string()),
            ("pull_requests".to_string(), "write".to_string()),
            ("workflows".to_string(), "write".to_string()),
        ])
    );

    // 既存 App（workflows 未付与）へ切り替えた場合は contents + pull_requests のみ要求する
    api.state.lock().unwrap().repo_installation_permissions = BTreeMap::from([
        ("contents".to_string(), "write".to_string()),
        ("pull_requests".to_string(), "write".to_string()),
    ]);
    let (issued_legacy, _) =
        acquire_installation_token_at(&ctx, "gitbrief-dev", "gitbrief", true, 1_776_643_210)
            .unwrap();
    assert!(!issued_legacy
        .permissions
        .iter()
        .any(|p| p == "workflows: write"));
    let requested_legacy = api
        .state
        .lock()
        .unwrap()
        .last_token_permissions_requested
        .clone()
        .unwrap();
    assert_eq!(
        requested_legacy,
        BTreeMap::from([
            ("contents".to_string(), "write".to_string()),
            ("pull_requests".to_string(), "write".to_string()),
        ])
    );
}

#[test]
fn manifest_server_handles_large_non_utf8_cookies_and_idle_preconnect_sockets() {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    let guard = TempDirGuard::new("manifest-browser-quirks");
    let paths = guard.paths();
    let keypair = generate_test_rsa_key();
    let browser = Arc::new(MockBrowserLauncher::default());

    let api = Arc::new(MockGitHubAppApi::new(MockGitHubAppApiState {
        manifest_conversion: Some(Ok(GitHubAppManifestConversion {
            owner_login: None,
            id: "778899".to_string(),
            slug: "gitbrief-agent2".to_string(),
            html_url: "https://github.com/apps/gitbrief-agent2".to_string(),
            pem: keypair.pkcs8_pem.clone(),
        })),
        viewer_login: Some("dev-user".to_string()),
        ..Default::default()
    }));

    let ready_slot: Arc<Mutex<Option<ManifestSetupReadyPayload>>> = Arc::new(Mutex::new(None));
    let ready_tx = Arc::clone(&ready_slot);
    let api_thread = Arc::clone(&api);
    let browser_thread = Arc::clone(&browser);
    let data_dir = paths.data_dir.clone();
    let home_dir = paths.home_dir.clone();

    let handle = std::thread::spawn(move || {
        let p = TestAgentAuthPaths { data_dir, home_dir };
        let s =
            SystemSecretStore::with_os_backend(&p, Box::new(FailingOsSecretBackend { kind: None }));
        let c = TokenCache::new();
        let ctx = AgentAuthContext {
            paths: &p,
            secret_store: &s,
            cache: &c,
            api: api_thread.as_ref(),
        };
        run_manifest_setup_with_deps(
            &ctx,
            browser_thread.as_ref(),
            &StartManifestSetupRequest {
                app_name: Some("gitbrief-agent2".to_string()),
                organization_login: None,
            },
            None,
            Duration::from_secs(10),
            |payload| {
                *ready_tx.lock().unwrap() = Some(payload.clone());
            },
        )
    });

    let start_url = loop {
        if let Some(payload) = ready_slot.lock().unwrap().clone() {
            break payload.start_url;
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let addr = start_url
        .strip_prefix("http://")
        .unwrap()
        .strip_suffix("/start")
        .unwrap()
        .to_string();

    // 1. Fetch /start to obtain the generated CSRF state
    let start_html = reqwest::blocking::get(&start_url)
        .expect("fetch /start")
        .text()
        .expect("read /start body");
    let state_marker = "state=";
    let state_start = start_html.find(state_marker).unwrap() + state_marker.len();
    let state_end = start_html[state_start..].find('"').unwrap() + state_start;
    let csrf_state = &start_html[state_start..state_end];

    // 2. Open an empty socket and close it immediately (0 bytes), plus keep an idle
    //    Chrome-style speculative preconnect socket open while sending /callback.
    {
        let _closed_immediately = TcpStream::connect(&addr).expect("connect empty socket");
    }
    let mut idle_preconnect = TcpStream::connect(&addr).expect("connect idle preconnect");
    idle_preconnect
        .set_read_timeout(Some(Duration::from_millis(250)))
        .unwrap();

    // 3. Send /callback with >24KB of cookies containing raw non-UTF-8 bytes (0xFF, 0xFE)
    let started_callback = std::time::Instant::now();
    let mut cb_stream = TcpStream::connect(&addr).expect("connect callback");
    cb_stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut raw_req = Vec::with_capacity(28 * 1024);
    raw_req.extend_from_slice(
        format!(
            "GET /callback?code=live_code_123&state={csrf_state} HTTP/1.1\r\n\
             Host: {addr}\r\n\
             Referer: https://github.com/\r\n\
             Cookie: legacy_local="
        )
        .as_bytes(),
    );
    raw_req.extend_from_slice(&[0xFF, 0xFE, 0x80]);
    raw_req.extend_from_slice(&vec![b'a'; 24 * 1024]);
    raw_req.extend_from_slice(b"\r\nConnection: close\r\n\r\n");
    cb_stream.write_all(&raw_req).expect("write raw callback");
    cb_stream.flush().unwrap();

    let mut resp = String::new();
    cb_stream
        .read_to_string(&mut resp)
        .expect("read callback response");
    assert!(
        started_callback.elapsed() < Duration::from_secs(2),
        "idle preconnect must not stall /callback"
    );
    assert!(
        resp.starts_with("HTTP/1.1 200 OK"),
        "expected 200 OK even with 24KB non-UTF-8 Cookie header, got: {resp}"
    );
    assert!(resp.contains("作成が完了しました"));

    // Idle preconnect socket must not receive 400 Bad Request
    let mut idle_buf = [0_u8; 64];
    if let Ok(n) = idle_preconnect.read(&mut idle_buf) {
        assert_eq!(n, 0, "idle preconnect should close silently without 400");
    }

    let conv = handle.join().unwrap().expect("manifest setup succeeds");
    assert_eq!(conv.id, "778899");
    assert_eq!(conv.slug, "gitbrief-agent2");
    assert_eq!(
        api.state.lock().unwrap().manifest_codes_seen,
        vec!["live_code_123".to_string()]
    );
    let saved = AgentBotConfig::load(&paths).unwrap();
    assert_eq!(saved.app_id.as_deref(), Some("778899"));
    assert_eq!(
        saved.bot_actor_login.as_deref(),
        Some("gitbrief-agent2[bot]")
    );
}
