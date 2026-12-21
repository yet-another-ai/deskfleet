//! Repository-local config security checks, effective config extraction, and index inspection.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

use gix_config::{
    File, Source,
    file::{Metadata, includes, init},
    path::interpolate,
};
use gix_worktree::index::{self, entry::Mode, hash::Kind as HashKind};

use super::{
    Error, GitBranchConfig, GitRemote, PolicyPreflight, RepoLayout, WatchState, canonical,
    host_env, host_home_dir, path_to_string, resolve_checkout_layout, resolve_git_dir_layout,
};

const MAX_NESTED_REPOSITORIES: usize = 128;

pub(crate) struct ValidatedRepo {
    pub layout: RepoLayout,
    pub effective_config: File,
    pub object_hash: HashKind,
    pub ref_storage: String,
    pub explicit_excludes_file: Option<PathBuf>,
    pub ignore_case: bool,
}

pub(crate) fn interpolate_context(home: Option<&Path>) -> interpolate::Context<'_> {
    interpolate::Context {
        git_install_dir: gix_path::env::installation_config_prefix(),
        home_dir: home,
        home_for_user: Some(interpolate::home_for_user),
    }
}

/// Expand leading `~/` or `~user/` paths using Git's path interpolation rules.
pub fn expand_user_path(raw: &str) -> Result<String, Error> {
    let home = host_home_dir();
    let bstr =
        gix_path::into_bstr(Path::new(raw)).map_err(|err| Error::Io(format!("{raw}: {err}")))?;
    let path = gix_config::Path::from(bstr);
    let resolved = path
        .interpolate(interpolate_context(home.as_deref()))
        .map_err(|err| Error::Io(format!("{raw}: {err}")))?;
    Ok(path_to_string(&resolved))
}

fn read_config_no_includes(path: &Path, source: Source) -> Result<File, Error> {
    let mut bytes = fs::read(path).map_err(|err| {
        if err.kind() == io::ErrorKind::PermissionDenied {
            // Preserve Git's exact diagnostic shape so transient Windows lock retries match.
            Error::Io(format!(
                "unable to access '{}': Permission denied",
                path.display()
            ))
        } else {
            Error::Io(format!("{}: {err}", path.display()))
        }
    })?;
    File::from_bytes_owned(
        &mut bytes,
        Metadata::from(source).at(path.to_path_buf()),
        init::Options::default(),
    )
    .map_err(|err| Error::BadConfig(format!("{}: {err}", path.display())))
}

fn is_prohibited_key(section: &str, subsection: Option<&str>, key: &str) -> bool {
    // Unknown settings are accepted. Filters, fsmonitor, and hooksPath are
    // overridden by the CLI wrapper, so their presence must not reject a repo.
    match section {
        "include" | "includeif" => true,
        "credential" => key == "helper",
        "hook" => subsection.is_some() && matches!(key, "command" | "event"),
        "gpg" => {
            key == "program"
                || (subsection.is_some_and(|sub| sub.eq_ignore_ascii_case("ssh"))
                    && key == "defaultkeycommand")
        }
        "http" => matches!(
            key,
            "proxy"
                | "proxyauthmethod"
                | "proxysslcert"
                | "proxysslkey"
                | "proxysslcertpasswordprotected"
                | "proxysslcerttype"
                | "proxysslkeytype"
                | "proxysslcainfo"
                | "proxysslverify"
                | "sslverify"
                | "sslcert"
                | "sslkey"
                | "sslcertpasswordprotected"
                | "sslcerttype"
                | "sslkeytype"
                | "sslcainfo"
                | "sslcapath"
                | "sslbackend"
                | "pinnedpubkey"
                | "extraheader"
                | "cookiefile"
        ),
        "url" => subsection.is_some() && matches!(key, "insteadof" | "pushinsteadof"),
        "core" => {
            subsection.is_none()
                && matches!(
                    key,
                    "sshcommand" | "gitproxy" | "askpass" | "alternaterefscommand"
                )
        }
        "remote" => {
            subsection.is_some()
                && matches!(
                    key,
                    "uploadpack"
                        | "receivepack"
                        | "proxy"
                        | "proxyauthmethod"
                        | "vcs"
                        | "promisor"
                        | "partialclonefilter"
                )
        }
        "branch" => subsection.is_some() && key == "mergeoptions",
        "merge" => subsection.is_some() && key == "driver",
        "submodule" => subsection.is_some() && matches!(key, "update" | "gitdir"),
        "extensions" => subsection.is_none() && key == "partialclone",
        "gc" => subsection.is_none() && key == "recentobjectshook",
        _ => false,
    }
}

