//! In-process `.gitignore` evaluation backed by `gix-worktree` and `gix-ignore`.

use std::{fs, path::Path};

use gix_worktree::{
    Stack,
    glob::pattern::Case,
    ignore,
    index::entry::Mode,
    object::find::Never,
    stack::{
        State,
        state::{Ignore, ignore::Source},
    },
};

use super::{
    Error, host_env,
    policy::{ValidatedRepo, validate_single_repo},
    resolve_checkout_layout,
};

fn resolve_excludes_file(validated: &ValidatedRepo) -> Option<std::path::PathBuf> {
    if validated
        .effective_config
        .string("core.excludesfile")
        .is_some()
    {
        return validated.explicit_excludes_file.clone();
    }
    gix_path::env::xdg_config("ignore", &mut host_env)
}

/// Return the subset of repo-relative paths excluded by Git's ignore rules (`--no-index` semantics).
pub fn ignored_paths(root: &Path, paths: Vec<String>) -> Result<Vec<String>, Error> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let layout = resolve_checkout_layout(root)?;
    let validated = validate_single_repo(layout)?;
    let Some(workdir) = validated.layout.workdir.as_deref() else {
        return Ok(Vec::new());
    };

    let excludes_file = resolve_excludes_file(&validated);
    let mut buf = Vec::with_capacity(512);
    let globals = ignore::Search::from_git_dir(
        &validated.layout.common_dir,
        excludes_file,
        &mut buf,
        Default::default(),
    )
    .map_err(|err| Error::Io(format!("{}: {err}", validated.layout.common_dir.display())))?;

    let case = if validated.ignore_case {
        Case::Fold
    } else {
        Case::Sensitive
    };
    let ignore_state = Ignore::new(
        Default::default(),
        globals,
        None,
        Source::WorktreeThenIdMappingIfNotSkipped,
        Default::default(),
    );
    let mut stack = Stack::new(
        workdir.to_path_buf(),
        State::IgnoreStack(ignore_state),
        case,
        Vec::with_capacity(512),
        Vec::new(),
    );

    let mut indexed: Vec<(usize, String)> = paths
        .into_iter()
        .enumerate()
        .map(|(index, raw)| {
            let normalized = raw.replace('\\', "/");
            let trimmed = normalized
                .strip_prefix("./")
                .unwrap_or(&normalized)
                .trim_end_matches('/')
                .to_owned();
            (index, trimmed)
        })
        .collect();
    // Sorting lets `gix_worktree::Stack` reuse cached `.gitignore` directories.
    indexed.sort_by(|left, right| left.1.cmp(&right.1));

    let mut matched: Vec<(usize, String)> = Vec::new();
    for (index, relative) in indexed {
        if relative.is_empty() {
            continue;
        }
        let is_dir = fs::symlink_metadata(workdir.join(&relative)).is_ok_and(|meta| meta.is_dir());
        let mode = is_dir.then_some(Mode::DIR);
        let platform = stack
            .at_path(Path::new(&relative), mode, &Never)
            .map_err(|err| Error::Io(format!("{relative}: {err}")))?;
        if platform.is_excluded() {
            matched.push((index, relative));
        }
    }
    matched.sort_by_key(|(index, _)| *index);
    Ok(matched.into_iter().map(|(_, path)| path).collect())
}
