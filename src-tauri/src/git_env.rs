use std::process::Command;

/// Git repository-local environment variables (matching `git rev-parse --local-env-vars`
/// plus hook context variables) that override `-C` / `current_dir` when inherited from
/// parent git hooks such as `lefthook` `pre-push`.
pub(crate) const GIT_LOCAL_ENV_VARS: &[&str] = &[
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
    "GIT_DIR",
    "GIT_GRAFT_FILE",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PREFIX",
    "GIT_QUARANTINE_PATH",
    "GIT_REPLACE_REF_BASE",
    "GIT_SHALLOW_FILE",
    "GIT_WORK_TREE",
];

/// Builds a `Command::new("git")` cleared of repository-local Git environment variables.
pub(crate) fn git_command() -> Command {
    let mut cmd = Command::new("git");
    strip_git_local_env(&mut cmd);
    cmd
}

/// Removes repository-local Git environment variables from a child process command
/// so inherited hook context cannot redirect `git` or `gh` to the parent repository.
pub(crate) fn strip_git_local_env(cmd: &mut Command) -> &mut Command {
    for key in GIT_LOCAL_ENV_VARS {
        cmd.env_remove(key);
    }
    cmd
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::ffi::OsStr;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use super::{git_command, strip_git_local_env, GIT_LOCAL_ENV_VARS};

    struct TempTestDir {
        path: PathBuf,
    }

    impl TempTestDir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "gitbrief-git-env-test-{name}-{}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn git_command_marks_all_local_env_vars_for_removal() {
        let cmd = git_command();
        let env_map: HashMap<&OsStr, Option<&OsStr>> = cmd.get_envs().collect();

        for key in GIT_LOCAL_ENV_VARS {
            assert_eq!(
                env_map.get(OsStr::new(key)),
                Some(&None),
                "expected {key} to be explicitly removed from child environment"
            );
        }
    }

    #[test]
    fn strip_git_local_env_prevents_poisoned_git_dir_from_hijacking_cwd() {
        let root = TempTestDir::new("sanitize");
        let poisoned_repo = root.path().join("poisoned");
        let target_repo = root.path().join("target");
        fs::create_dir_all(&poisoned_repo).expect("mkdir poisoned");
        fs::create_dir_all(&target_repo).expect("mkdir target");

        for dir in [&poisoned_repo, &target_repo] {
            let mut init = git_command();
            let status = init
                .arg("-C")
                .arg(dir)
                .args(["init", "--quiet"])
                .status()
                .expect("git init");
            assert!(status.success());
        }

        let mut cmd = Command::new("git");
        cmd.arg("-C")
            .arg(&target_repo)
            .args(["rev-parse", "--show-toplevel"])
            .env("GIT_DIR", poisoned_repo.join(".git"))
            .env("GIT_WORK_TREE", &poisoned_repo)
            .env("GIT_INDEX_FILE", poisoned_repo.join(".git/index"));
        strip_git_local_env(&mut cmd);

        let output = cmd.output().expect("run git rev-parse");
        assert!(
            output.status.success(),
            "rev-parse failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let actual_toplevel = fs::canonicalize(String::from_utf8_lossy(&output.stdout).trim())
            .expect("canonicalize actual toplevel");
        let expected_toplevel =
            fs::canonicalize(&target_repo).expect("canonicalize expected toplevel");
        assert_eq!(actual_toplevel, expected_toplevel);
    }
}