fn canonical_if_exists(path: &Path) -> Result<Option<PathBuf>, Error> {
    match dunce::canonicalize(path) {
        Ok(resolved) => Ok(Some(resolved)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(Error::Io(format!("{}: {err}", path.display()))),
    }
}

fn find_io_error<'a>(err: &'a (dyn std::error::Error + 'static)) -> Option<&'a io::Error> {
    let mut current: Option<&'a (dyn std::error::Error + 'static)> = Some(err);
    while let Some(source) = current {
        if let Some(io_err) = source.downcast_ref::<io::Error>() {
            return Some(io_err);
        }
        current = source.source();
    }
    None
}

fn check_worktree_redirect(
    git_dir: &Path,
    value: &str,
    expected_checkout: Option<&Path>,
) -> Result<(), Error> {
    let policy_err = || {
        Error::Policy("Repository-local core.worktree redirects outside its checkout".to_owned())
    };
    let Some(target) = canonical_if_exists(&git_dir.join(value))? else {
        return Err(policy_err());
    };
    if let Some(checkout) = expected_checkout
        && target != checkout
    {
        return Err(policy_err());
    }
    let dot_git = target.join(".git");
    let meta = match fs::metadata(&dot_git) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Err(policy_err()),
        Err(err) => return Err(Error::Io(format!("{}: {err}", dot_git.display()))),
    };
    let resolved_git_dir = if meta.is_dir() {
        canonical_if_exists(&dot_git)?
    } else if meta.is_file() {
        let linked = match gix_discover::path::from_gitdir_file(&dot_git) {
            Ok(linked) => linked,
            Err(err) => {
                if let Some(io_err) = find_io_error(&err)
                    && io_err.kind() != io::ErrorKind::NotFound
                {
                    return Err(Error::Io(format!("{}: {io_err}", dot_git.display())));
                }
                return Err(policy_err());
            }
        };
        canonical_if_exists(&linked)?
    } else {
        None
    };
    if resolved_git_dir.as_deref() != Some(git_dir) {
        return Err(policy_err());
    }
    Ok(())
}

fn validate_config_policy(
    config: &File,
    git_dir: &Path,
    expected_checkout: Option<&Path>,
) -> Result<(), Error> {
    for section in config.sections() {
        let header = section.header();
        let section_name = header.name().to_string().to_ascii_lowercase();
        let subsection = header
            .subsection_name()
            .map(|sub| String::from_utf8_lossy(sub.as_ref()).into_owned());
        let body = section.body();
        let mut seen_names = HashSet::new();
        for raw_key in body.value_names() {
            let key = raw_key.to_ascii_lowercase();
            if !seen_names.insert(key.clone()) {
                continue;
            }
            if section_name == "core" && subsection.is_none() && key == "worktree" {
                for value in body.values(&raw_key) {
                    let value_str = String::from_utf8_lossy(value.as_ref());
                    check_worktree_redirect(git_dir, &value_str, expected_checkout)?;
                }
            } else if is_prohibited_key(&section_name, subsection.as_deref(), &key) {
                let full_key = match &subsection {
                    Some(sub) => format!("{section_name}.{sub}.{key}"),
                    None => format!("{section_name}.{key}"),
                };
                return Err(Error::Policy(format!(
                    "Repository-local Git configuration is not supported by DeskFleet: {full_key}"
                )));
            }
        }
    }
    Ok(())
}

fn load_host_globals(home: Option<&Path>, git_dir: &Path) -> Result<File, Error> {
    let mut paths = Vec::new();
    for source in [
        Source::GitInstallation,
        Source::System,
        Source::Git,
        Source::User,
    ] {
        if let Some(path) = source.storage_location(&mut host_env) {
            paths.push(Metadata::from(source).at(path));
        }
    }
    load_host_config_files(paths, home, git_dir)
}

