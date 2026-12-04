//! Pure-Rust Git discovery, untrusted-repository policy preflight, index metadata, and ignore matching.
//!
//! Diff, status, ref, worktree, and network operations stay on system Git so DeskFleet keeps
//! single-engine parity across `reftable`, SHA-256, combined conflict diffs, and worktree writes.

mod ignore;
mod policy;

use std::{
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
};

use thiserror::Error;

pub use ignore::ignored_paths;
pub use policy::{expand_user_path, inspect_policy, watch_state};

/// Errors returned by native Git discovery, policy validation, and ignore matching.
#[derive(Debug, Error)]
pub enum Error {
    #[error("not a git repository: {0}")]
    NotRepository(String),
    #[error("{0}")]
    Policy(String),
    #[error("bad config file {0}")]
    BadConfig(String),
    #[error("{0}")]
    Io(String),
}

impl Error {
    /// Returns true when the error is an untrusted-repository policy violation.
    #[must_use]
    pub const fn is_policy(&self) -> bool {
        matches!(self, Self::Policy(_))
    }
}

/// Configured remote URLs discovered from effective Git configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRemote {
    pub name: String,
    pub url: Option<String>,
    pub push_url: Option<String>,
}

/// Branch tracking and push settings discovered from effective Git configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitBranchConfig {
    pub name: String,
    pub remote: Option<String>,
    pub push_remote: Option<String>,
    pub merge: Option<String>,
}

/// Validated repository layout, policy-neutralized filter drivers, and config metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyPreflight {
    pub workdir: Option<String>,
    pub git_directory: String,
    pub common_directory: String,
    pub disabled_filters: Vec<String>,
    pub remotes: Vec<GitRemote>,
    pub ref_storage: String,
    pub head_ref: Option<String>,
    pub remote_push_default: Option<String>,
    pub push_default: Option<String>,
    pub branch_configs: Vec<GitBranchConfig>,
}

/// Metadata and tracked paths needed to maintain filesystem watches for a checkout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchState {
    pub metadata: Vec<String>,
    pub tracked: Vec<String>,
    pub submodules: Vec<String>,
    pub excludes_file: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct RepoLayout {
    pub workdir: Option<PathBuf>,
    pub git_dir: PathBuf,
    pub common_dir: PathBuf,
}

pub(crate) fn canonical(path: &Path) -> Result<PathBuf, Error> {
    dunce::canonicalize(path).map_err(|err| Error::Io(format!("{}: {err}", path.display())))
}

/// Read host environment variables while discarding inherited `GIT_*` overrides.
pub(crate) fn host_env(key: &str) -> Option<OsString> {
    if key.len() >= 4 && key[..4].eq_ignore_ascii_case("GIT_") {
        return None;
    }
    std::env::var_os(key)
}

pub(crate) fn host_home_dir() -> Option<PathBuf> {
    let from_home = host_env("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    #[cfg(windows)]
    let from_home = from_home.or_else(|| {
        host_env("USERPROFILE")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    });
    from_home.or_else(std::env::home_dir)
}

pub(crate) fn find_checkout_root(path: &Path) -> Result<PathBuf, Error> {
    let start = canonical(path)?;
    for candidate in start.ancestors() {
        match fs::symlink_metadata(candidate.join(".git")) {
            Ok(_) => return Ok(candidate.to_path_buf()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(Error::Io(format!("{}: {err}", candidate.display()))),
        }
    }
    Err(Error::NotRepository(path.display().to_string()))
}

fn is_valid_git_dir(git_dir: &Path, common_dir: &Path) -> bool {
    git_dir.join("HEAD").is_file()
        && common_dir.join("objects").is_dir()
        && (common_dir.join("refs").is_dir() || common_dir.join("reftable").is_dir())
}

fn resolve_git_dir_from_dot_git(dot_git: &Path) -> Result<(PathBuf, PathBuf), Error> {
    let metadata = fs::metadata(dot_git).map_err(|err| {
        if err.kind() == io::ErrorKind::NotFound {
            Error::NotRepository(dot_git.display().to_string())
        } else {
            Error::Io(format!("{}: {err}", dot_git.display()))
        }
    })?;
    let raw_git_dir = if metadata.is_dir() {
        dot_git.to_path_buf()
    } else if metadata.is_file() {
        gix_discover::path::from_gitdir_file(dot_git)
            .map_err(|err| Error::NotRepository(format!("{}: {err}", dot_git.display())))?
    } else {
        return Err(Error::NotRepository(dot_git.display().to_string()));
    };
    let git_dir = canonical(&raw_git_dir)?;
    let common_dir =
        match gix_discover::path::from_plain_file_relative_to_file(&git_dir.join("commondir")) {
            Some(Ok(path)) => canonical(&path)?,
            Some(Err(err)) => {
                return Err(Error::Io(format!(
                    "{}: {err}",
                    git_dir.join("commondir").display()
                )));
            }
            None => git_dir.clone(),
        };
    if !is_valid_git_dir(&git_dir, &common_dir) {
        return Err(Error::NotRepository(git_dir.display().to_string()));
    }
    Ok((git_dir, common_dir))
}

pub(crate) fn resolve_checkout_layout(path: &Path) -> Result<RepoLayout, Error> {
    let workdir = find_checkout_root(path)?;
    let (git_dir, common_dir) = resolve_git_dir_from_dot_git(&workdir.join(".git"))?;
    Ok(RepoLayout {
        workdir: Some(workdir),
        git_dir,
        common_dir,
    })
}

pub(crate) fn resolve_git_dir_layout(path: &Path) -> Result<RepoLayout, Error> {
    let candidate = match dunce::canonicalize(path) {
        Ok(path) => path,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            return Err(Error::NotRepository(path.display().to_string()));
        }
        Err(err) => return Err(Error::Io(format!("{}: {err}", path.display()))),
    };
    // Accept both direct gitdirs (including bare remotes) and worktree roots containing `.git`.
    if let Ok((git_dir, common_dir)) = resolve_git_dir_from_dot_git(&candidate) {
        return Ok(RepoLayout {
            workdir: None,
            git_dir,
            common_dir,
        });
    }
    let dot_git = candidate.join(".git");
    if let Ok((git_dir, common_dir)) = resolve_git_dir_from_dot_git(&dot_git) {
        return Ok(RepoLayout {
            workdir: Some(candidate),
            git_dir,
            common_dir,
        });
    }
    Err(Error::NotRepository(path.display().to_string()))
}

pub(crate) fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
