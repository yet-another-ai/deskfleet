use std::path::Path;

use deskfleet_native::git;
use napi::Result;
use napi_derive::napi;

use crate::rtc::native_error;

fn map_git_error(error: git::Error) -> napi::Error {
    if error.is_policy() {
        napi::Error::from_reason(format!("GIT_POLICY:{error}"))
    } else {
        native_error(error)
    }
}

async fn run_blocking<T: Send + 'static>(
    work: impl FnOnce() -> std::result::Result<T, git::Error> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(native_error)?
        .map_err(map_git_error)
}

#[napi(object)]
pub struct GitRemote {
    pub name: String,
    pub url: Option<String>,
    pub push_url: Option<String>,
}

#[napi(object)]
pub struct GitBranchConfig {
    pub name: String,
    pub remote: Option<String>,
    pub push_remote: Option<String>,
    pub merge: Option<String>,
}

#[napi(object)]
pub struct GitPolicyPreflight {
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

#[napi(object)]
pub struct GitWatchState {
    pub metadata: Vec<String>,
    pub tracked: Vec<String>,
    pub submodules: Vec<String>,
    pub excludes_file: Option<String>,
}

#[napi]
pub async fn git_inspect_policy(
    path: String,
    git_dir_only: Option<bool>,
) -> Result<GitPolicyPreflight> {
    let git_dir_only = git_dir_only.unwrap_or(false);
    let state = run_blocking(move || git::inspect_policy(Path::new(&path), git_dir_only)).await?;
    Ok(GitPolicyPreflight {
        workdir: state.workdir,
        git_directory: state.git_directory,
        common_directory: state.common_directory,
        disabled_filters: state.disabled_filters,
        remotes: state
            .remotes
            .into_iter()
            .map(|remote| GitRemote {
                name: remote.name,
                url: remote.url,
                push_url: remote.push_url,
            })
            .collect(),
        ref_storage: state.ref_storage,
        head_ref: state.head_ref,
        remote_push_default: state.remote_push_default,
        push_default: state.push_default,
        branch_configs: state
            .branch_configs
            .into_iter()
            .map(|branch| GitBranchConfig {
                name: branch.name,
                remote: branch.remote,
                push_remote: branch.push_remote,
                merge: branch.merge,
            })
            .collect(),
    })
}

#[napi]
pub async fn git_watch_state(root: String) -> Result<Option<GitWatchState>> {
    run_blocking(move || {
        Ok(
            git::watch_state(Path::new(&root))?.map(|state| GitWatchState {
                metadata: state.metadata,
                tracked: state.tracked,
                submodules: state.submodules,
                excludes_file: state.excludes_file,
            }),
        )
    })
    .await
}

#[napi]
pub async fn git_ignored_paths(root: String, paths: Vec<String>) -> Result<Vec<String>> {
    run_blocking(move || git::ignored_paths(Path::new(&root), paths)).await
}

#[napi]
pub async fn git_expand_user_path(raw: String) -> Result<String> {
    run_blocking(move || git::expand_user_path(&raw)).await
}
