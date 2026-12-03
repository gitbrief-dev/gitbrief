use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use git2::{IndexAddOption, Repository, Signature};
use gitbrief_lib::contracts::{DiffRequest, DiffTarget};
use gitbrief_lib::features::ai_providers::list_ai_providers;
use gitbrief_lib::features::diff_engine::get_module_diff_sync;
use gitbrief_lib::features::repo_graph::{
    get_commit_detail_sync, get_graph_snapshot_sync, get_working_tree_status, open_repository_sync,
};
use gitbrief_lib::{memory, observability};

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_and_stage(repo: &Repository, rel_path: &str, content: &str) {
    let workdir = repo.workdir().expect("synthetic repo has workdir");
    let full_path = workdir.join(rel_path);
    if let Some(parent) = full_path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(&full_path, content).expect("write file");
    let mut index = repo.index().expect("open index");
    index
        .add_all(["*"], IndexAddOption::DEFAULT, None)
        .expect("stage files");
    index.write().expect("write index");
}

fn commit_all(
    repo: &Repository,
    message: &str,
    parents: &[&git2::Commit<'_>],
    timestamp_sec: i64,
) -> git2::Oid {
    let mut index = repo.index().expect("open index");
    let tree_oid = index.write_tree().expect("write tree");
    let tree = repo.find_tree(tree_oid).expect("find tree");
    let time = git2::Time::new(timestamp_sec, 0);
    let sig = Signature::new("Perf Bench", "bench@gitbrief.dev", &time).expect("signature");
    repo.commit(Some("HEAD"), &sig, &sig, message, &tree, parents)
        .expect("create commit")
}

#[tracing::instrument(skip_all)]
fn generate_synthetic_repo(root: &Path) -> (String, String) {
    let repo = Repository::init(root).expect("init synthetic repo");
    let mut ts = 1_730_000_000_i64;

    write_and_stage(&repo, "README.md", "# Synthetic Perf Repo\n");
    let init_oid = commit_all(&repo, "chore: initial commit", &[], ts);
    let mut head_oid = init_oid;

    let modules = ["src/core", "src/graph", "src/diff", "src/ai", "src/voice"];
    let mut branch_tips = Vec::new();

    for i in 1..=990 {
        ts += 60;
        let mod_dir = modules[i % modules.len()];
        let file_path = format!("{mod_dir}/module_{}.rs", i % 20);
        let mut body = String::new();
        for line in 0..80 {
            body.push_str(&format!(
                "pub fn item_{i}_{line}() -> u32 {{ {i} + {line} }}\n"
            ));
        }
        write_and_stage(&repo, &file_path, &body);
        let parent = repo.find_commit(head_oid).expect("find parent");
        head_oid = commit_all(&repo, &format!("feat: commit #{i}"), &[&parent], ts);

        if i % 200 == 0 {
            let branch_name = format!("feat/branch-{}", i / 200);
            let commit = repo.find_commit(head_oid).expect("find branch commit");
            repo.branch(&branch_name, &commit, true)
                .expect("create branch");
            branch_tips.push((branch_name, head_oid));
        }
    }

    // Create a 12,000-line multi-module commit and merge branches to exercise DAG & large diff
    let large_base: String = (1..=12_000)
        .map(|ln| format!("const LINE_{ln}: usize = {ln};\n"))
        .collect();
    write_and_stage(&repo, "src/diff/large_engine.rs", &large_base);
    ts += 60;
    let p_large_base = repo.find_commit(head_oid).expect("parent");
    head_oid = commit_all(&repo, "feat: add 12k line baseline", &[&p_large_base], ts);

    // Side branch commit + merge
    if let Some((_, side_oid)) = branch_tips.first() {
        let side_oid = *side_oid;
        let side_commit = repo.find_commit(side_oid).expect("side commit");
        repo.set_head_detached(side_oid).expect("detach");
        write_and_stage(
            &repo,
            "src/graph/lane_calc.rs",
            "pub fn side_lane() -> u32 { 1 }\n",
        );
        ts += 60;
        let side_new_oid = commit_all(&repo, "feat(graph): side branch work", &[&side_commit], ts);
        let side_new = repo.find_commit(side_new_oid).expect("side new");
        repo.set_head_detached(head_oid).expect("reattach");
        let main_head = repo.find_commit(head_oid).expect("main head");
        ts += 60;
        head_oid = commit_all(
            &repo,
            "Merge branch 'feat/branch-1' into main",
            &[&main_head, &side_new],
            ts,
        );
    }

    // Final large multi-module commit (>10k lines touched + multiple modules)
    let large_updated: String = (1..=12_200)
        .map(|ln| {
            if ln % 25 == 0 {
                format!(
                    "const LINE_{ln}: usize = {}; // modified token_{ln}\n",
                    ln * 2
                )
            } else {
                format!("const LINE_{ln}: usize = {ln};\n")
            }
        })
        .collect();
    write_and_stage(&repo, "src/diff/large_engine.rs", &large_updated);
    write_and_stage(
        &repo,
        "src/core/dispatcher.rs",
        "pub fn dispatch() -> &'static str { \"ok\" }\n",
    );
    write_and_stage(
        &repo,
        "src/ai/adapter.rs",
        "pub fn model_name() -> &'static str { \"agy\" }\n",
    );
    ts += 60;
    let p_final = repo.find_commit(head_oid).expect("final parent");
    head_oid = commit_all(
        &repo,
        "perf: large multi-module benchmark target",
        &[&p_final],
        ts,
    );

    repo.branch("main", &repo.find_commit(head_oid).expect("head"), true)
        .expect("set main");
    repo.set_head("refs/heads/main").expect("set HEAD main");

    (root.to_string_lossy().into_owned(), head_oid.to_string())
}

fn measure<F, T>(label: &str, f: F) -> Option<T>
where
    F: FnOnce() -> Result<T, gitbrief_lib::contracts::AppError>,
{
    let start = Instant::now();
    let res = f();
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    match res {
        Ok(val) => {
            println!("{label}: {elapsed_ms:.2} ms [OK]");
            Some(val)
        }
        Err(err) => {
            println!("{label}: {elapsed_ms:.2} ms [ERR: {err}]");
            None
        }
    }
}

fn run_real_repo_benchmark(repo_path: &str) {
    println!("real_repo_target: {repo_path}");
    let summary = measure("open_repository", || {
        open_repository_sync(repo_path.to_string())
    });
    measure("get_working_tree_status", || {
        tauri::async_runtime::block_on(get_working_tree_status(repo_path.to_string()))
    });
    let snapshot = measure("get_graph_snapshot(500)", || {
        get_graph_snapshot_sync(repo_path.to_string(), 500)
    });
    measure("list_ai_providers", || {
        tauri::async_runtime::block_on(list_ai_providers())
    });

    if let Some(snap) = snapshot.as_ref() {
        println!(
            "snapshot_stats: commits={}, refs={}, has_more={}",
            snap.commits.len(),
            snap.refs.len(),
            snap.has_more
        );
    }

    let head_oid = snapshot
        .as_ref()
        .and_then(|snap| snap.commits.first().map(|c| c.oid.clone()))
        .or_else(|| summary.as_ref().map(|_| "HEAD".to_string()));

    if let Some(oid) = head_oid {
        let detail = measure("get_commit_detail(head)", || {
            get_commit_detail_sync(repo_path.to_string(), oid.clone())
        });
        if let Some(detail) = detail {
            if let Some(first_mod) = detail.modules.first() {
                let first_file = first_mod.files.first().map(|f| f.path.clone());
                let mod_key = first_mod.module_path.clone();
                measure(&format!("get_module_diff(module:{mod_key})"), || {
                    get_module_diff_sync(DiffRequest {
                        repo_path: repo_path.to_string(),
                        target: DiffTarget::Commit { oid: oid.clone() },
                        module_filter: Some(mod_key.clone()),
                        file_filter: None,
                        ignore_whitespace: false,
                    })
                });
                if let Some(file_path) = first_file {
                    measure(&format!("get_module_diff(single_file:{file_path})"), || {
                        get_module_diff_sync(DiffRequest {
                            repo_path: repo_path.to_string(),
                            target: DiffTarget::Commit { oid: oid.clone() },
                            module_filter: None,
                            file_filter: Some(file_path),
                            ignore_whitespace: false,
                        })
                    });
                }
            }
        }
    }
}

fn main() {
    memory::configure_process_memory_for_backend();
    memory::install_compact_async_runtime();

    let init_start = Instant::now();
    let guard = observability::init(None, "gitbrief-perf-bench");
    let init_ms = init_start.elapsed().as_secs_f64() * 1000.0;

    let mut args = std::env::args().skip(1);
    if let Some(flag) = args.next() {
        if flag == "--repo" {
            if let Some(repo_path) = args.next() {
                println!("observability_init: {init_ms:.2} ms");
                run_real_repo_benchmark(&repo_path);
                let _ = memory::trim_allocator_memory();
                guard.flush();
                return;
            }
        }
    }

    let bench_dir =
        std::env::temp_dir().join(format!("gitbrief-perf-bench-{}", std::process::id()));
    let _cleanup = TempDirGuard(bench_dir.clone());
    fs::create_dir_all(&bench_dir).expect("create temp bench dir");

    let gen_start = Instant::now();
    let (repo_path, head_oid) = generate_synthetic_repo(&bench_dir);
    println!(
        "synthetic_repo_generated: {:.2} ms (commits ~1000, >12k lines file)",
        gen_start.elapsed().as_secs_f64() * 1000.0
    );

    measure("open_repository", || {
        open_repository_sync(repo_path.clone())
    });
    measure("get_graph_snapshot(1000)", || {
        get_graph_snapshot_sync(repo_path.clone(), 1000)
    });
    measure("get_commit_detail(head)", || {
        get_commit_detail_sync(repo_path.clone(), head_oid.clone())
    });
    measure("get_module_diff(single_module:src/core)", || {
        get_module_diff_sync(DiffRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::Commit {
                oid: head_oid.clone(),
            },
            module_filter: Some("src/core".to_string()),
            file_filter: None,
            ignore_whitespace: false,
        })
    });
    measure("get_module_diff(large_module:src/diff)", || {
        get_module_diff_sync(DiffRequest {
            repo_path: repo_path.clone(),
            target: DiffTarget::Commit {
                oid: head_oid.clone(),
            },
            module_filter: Some("src/diff".to_string()),
            file_filter: None,
            ignore_whitespace: false,
        })
    });

    guard.flush();
}
