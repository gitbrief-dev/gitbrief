use std::collections::{hash_map::DefaultHasher, HashMap};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use git2::Repository;

use super::discover_repository;
use super::git_cmd::{run_background_fetch, DEFAULT_GIT_NETWORK_TIMEOUT};
use super::working_tree::compute_ahead_behind;
use crate::contracts::{AppError, AutoFetchResult};

// Linked worktrees share refs and must serialize network writes to the same Git directory.
static SYNC_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();

pub(crate) fn sync_lock(repo: &Repository) -> Result<Arc<Mutex<()>>, AppError> {
    let key = repo
        .commondir()
        .canonicalize()
        .map_err(|e| AppError::IoError(e.to_string()))?;
    let mut locks = SYNC_LOCKS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return Ok(lock);
    }
    locks.retain(|_, entry| entry.strong_count() > 0);
    let lock = Arc::new(Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    Ok(lock)
}

fn refs_fingerprint(repo: &Repository) -> Result<String, AppError> {
    let mut refs = Vec::new();
    for reference in repo
        .references()
        .map_err(|e| AppError::GitError(e.to_string()))?
    {
        let r = reference.map_err(|e| AppError::GitError(e.to_string()))?;
        refs.push((
            r.name_bytes().to_vec(),
            r.target(),
            r.symbolic_target_bytes().map(Vec::from),
        ));
    }
    refs.sort_unstable();
    let mut hash = DefaultHasher::new();
    refs.hash(&mut hash);
    Ok(format!("{:016x}", hash.finish()))
}

#[tauri::command]
#[specta::specta]
pub async fn auto_fetch_repository(repo_path: String) -> Result<Option<AutoFetchResult>, AppError> {
    crate::run_blocking(move || auto_fetch_sync(&repo_path)).await
}

pub(super) fn auto_fetch_sync(repo_path: &str) -> Result<Option<AutoFetchResult>, AppError> {
    let (repo, root) = discover_repository(repo_path)?;
    let lock = sync_lock(&repo)?;
    let Ok(_guard) = lock.try_lock() else {
        return Ok(None);
    };
    let remotes = repo
        .remotes()
        .map_err(|e| AppError::GitError(e.to_string()))?;
    if remotes.is_empty() {
        return Ok(None);
    }
    // A mirror or custom refspec can write local branches. Leave these remotes to manual sync.
    let mut excluded = Vec::new();
    for name in remotes.iter() {
        let name = name
            .map_err(|e| AppError::GitError(e.to_string()))?
            .ok_or_else(|| AppError::GitError("invalid remote name".into()))?;
        let remote = repo
            .find_remote(name)
            .map_err(|e| AppError::GitError(e.to_string()))?;
        let specs = remote
            .fetch_refspecs()
            .map_err(|e| AppError::GitError(e.to_string()))?;
        if specs.iter().any(|spec| match spec {
            Ok(None) | Err(_) => true,
            Ok(Some(spec)) => spec.split_once(':').is_some_and(|(_, dst)| {
                !dst.is_empty()
                    && !dst.starts_with("refs/remotes/")
                    && !dst.starts_with("refs/tags/")
            }),
        }) {
            excluded.push(name);
        }
    }
    if excluded.len() == remotes.len() {
        return Ok(None);
    }
    run_background_fetch(&root, &excluded, DEFAULT_GIT_NETWORK_TIMEOUT)?;
    let (ahead, behind) = compute_ahead_behind(&repo);
    Ok(Some(AutoFetchResult {
        ahead,
        behind,
        refs_fingerprint: refs_fingerprint(&repo)?,
    }))
}