fn load_host_config_files(
    paths: Vec<Metadata>,
    home: Option<&Path>,
    git_dir: &Path,
) -> Result<File, Error> {
    let options = init::Options {
        includes: includes::Options::follow(
            interpolate_context(home),
            includes::conditional::Context {
                git_dir: Some(git_dir),
                branch_name: None,
            },
        ),
        lossy: true,
        ignore_io_errors: false,
    };
    let mut buf = Vec::with_capacity(512);
    File::from_paths_metadata_buf(&mut paths.into_iter(), &mut buf, false, options)
        .map(Option::unwrap_or_default)
        .map_err(|err| Error::BadConfig(err.to_string()))
}

pub(crate) fn validate_single_repo(layout: RepoLayout) -> Result<ValidatedRepo, Error> {
    let local_path = layout.common_dir.join("config");
    let local_config = read_config_no_includes(&local_path, Source::Local)?;
    validate_config_policy(&local_config, &layout.git_dir, layout.workdir.as_deref())?;

    let worktree_config_enabled = local_config
        .boolean("extensions.worktreeconfig")
        .map_err(|err| Error::BadConfig(format!("{}: {err}", local_path.display())))?
        .unwrap_or(false);

    let worktree_config = if worktree_config_enabled {
        let wt_path = layout.git_dir.join("config.worktree");
        match fs::metadata(&wt_path) {
            Ok(_) => {
                let cfg = read_config_no_includes(&wt_path, Source::Worktree)?;
                validate_config_policy(&cfg, &layout.git_dir, layout.workdir.as_deref())?;
                Some(cfg)
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(Error::Io(format!("{}: {err}", wt_path.display()))),
        }
    } else {
        None
    };

    let object_hash = local_config
        .string("extensions.objectformat")
        .map(|val| val.to_string().to_ascii_lowercase())
        .as_deref()
        .map_or(HashKind::Sha1, |fmt| match fmt {
            "sha256" => HashKind::Sha256,
            _ => HashKind::Sha1,
        });
    let ref_storage = local_config.string("extensions.refstorage").map_or_else(
        || "files".to_owned(),
        |val| val.to_string().to_ascii_lowercase(),
    );

    let home = host_home_dir();
    let mut effective = load_host_globals(home.as_deref(), &layout.git_dir)?;
    effective
        .append(local_config)
        .map_err(|err| Error::Io(err.to_string()))?;
    if let Some(wt) = worktree_config {
        effective
            .append(wt)
            .map_err(|err| Error::Io(err.to_string()))?;
    }

    let explicit_excludes_file = effective.path("core.excludesfile").and_then(|path| {
        if path.is_empty() {
            None
        } else {
            path.interpolate(interpolate_context(home.as_deref())).ok()
        }
    });
    let ignore_case = effective
        .boolean("core.ignorecase")
        .ok()
        .flatten()
        .unwrap_or(false);

    Ok(ValidatedRepo {
        layout,
        effective_config: effective,
        object_hash,
        ref_storage,
        explicit_excludes_file,
        ignore_case,
    })
}

pub(crate) fn read_index_paths(
    git_dir: &Path,
    object_hash: HashKind,
) -> Result<(Vec<String>, Vec<String>), Error> {
    let file = index::File::at_or_default(
        git_dir.join("index"),
        object_hash,
        true,
        index::decode::Options::default(),
    )
    .map_err(|err| Error::Io(format!("{}: {err}", git_dir.join("index").display())))?;
    let mut tracked = Vec::with_capacity(file.entries().len());
    let mut submodules = Vec::new();
    let mut seen_tracked = HashSet::with_capacity(file.entries().len());
    for entry in file.entries() {
        let path = String::from_utf8_lossy(entry.path(&file).as_ref()).into_owned();
        if entry.mode == Mode::COMMIT {
            submodules.push(path.clone());
        }
        if seen_tracked.insert(path.clone()) {
            tracked.push(path);
        }
    }
    Ok((tracked, submodules))
}

fn validate_submodules(
    workdir: &Path,
    git_dir: &Path,
    object_hash: HashKind,
    seen: &mut HashSet<PathBuf>,
    disabled_filters: &mut BTreeSet<String>,
) -> Result<(), Error> {
    if !seen.insert(workdir.to_path_buf()) {
        return Ok(());
    }
    if seen.len() > MAX_NESTED_REPOSITORIES {
        return Err(Error::Io("Too many nested Git repositories".to_owned()));
    }
    let (_, submodules) = read_index_paths(git_dir, object_hash)?;
    for rel in submodules {
        let sub_root = workdir.join(&rel);
        let dot_git = sub_root.join(".git");
        match fs::symlink_metadata(&dot_git) {
            Ok(_) => {
                let sub_layout = resolve_checkout_layout(&sub_root)?;
                let validated = validate_single_repo(sub_layout)?;
                collect_filter_names(&validated.effective_config, disabled_filters)?;
                if let Some(sub_workdir) = validated.layout.workdir.as_deref() {
                    validate_submodules(
                        sub_workdir,
                        &validated.layout.git_dir,
                        validated.object_hash,
                        seen,
                        disabled_filters,
                    )?;
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(Error::Io(format!("{}: {err}", dot_git.display()))),
        }
    }
    Ok(())
}

fn read_head_symref(git_dir: &Path, ref_storage: &str) -> Option<String> {
    if ref_storage == "reftable" {
        return None;
    }
    let content = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let trimmed = content.trim();
    trimmed.strip_prefix("ref: ").map(str::to_owned)
}

struct ConfigMetadata {
    disabled_filters: BTreeSet<String>,
    remotes: Vec<GitRemote>,
    remote_push_default: Option<String>,
    push_default: Option<String>,
    branch_configs: Vec<GitBranchConfig>,
}

fn collect_filter_names(effective: &File, filters: &mut BTreeSet<String>) -> Result<(), Error> {
    for section in effective.sections() {
        let header = section.header();
        if header.name().eq_ignore_ascii_case(b"filter")
            && let Some(subsection) = header.subsection_name()
        {
            if !section.body().value_names().any(|key| {
                matches!(
                    key.to_ascii_lowercase().as_str(),
                    "clean" | "smudge" | "process" | "required"
                )
            }) {
                continue;
            }
            // Names must survive the JS string and process-environment boundary
            // exactly; replacement characters would configure a different driver.
            let name = std::str::from_utf8(subsection.as_ref()).map_err(|_| {
                Error::Policy("Git filter names must be valid UTF-8 for automation".to_owned())
            })?;
            if name.contains('\0') {
                return Err(Error::Policy(
                    "Git filter names cannot contain NUL bytes for automation".to_owned(),
                ));
            }
            filters.insert(name.to_owned());
        }
    }
    Ok(())
}

fn extract_config_metadata(effective: &File) -> Result<ConfigMetadata, Error> {
    let mut disabled_filters = BTreeSet::new();
    collect_filter_names(effective, &mut disabled_filters)?;
    let mut remotes: BTreeMap<String, GitRemote> = BTreeMap::new();
    let mut branches: BTreeMap<String, GitBranchConfig> = BTreeMap::new();

    for section in effective.sections() {
        let header = section.header();
        let section_name = header.name().to_string().to_ascii_lowercase();
        let Some(sub_bstr) = header.subsection_name() else {
            continue;
        };
        let subsection = String::from_utf8_lossy(sub_bstr.as_ref()).into_owned();
        let body = section.body();
        match section_name.as_str() {
            "remote" => {
                let entry = remotes
                    .entry(subsection.clone())
                    .or_insert_with(|| GitRemote {
                        name: subsection,
                        url: None,
                        push_url: None,
                    });
                if let Some(url) = body.value("url") {
                    entry.url = Some(String::from_utf8_lossy(url.as_ref()).into_owned());
                }
                if let Some(push_url) = body.value("pushurl") {
                    entry.push_url = Some(String::from_utf8_lossy(push_url.as_ref()).into_owned());
                }
            }
            "branch" => {
                let remote = body
                    .value("remote")
                    .map(|val| String::from_utf8_lossy(val.as_ref()).into_owned());
                let push_remote = body
                    .value("pushremote")
                    .map(|val| String::from_utf8_lossy(val.as_ref()).into_owned());
                let merge = body
                    .value("merge")
                    .map(|val| String::from_utf8_lossy(val.as_ref()).into_owned());
                if remote.is_some() || push_remote.is_some() || merge.is_some() {
                    let entry =
                        branches
                            .entry(subsection.clone())
                            .or_insert_with(|| GitBranchConfig {
                                name: subsection,
                                remote: None,
                                push_remote: None,
                                merge: None,
                            });
                    if remote.is_some() {
                        entry.remote = remote;
                    }
                    if push_remote.is_some() {
                        entry.push_remote = push_remote;
                    }
                    if merge.is_some() {
                        entry.merge = merge;
                    }
                }
            }
            _ => {}
        }
    }

    let remote_push_default = effective
        .string("remote.pushdefault")
        .map(|val| String::from_utf8_lossy(val.as_ref()).into_owned());
    let push_default = effective
        .string("push.default")
        .map(|val| String::from_utf8_lossy(val.as_ref()).into_owned());

    Ok(ConfigMetadata {
        disabled_filters,
        remotes: remotes.into_values().collect(),
        remote_push_default,
        push_default,
        branch_configs: branches.into_values().collect(),
    })
}

/// Validate repository policy and return metadata needed for safe CLI execution and branch projection.
pub fn inspect_policy(path: &Path, git_dir_only: bool) -> Result<PolicyPreflight, Error> {
    let layout = if git_dir_only {
        resolve_git_dir_layout(path)?
    } else {
        resolve_checkout_layout(path)?
    };
    let validated = validate_single_repo(layout)?;
    let metadata = extract_config_metadata(&validated.effective_config)?;
    let mut disabled_filters = metadata.disabled_filters;
    if !git_dir_only && let Some(workdir) = validated.layout.workdir.as_deref() {
        let mut seen = HashSet::new();
        validate_submodules(
            workdir,
            &validated.layout.git_dir,
            validated.object_hash,
            &mut seen,
            &mut disabled_filters,
        )?;
    }

    let head_ref = read_head_symref(&validated.layout.git_dir, &validated.ref_storage);

    Ok(PolicyPreflight {
        workdir: validated.layout.workdir.as_deref().map(path_to_string),
        git_directory: path_to_string(&validated.layout.git_dir),
        common_directory: path_to_string(&validated.layout.common_dir),
        disabled_filters: disabled_filters.into_iter().collect(),
        remotes: metadata.remotes,
        ref_storage: validated.ref_storage,
        head_ref,
        remote_push_default: metadata.remote_push_default,
        push_default: metadata.push_default,
        branch_configs: metadata.branch_configs,
    })
}

/// Inspect a checkout root for watcher setup without spawning Git subprocesses.
pub fn watch_state(root: &Path) -> Result<Option<WatchState>, Error> {
    let physical_root = canonical(root)?;
    let layout = match resolve_checkout_layout(&physical_root) {
        Ok(layout) => layout,
        Err(Error::NotRepository(_)) => return Ok(None),
        Err(err) => return Err(err),
    };
    if layout.workdir.as_deref() != Some(physical_root.as_path()) {
        return Ok(None);
    }
    let validated = validate_single_repo(layout)?;
    let (tracked, submodules) = read_index_paths(&validated.layout.git_dir, validated.object_hash)?;

    let mut metadata = vec![path_to_string(&validated.layout.git_dir)];
    if validated.layout.common_dir != validated.layout.git_dir {
        metadata.push(path_to_string(&validated.layout.common_dir));
    }

    Ok(Some(WatchState {
        metadata,
        tracked,
        submodules,
        excludes_file: validated
            .explicit_excludes_file
            .as_deref()
            .map(path_to_string),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config_from_bytes(bytes: &[u8]) -> File {
        File::from_bytes_owned(
            &mut bytes.to_vec(),
            Metadata::from(Source::Local),
            init::Options::default(),
        )
        .unwrap()
    }

    #[test]
    fn filter_names_preserve_unicode_and_equals_signs() {
        let config = config_from_bytes(
            "[filter \"asset=日本語\"]\nrequired = true\n[filter \"asset=日本語\"]\nclean =\n"
                .as_bytes(),
        );
        let mut filters = BTreeSet::new();
        collect_filter_names(&config, &mut filters).unwrap();
        assert_eq!(filters, BTreeSet::from(["asset=日本語".to_owned()]));
    }

    #[test]
    fn filter_names_reject_lossy_or_unrepresentable_environment_keys() {
        for bytes in [
            b"[filter \"legacy-\xff\"]\nrequired = true\n".as_slice(),
            b"[filter \"legacy-\0\"]\nrequired = true\n".as_slice(),
        ] {
            let config = config_from_bytes(bytes);
            let result = collect_filter_names(&config, &mut BTreeSet::new());
            assert!(matches!(result, Err(Error::Policy(_))));
        }
    }

    #[test]
    fn filter_metadata_does_not_require_an_override() {
        let config = config_from_bytes(b"[filter \"legacy-\xff\"]\ndescription = metadata\n");
        let mut filters = BTreeSet::new();
        collect_filter_names(&config, &mut filters).unwrap();
        assert!(filters.is_empty());
    }

    #[test]
    fn prohibited_key_matches_security_policy() {
        assert!(is_prohibited_key("include", None, "path"));
        assert!(is_prohibited_key("includeif", Some("gitdir:/tmp"), "path"));
        assert!(!is_prohibited_key("core", None, "fsmonitor"));
        assert!(!is_prohibited_key("core", None, "hookspath"));
        assert!(is_prohibited_key("credential", None, "helper"));
        assert!(is_prohibited_key(
            "credential",
            Some("https://example.com"),
            "helper"
        ));
        for key in ["clean", "smudge", "process", "required"] {
            assert!(!is_prohibited_key("filter", Some("lfs"), key));
        }
        assert!(is_prohibited_key("gpg", Some("ssh"), "defaultkeycommand"));
        assert!(is_prohibited_key("http", None, "sslverify"));
        assert!(is_prohibited_key("remote", Some("origin"), "uploadpack"));
        assert!(!is_prohibited_key("filter", Some("example"), "description"));
        assert!(!is_prohibited_key("http", None, "custom-setting"));
        assert!(!is_prohibited_key(
            "branch",
            Some("main"),
            "vscode-merge-base"
        ));
        assert!(!is_prohibited_key("core", None, "autocrlf"));
    }

    #[test]
    fn host_config_loader_skips_missing_files_but_reports_malformed_ones() {
        let dir =
            std::env::temp_dir().join(format!("deskfleet-git-host-cfg-{}", rand::random::<u64>()));
        fs::create_dir(&dir).unwrap();
        let missing = dir.join("missing.gitconfig");
        let empty = load_host_config_files(
            vec![Metadata::from(Source::User).at(missing.clone())],
            Some(&dir),
            &dir,
        )
        .unwrap();
        assert!(empty.sections().next().is_none());

        let broken = dir.join("broken.gitconfig");
        fs::write(&broken, b"[core\n\tbroken = true\n").unwrap();
        let err = load_host_config_files(
            vec![
                Metadata::from(Source::System).at(missing),
                Metadata::from(Source::User).at(broken),
            ],
            Some(&dir),
            &dir,
        )
        .unwrap_err();
        assert!(
            matches!(err, Error::BadConfig(_)),
            "unexpected error: {err:?}"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn worktree_redirect_allows_matching_checkout_and_rejects_outside_or_missing() {
        let dir = std::env::temp_dir().join(format!(
            "deskfleet-git-wt-redirect-{}",
            rand::random::<u64>()
        ));
        let repo = dir.join("repo");
        let git_dir = repo.join(".git");
        let outside = dir.join("outside");
        fs::create_dir_all(&git_dir).unwrap();
        fs::create_dir_all(&outside).unwrap();

        let canonical_repo = canonical(&repo).unwrap();
        let canonical_git = canonical(&git_dir).unwrap();
        assert!(check_worktree_redirect(&canonical_git, "..", Some(&canonical_repo)).is_ok());
        assert!(matches!(
            check_worktree_redirect(&canonical_git, "../../outside", Some(&canonical_repo)),
            Err(Error::Policy(_))
        ));
        assert!(matches!(
            check_worktree_redirect(&canonical_git, "../../nonexistent", Some(&canonical_repo)),
            Err(Error::Policy(_))
        ));
        fs::remove_dir_all(&dir).unwrap();
    }
}
