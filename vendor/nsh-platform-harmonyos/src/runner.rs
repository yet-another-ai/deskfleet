//! The runner: a `cdylib` crate the CLI writes in the app's
//! `.nsh/harmonyos/runner`, linking this platform's backend with the app (an
//! app written in Rust: NSH's generated `nsh_rust_app`; a TSX app with Rust
//! crates of its own: those crates' UI sets), built for the target OHOS ABI
//! (`arm64-v8a` by default, or `armeabi-v7a` / `x86_64`) into
//! `libnsh_platform_harmonyos.so`, the native library the HAP loads.

use std::{
    collections::BTreeMap,
    fs,
    io::BufRead as _,
    path::{Path, PathBuf},
    process::Stdio,
};

use anyhow::{Context as _, bail};

use crate::{
    nshm::{LinkedCrate, PatchEntry},
    paths::join_all,
    prune::{Plan, UiRegistration},
    sdk::{ApiLevel, Arch, Ndk},
};

/// The library's name: the backend's N-API module is registered under its
/// crate's name, so the library must carry the same one.
pub(crate) const LIBRARY: &str = "libnsh_platform_harmonyos.so";

/// Returns true when `dir` is Cargo's unpacked registry source cache (for
/// example `$CARGO_HOME/registry/src/<index>/<pkg>-<ver>`). Treating that
/// unpacked tarball as a `path` dependency makes Cargo compile a second copy
/// of `nsh-platform-harmonyos` whenever an app crate also depends on it from
/// crates.io, splitting `thread_local!` host state across two crate instances.
fn is_cargo_registry_source(dir: &Path) -> bool {
    if dir.join(".cargo-ok").is_file() {
        return true;
    }
    if let Some(cargo_home) = std::env::var_os("CARGO_HOME")
        && dir.starts_with(join_all(Path::new(&cargo_home), ["registry", "src"]))
    {
        return true;
    }
    let components: Vec<_> = dir
        .components()
        .filter_map(|component| match component {
            std::path::Component::Normal(part) => Some(part),
            _ => None,
        })
        .collect();
    components
        .windows(3)
        .any(|window| window[0] == ".cargo" && window[1] == "registry" && window[2] == "src")
}

/// Resolves a local checkout directory for the backend when `NSH_HARMONYOS_SOURCE`
/// is set or when the CLI itself was built from a non-registry checkout.
fn backend_checkout(override_source: Option<&Path>, manifest_dir: &Path) -> Option<PathBuf> {
    match override_source {
        Some(dir) => join_all(dir, ["src", "lib.rs"])
            .is_file()
            .then(|| dir.to_path_buf()),
        None => (!is_cargo_registry_source(manifest_dir)
            && join_all(manifest_dir, ["src", "lib.rs"]).is_file())
        .then(|| manifest_dir.to_path_buf()),
    }
}

fn package_version_in(dir: &Path) -> Option<String> {
    let manifest = fs::read_to_string(dir.join("Cargo.toml")).ok()?;
    if let Some(version) = package_field(&manifest, "version") {
        return Some(version.to_owned());
    }
    if !package_inherits_workspace_version(&manifest) {
        return None;
    }
    if let Some(version) = section_string_field(&manifest, "[workspace.package]", "version") {
        return Some(version.to_owned());
    }
    if has_section(&manifest, "[workspace]") {
        return None;
    }
    let start = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    for parent in start.ancestors().skip(1) {
        let Ok(parent_manifest) = fs::read_to_string(parent.join("Cargo.toml")) else {
            continue;
        };
        if let Some(version) =
            section_string_field(&parent_manifest, "[workspace.package]", "version")
        {
            return Some(version.to_owned());
        }
        if has_section(&parent_manifest, "[workspace]") {
            break;
        }
    }
    None
}

fn replace_patch_line(
    sections: &mut Vec<(String, Vec<String>)>,
    header: &str,
    pkg_key: &str,
    line: String,
) {
    if let Some((_, lines)) = sections.iter_mut().find(|(h, _)| h == header) {
        if let Some(existing) = lines.iter_mut().find(|existing| {
            existing
                .trim()
                .split_once('=')
                .is_some_and(|(k, _)| unquote_toml_key(k) == pkg_key)
        }) {
            *existing = line;
        } else {
            lines.push(line);
        }
    } else {
        sections.push((header.to_owned(), vec![line]));
    }
}

fn crates_io_patch_path(sections: &[(String, Vec<String>)], pkg_key: &str) -> Option<PathBuf> {
    let (_, lines) = sections.iter().find(|(h, _)| h == "[patch.crates-io]")?;
    let line = lines.iter().find(|existing| {
        existing
            .trim()
            .split_once('=')
            .is_some_and(|(k, _)| unquote_toml_key(k) == pkg_key)
    })?;
    let (_, rhs) = line.split_once('=')?;
    let idx = rhs.find("path")?;
    let after_key = rhs[idx + 4..].trim_start().strip_prefix('=')?;
    let quoted = after_key.trim_start();
    if quoted.starts_with('"') {
        let mut de = serde_json::Deserializer::from_str(quoted);
        <String as serde::Deserialize>::deserialize(&mut de)
            .ok()
            .map(PathBuf::from)
    } else if let Some(rest) = quoted.strip_prefix('\'') {
        rest.split_once('\'').map(|(p, _)| PathBuf::from(p))
    } else {
        None
    }
}

/// Optional `nsh-extra` bridge features and runner-level Cargo patches discovered
/// from Pass 1 metadata.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct ExtraFeatures {
    pub(crate) speech: bool,
    pub(crate) location: bool,
    pub(crate) camera: bool,
    pub(crate) photos: bool,
    pub(crate) push: bool,
    pub(crate) share: bool,
    /// Local path checkout of `nsh-extra` resolved in Pass 1 metadata (for example
    /// from a Rust-root app) that must be patched into `[patch.crates-io]` so the
    /// backend and app share one `nsh-extra` instance.
    pub(crate) extra_local_dir: Option<PathBuf>,
    /// Resolved `cap-primitives` directory that needs the offline OHOS `openat2`
    /// seccomp guard (`cap-std#435`) staged into `runner/retargeted/cap-primitives`.
    pub(crate) cap_primitives_dir: Option<PathBuf>,
}

impl ExtraFeatures {
    pub(crate) const fn any_feature(&self) -> bool {
        self.speech || self.location || self.camera || self.photos || self.push || self.share
    }

    pub(crate) fn needs_rewrite(&self) -> bool {
        self.any_feature() || self.extra_local_dir.is_some() || self.cap_primitives_dir.is_some()
    }
}

/// Resolves the runner's `backend` dependency spec and `[patch]` sections.
///
/// The runner always depends on `nsh-platform-harmonyos` by crates.io version
/// requirement and, when building against a local checkout, redirects it via
/// `[patch.crates-io]` so any app crate that also depends on
/// `nsh-platform-harmonyos` from crates.io unifies onto the same crate instance.
fn backend_spec(
    plan: &Plan,
    dev: bool,
    extra: &ExtraFeatures,
    api: ApiLevel,
    checkout: Option<&Path>,
    override_explicit: bool,
    patches: &str,
) -> (String, String) {
    let mut enabled: Vec<&str> = if dev {
        vec!["backend", "dev"]
    } else {
        plan.backend_features()
    };
    if extra.speech && !enabled.contains(&"speech") {
        enabled.push("speech");
    }
    if extra.location && !enabled.contains(&"location") {
        enabled.push("location");
    }
    if extra.camera && !enabled.contains(&"camera") {
        enabled.push("camera");
    }
    if extra.photos && !enabled.contains(&"photos") {
        enabled.push("photos");
    }
    if extra.push && !enabled.contains(&"push") {
        enabled.push("push");
    }
    if extra.share && !enabled.contains(&"share") {
        enabled.push("share");
    }
    if plan.has_gpu() && !enabled.contains(&"gpu") {
        enabled.push("gpu");
    }
    if let Some(feature) = api.backend_feature() {
        enabled.push(match feature {
            "api-23" => "api-23",
            "api-26" => "api-26",
            _ => unreachable!(),
        });
    }
    let features = if enabled.is_empty() {
        String::new()
    } else {
        let quoted: Vec<String> = enabled.into_iter().map(|f| format!("{f:?}")).collect();
        format!(", features = [{}]", quoted.join(", "))
    };

    let mut sections = parse_patch_sections(patches);
    let version = if let Some(dir) = checkout {
        let patch_line = format!(
            "nsh-platform-harmonyos = {{ path = {} }}",
            toml_string(&dir.to_string_lossy()),
        );
        if override_explicit {
            replace_patch_line(
                &mut sections,
                "[patch.crates-io]",
                "nsh-platform-harmonyos",
                patch_line,
            );
            package_version_in(dir)
        } else if has_patch_package(&sections, "[patch.crates-io]", "nsh-platform-harmonyos") {
            crates_io_patch_path(&sections, "nsh-platform-harmonyos")
                .as_deref()
                .and_then(package_version_in)
        } else {
            insert_patch_line(
                &mut sections,
                "[patch.crates-io]",
                "nsh-platform-harmonyos",
                patch_line,
            );
            package_version_in(dir)
        }
    } else {
        crates_io_patch_path(&sections, "nsh-platform-harmonyos")
            .as_deref()
            .and_then(package_version_in)
    }
    .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());

    let dep =
        format!("{{ package = \"nsh-platform-harmonyos\", version = \"={version}\"{features} }}");
    (dep, format_patch_sections(sections))
}

/// The value of `key = "…"` on a line of `manifest` that starts with
/// `line_start`.
fn value<'a>(manifest: &'a str, line_start: &str, key: &str) -> Option<&'a str> {
    let line = manifest.lines().find(|l| l.starts_with(line_start))?;
    let rest = &line[line.find(&format!("{key} = \""))? + key.len() + 4..];
    Some(&rest[..rest.find('"')?])
}

fn toml_string_field<'a>(line: &'a str, field: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(field)?;
    let rest = rest.trim_start().strip_prefix('=')?.trim_start();
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let rest = &rest[1..];
    Some(&rest[..rest.find(quote)?])
}

fn has_section(manifest: &str, section: &str) -> bool {
    manifest
        .lines()
        .any(|line| line.trim().split('#').next().unwrap_or("").trim() == section)
}

/// Reads a string field from a TOML table `section` (for example `"[package]"`
/// or `"[workspace.package]"`) in a `Cargo.toml` manifest.
fn section_string_field<'a>(manifest: &'a str, section: &str, field: &str) -> Option<&'a str> {
    let mut in_section = false;
    for line in manifest.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            let header = line.split('#').next().unwrap_or("").trim();
            in_section = header == section;
        } else if in_section && let Some(val) = toml_string_field(line, field) {
            return Some(val);
        }
    }
    None
}

fn package_inherits_workspace_version(manifest: &str) -> bool {
    let mut section = "";
    for line in manifest.lines() {
        let code = line.split('#').next().unwrap_or("").trim();
        if code.is_empty() {
            continue;
        }
        if code.starts_with('[') {
            section = code;
            continue;
        }
        match section {
            "[package]" => {
                let Some(rest) = code.strip_prefix("version") else {
                    continue;
                };
                let rest = rest.trim_start();
                if let Some(rest) = rest.strip_prefix('.') {
                    if let Some(val) = rest
                        .trim_start()
                        .strip_prefix("workspace")
                        .and_then(|s| s.trim_start().strip_prefix('='))
                        && val.trim() == "true"
                    {
                        return true;
                    }
                } else if let Some(val) = rest.strip_prefix('=')
                    && let Some(inner) = val
                        .trim()
                        .strip_prefix('{')
                        .and_then(|s| s.strip_suffix('}'))
                    && inner.split(',').any(|entry| {
                        entry
                            .trim()
                            .strip_prefix("workspace")
                            .and_then(|s| s.trim_start().strip_prefix('='))
                            .is_some_and(|v| v.trim() == "true")
                    })
                {
                    return true;
                }
            }
            "[package.version]" => {
                if let Some(val) = code
                    .strip_prefix("workspace")
                    .and_then(|s| s.trim_start().strip_prefix('='))
                    && val.trim() == "true"
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

/// Reads a string field from `[package]` in a `Cargo.toml` manifest.
fn package_field<'a>(manifest: &'a str, field: &str) -> Option<&'a str> {
    section_string_field(manifest, "[package]", field)
}

/// The `[package] name` of a `Cargo.toml` manifest.
pub(crate) fn package_name(manifest: &str) -> Option<&str> {
    package_field(manifest, "name")
}

/// What the runner links with the backend.
#[derive(Clone, Copy)]
pub(crate) enum App<'a> {
    /// A TSX app: its bundle is a raw file of the HAP; `nsh/base`'s UI set.
    Tsx,
    /// An app written in Rust (`nsh.json` `"root"`): NSH's generated crate
    /// `rust-app` (`nsh_rust_app`), with its UI sets and root.
    Rust(&'a Path),
    /// A TSX app with Rust crates of its own (`nsh.json` `"rust"` without
    /// `"root"`) and/or Rust nshms (`nsh.lock` `"module"`): the bundle is a
    /// raw file of the HAP, and the crates' UI sets (each crate's
    /// `#[native_module]` `registry()`) are served after `nsh/base`'s for it
    /// to import. `workspace` is NSH's generated workspace (`.nsh/rust`),
    /// whose `[patch]` sections the runner takes, augmented with `patches`
    /// from `nsh.lock` when `.nsh/rust` is absent.
    TsxWithCrates {
        crates: &'a [LinkedCrate],
        patches: &'a [PatchEntry],
        workspace: &'a Path,
    },
}

/// The `[patch]` sections of NSH's generated workspace (`.nsh/rust`): the
/// runner takes them as they are, so the app and the backend share one
/// `nsh-core`.
fn workspace_patches(workspace_manifest: &str) -> String {
    let mut out = String::new();
    let mut in_patch = false;
    for line in workspace_manifest.lines() {
        if line.starts_with('[') {
            in_patch = line.starts_with("[patch");
        }
        if in_patch {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

/// Formats `s` as a valid TOML basic string (JSON string escaping is a subset of TOML).
pub(crate) fn toml_string(s: &str) -> String {
    serde_json::to_string(s).expect("serializing TOML string")
}

/// Formats `key` as a TOML bare key when safe, otherwise a quoted basic string.
fn toml_key(key: &str) -> String {
    if !key.is_empty()
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        key.to_owned()
    } else {
        toml_string(key)
    }
}

fn unquote_toml_key(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        serde_json::from_str::<String>(trimmed).unwrap_or_else(|_| trimmed.to_owned())
    } else if trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2 {
        trimmed[1..trimmed.len() - 1].to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// Parses `[patch.*]` sections from TOML text into ordered `(header, lines)` pairs.
fn parse_patch_sections(text: &str) -> Vec<(String, Vec<String>)> {
    let mut sections: Vec<(String, Vec<String>)> = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            sections.push((trimmed.to_owned(), Vec::new()));
        } else if !trimmed.is_empty()
            && let Some((_, lines)) = sections.last_mut()
        {
            lines.push(line.to_owned());
        }
    }
    sections
}

fn format_patch_sections(sections: Vec<(String, Vec<String>)>) -> String {
    let mut out = String::new();
    for (header, lines) in sections {
        out.push_str(&header);
        out.push('\n');
        for line in lines {
            out.push_str(&line);
            out.push('\n');
        }
    }
    out
}

fn insert_patch_line(
    sections: &mut Vec<(String, Vec<String>)>,
    header: &str,
    pkg_key: &str,
    line: String,
) {
    if let Some((_, lines)) = sections.iter_mut().find(|(h, _)| h == header) {
        let already = lines.iter().any(|existing| {
            existing
                .trim()
                .split_once('=')
                .is_some_and(|(k, _)| unquote_toml_key(k) == pkg_key)
        });
        if !already {
            lines.push(line);
        }
    } else {
        sections.push((header.to_owned(), vec![line]));
    }
}

fn has_patch_package(sections: &[(String, Vec<String>)], header: &str, pkg_key: &str) -> bool {
    sections
        .iter()
        .find(|(h, _)| h == header)
        .is_some_and(|(_, lines)| {
            lines.iter().any(|existing| {
                existing
                    .trim()
                    .split_once('=')
                    .is_some_and(|(k, _)| unquote_toml_key(k) == pkg_key)
            })
        })
}

fn remove_patch_package(sections: &mut Vec<(String, Vec<String>)>, header: &str, pkg_key: &str) {
    if let Some((_, lines)) = sections.iter_mut().find(|(h, _)| h == header) {
        lines.retain(|existing| {
            !existing
                .trim()
                .split_once('=')
                .is_some_and(|(k, _)| unquote_toml_key(k) == pkg_key)
        });
    }
    sections.retain(|(_, lines)| !lines.is_empty());
}

const CAP_PRIMITIVES_LINUX_FS_MOD: [&str; 5] = ["src", "rustix", "linux", "fs", "mod.rs"];
const CAP_PRIMITIVES_OHOS_MARKER: &str = "target_env = \"ohos\"";
const CAP_PRIMITIVES_LINUX_GUARD: &str =
    "#[cfg(all(target_os = \"linux\", not(target_env = \"ohos\")))]";
const CAP_PRIMITIVES_ANDROID_OHOS_GUARD: &str =
    "#[cfg(any(target_os = \"android\", target_env = \"ohos\"))]";

/// Returns true when the resolved `cap-primitives` source still compiles
/// Linux `openat2` paths on OHOS (`cap-std/cap-std#435`), where HarmonyOS's
/// app seccomp filter kills the process with `SIGSYS` on `openat2`.
pub(crate) fn cap_primitives_needs_ohos_patch(dir: &Path) -> bool {
    let mod_path = join_all(dir, CAP_PRIMITIVES_LINUX_FS_MOD);
    match fs::read_to_string(&mod_path) {
        Ok(src) => !src.contains(CAP_PRIMITIVES_OHOS_MARKER),
        Err(err) => {
            eprintln!(
                "warning: could not inspect {} for HarmonyOS seccomp (`cap-std#435`): {err}",
                mod_path.display()
            );
            false
        }
    }
}

/// Applies the upstream `cap-std/cap-std#435` OHOS guard to
/// `cap-primitives/src/rustix/linux/fs/mod.rs`.
fn patch_cap_primitives_linux_fs_mod(src: &str) -> anyhow::Result<String> {
    if src.contains(CAP_PRIMITIVES_OHOS_MARKER) {
        return Ok(src.to_owned());
    }
    let mut out = String::with_capacity(src.len() + 512);
    let mut prev_was_cfg = false;
    let mut patched_open_mod = false;
    let mut patched_open_use = false;

    for raw_line in src.lines() {
        let trimmed = raw_line.trim();
        let indent_len = raw_line.len() - raw_line.trim_start().len();
        let indent = &raw_line[..indent_len];

        if trimmed == "#[cfg(target_os = \"linux\")]" {
            out.push_str(indent);
            out.push_str(CAP_PRIMITIVES_LINUX_GUARD);
            out.push('\n');
            prev_was_cfg = true;
            continue;
        }
        if trimmed == "#[cfg(target_os = \"android\")]" {
            out.push_str(indent);
            out.push_str(CAP_PRIMITIVES_ANDROID_OHOS_GUARD);
            out.push('\n');
            prev_was_cfg = true;
            continue;
        }
        if trimmed == "mod open_impl;" {
            if !prev_was_cfg {
                out.push_str(indent);
                out.push_str(CAP_PRIMITIVES_LINUX_GUARD);
                out.push('\n');
            }
            out.push_str(raw_line);
            out.push('\n');
            patched_open_mod = true;
            prev_was_cfg = false;
            continue;
        }
        if trimmed == "pub(crate) use open_impl::open_impl;" {
            if !prev_was_cfg {
                out.push_str(indent);
                out.push_str(CAP_PRIMITIVES_LINUX_GUARD);
                out.push('\n');
            }
            out.push_str(raw_line);
            out.push('\n');
            out.push_str(indent);
            out.push_str(CAP_PRIMITIVES_ANDROID_OHOS_GUARD);
            out.push('\n');
            out.push_str(indent);
            out.push_str("pub(crate) use crate::fs::manually::open as open_impl;\n");
            patched_open_use = true;
            prev_was_cfg = false;
            continue;
        }
        out.push_str(raw_line);
        out.push('\n');
        prev_was_cfg = trimmed.starts_with("#[cfg(");
    }

    let required = [
        "mod canonicalize_impl;",
        "mod file_metadata;",
        "mod open_entry_impl;",
        "mod open_impl;",
        "mod stat_impl;",
        "pub(crate) use crate::fs::manually::canonicalize as canonicalize_impl;",
        "pub(crate) use crate::fs::manually::open as open_impl;",
        "pub(crate) use crate::fs::manually::open_entry as open_entry_impl;",
        "pub(crate) use crate::fs::manually::stat as stat_impl;",
        "pub(crate) use open_impl::open_beneath;",
    ];
    if !patched_open_mod
        || !patched_open_use
        || !out.contains(CAP_PRIMITIVES_LINUX_GUARD)
        || !out.contains(CAP_PRIMITIVES_ANDROID_OHOS_GUARD)
        || !required.iter().all(|needle| out.contains(needle))
    {
        bail!(
            "cap-primitives/src/rustix/linux/fs/mod.rs has an unexpected layout and could not be \
             patched automatically for HarmonyOS seccomp (`cap-std#435`); add an explicit \
             `[patch.crates-io]` override for `cap-primitives`"
        );
    }
    Ok(out)
}

fn copy_crate_tree(from: &Path, to: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        if matches!(
            name.to_str(),
            Some(".cargo-ok" | "Cargo.toml.orig" | "target" | ".git")
        ) {
            continue;
        }
        let src_path = entry.path();
        let dst_path = to.join(&name);
        if src_path.is_dir() {
            copy_crate_tree(&src_path, &dst_path)?;
        } else {
            fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

/// Copies `cap-primitives` into `retarget_root/cap-primitives` with the OHOS
/// `openat2` seccomp guard applied when needed, returning `None` once upstream
/// `cap-primitives` already ships `cap-std#435`.
fn stage_ohos_cap_primitives(
    retarget_root: &Path,
    src_dir: &Path,
) -> anyhow::Result<Option<PathBuf>> {
    let mod_src_path = join_all(src_dir, CAP_PRIMITIVES_LINUX_FS_MOD);
    let mod_src = match fs::read_to_string(&mod_src_path) {
        Ok(src) => src,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(err).with_context(|| format!("reading {}", mod_src_path.display()));
        }
    };
    if mod_src.contains(CAP_PRIMITIVES_OHOS_MARKER) {
        return Ok(None);
    }
    let patched = patch_cap_primitives_linux_fs_mod(&mod_src)?;
    let canonical_src = fs::canonicalize(src_dir).unwrap_or_else(|_| src_dir.to_path_buf());
    let dest = retarget_root.join("cap-primitives");
    let marker_path = dest.join(".nsh-source-dir");
    let dest_mod_path = join_all(&dest, CAP_PRIMITIVES_LINUX_FS_MOD);

    // Avoid rewriting identical staged files so Cargo incremental builds stay warm.
    let already_staged = fs::read_to_string(&marker_path)
        .ok()
        .is_some_and(|recorded| Path::new(recorded.trim()) == canonical_src)
        && fs::read_to_string(&dest_mod_path)
            .ok()
            .is_some_and(|existing| existing == patched);
    if already_staged {
        return Ok(Some(dest));
    }

    if dest.exists() {
        fs::remove_dir_all(&dest).with_context(|| format!("clearing stale {}", dest.display()))?;
    }
    copy_crate_tree(&canonical_src, &dest).with_context(|| {
        format!(
            "staging OHOS-patched cap-primitives from {}",
            canonical_src.display()
        )
    })?;
    fs::write(&dest_mod_path, patched)
        .with_context(|| format!("writing patched {}", dest_mod_path.display()))?;
    fs::write(&marker_path, canonical_src.to_string_lossy().as_bytes())
        .with_context(|| format!("writing {}", marker_path.display()))?;
    Ok(Some(dest))
}

/// The `[patch]` sections of the generated workspace in `workspace`, merged with
/// the backend's own `NSH_PATCH` defaults whenever the workspace does not
/// already own the `nsh-core` patch (so non-NSH `[patch]` tables in
/// `.nsh/rust/Cargo.toml` never drop the backend's NSH crate pins, while local
/// NSH checkouts are never mixed with `NSH_PATCH`'s git rev).
fn patches_of(workspace: &Path) -> String {
    let ws_raw = fs::read_to_string(workspace.join("Cargo.toml"))
        .ok()
        .map(|m| workspace_patches(&m))
        .unwrap_or_default();
    if ws_raw.trim().is_empty() {
        return crate::embedded::NSH_PATCH.to_owned();
    }
    let mut sections = parse_patch_sections(&ws_raw);
    if has_patch_package(&sections, "[patch.crates-io]", "nsh-core") {
        return ws_raw;
    }
    for (header, lines) in parse_patch_sections(crate::embedded::NSH_PATCH) {
        for line in lines {
            if let Some((k, _)) = line.trim().split_once('=') {
                let key = unquote_toml_key(k);
                insert_patch_line(&mut sections, &header, &key, line);
            }
        }
    }
    format_patch_sections(sections)
}

/// Merges `[patch]` entries from `nsh.lock` into `base` without duplicating
/// existing table headers or already-patched packages.
fn merge_patch_entries(base: &str, entries: &[PatchEntry]) -> String {
    if entries.is_empty() {
        return base.to_owned();
    }
    let mut sections = parse_patch_sections(base);
    for entry in entries {
        let header = entry.table.header();
        let line = format!(
            "{} = {{ path = {} }}",
            toml_key(&entry.package),
            toml_string(&entry.path.to_string_lossy()),
        );
        replace_patch_line(&mut sections, &header, &entry.package, line);
    }
    format_patch_sections(sections)
}

/// NSH crates whose version requirements in third-party nshms are retargeted to
/// this platform's NSH series (`0.11`) so an nshm built for an earlier NSH does
/// not pull a second copy of `nsh-core` into the HarmonyOS runner.
const RETARGET_NSH_CRATES: &[&str] = &[
    "nsh-core",
    "nsh-base",
    "nsh-macros",
    "nsh-engine",
    "nsh-js",
    "nsh-dev",
    "nsh-testing",
    "nsh-package",
    "nsh-bundler",
    "nsh-i18n",
    "nsh-updater",
    "nsh-gpu",
    "nsh-extra",
    "nsh-platform-harmonyos",
];

fn target_nsh_version() -> semver::Version {
    const MIN_NSH_VERSION: semver::Version = semver::Version::new(0, 11, 1);
    let parsed = semver::Version::parse(env!("CARGO_PKG_VERSION"))
        .expect("CARGO_PKG_VERSION must be valid semver");
    semver::Version::new(parsed.major, parsed.minor, parsed.patch).max(MIN_NSH_VERSION)
}

fn target_nsh_minor() -> String {
    let v = target_nsh_version();
    format!("{}.{}", v.major, v.minor)
}

fn same_compatible_series(candidate: &semver::Version, target: &semver::Version) -> bool {
    if candidate < target {
        return false;
    }
    if target.major > 0 {
        candidate.major == target.major
    } else if target.minor > 0 {
        candidate.major == 0 && candidate.minor == target.minor
    } else {
        candidate == target
    }
}

fn comparator_lower_bound(comp: &semver::Comparator) -> Option<semver::Version> {
    match comp.op {
        semver::Op::Exact
        | semver::Op::GreaterEq
        | semver::Op::Tilde
        | semver::Op::Caret
        | semver::Op::Wildcard => Some(semver::Version::new(
            comp.major,
            comp.minor.unwrap_or(0),
            comp.patch.unwrap_or(0),
        )),
        semver::Op::Greater => match (comp.minor, comp.patch) {
            (Some(minor), Some(patch)) => {
                if !comp.pre.is_empty() {
                    Some(semver::Version::new(comp.major, minor, patch))
                } else if let Some(next_patch) = patch.checked_add(1) {
                    Some(semver::Version::new(comp.major, minor, next_patch))
                } else {
                    minor
                        .checked_add(1)
                        .map(|next_minor| semver::Version::new(comp.major, next_minor, 0))
                }
            }
            (Some(minor), None) => minor
                .checked_add(1)
                .map(|next_minor| semver::Version::new(comp.major, next_minor, 0)),
            (None, _) => comp
                .major
                .checked_add(1)
                .map(|next_major| semver::Version::new(next_major, 0, 0)),
        },
        semver::Op::Less | semver::Op::LessEq => Some(semver::Version::new(0, 0, 0)),
        _ => None,
    }
}

/// Returns true when a Cargo version requirement string `req` cannot unify with
/// the platform's compatible NSH series at or above `target_version` (for
/// example `"0.8"`, `"^0.10.1"`, `"~0.10.0"`, `"0.12"`, `"=0.11.0"`, or
/// `"<0.11.1"` against `0.11.1`), while accepting open lower bounds (`">=0.7"`,
/// `"*"`) and same-series requirements at or above `target_version` (such as
/// `"0.11"`, `"^0.11.1"`, `"^0.11.2"`, `"~0.11.2"`, `"=0.11.2"`).
fn version_req_needs_retarget(req: &str, target_version: &semver::Version) -> bool {
    let req = req.trim();
    if req.is_empty() || req == "*" {
        return false;
    }
    let Ok(parsed) = semver::VersionReq::parse(req) else {
        return false;
    };
    if parsed.matches(target_version) {
        return false;
    }
    let mut lower = target_version.clone();
    for comp in &parsed.comparators {
        let Some(bound) = comparator_lower_bound(comp) else {
            let probe = if target_version.major > 0 {
                semver::Version::new(target_version.major, u64::MAX / 2, u64::MAX / 2)
            } else {
                semver::Version::new(0, target_version.minor, u64::MAX / 2)
            };
            return !parsed.matches(&probe);
        };
        if bound > lower {
            lower = bound;
        }
    }
    !(same_compatible_series(&lower, target_version) && parsed.matches(&lower))
}

/// Checks whether a package's Cargo metadata asks for an NSH crate version that
/// does not match `target_version` (including workspace-inherited dependencies).
fn package_needs_retarget(package: &serde_json::Value, target_version: &semver::Version) -> bool {
    package["dependencies"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|dep| {
            if dep["kind"].as_str() == Some("dev") || dep["path"].as_str().is_some() {
                return false;
            }
            let name = dep["name"].as_str().unwrap_or_default();
            RETARGET_NSH_CRATES.contains(&name)
                && dep["req"]
                    .as_str()
                    .is_some_and(|req| version_req_needs_retarget(req, target_version))
        })
}

/// Returns true when a package declares any HarmonyOS platform metadata under
/// `[package.metadata.nsh.harmonyos]` or `[package.metadata.nsh.features.<name>.harmonyos]`.
fn package_has_harmonyos_metadata(package: &serde_json::Value) -> bool {
    let nsh = &package["metadata"]["nsh"];
    if !nsh["harmonyos"].is_null() {
        return true;
    }
    nsh["features"]
        .as_object()
        .is_some_and(|features| features.values().any(|entry| !entry["harmonyos"].is_null()))
}

fn write_toml_value(out: &mut String, val: &serde_json::Value) {
    match val {
        serde_json::Value::Null => out.push_str("\"\""),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => out.push_str(&n.to_string()),
        serde_json::Value::String(s) => out.push_str(&toml_string(s)),
        serde_json::Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                write_toml_value(out, item);
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            out.push('{');
            for (i, (k, v)) in map.iter().enumerate() {
                if i > 0 {
                    out.push_str(", ");
                }
                out.push_str(&toml_key(k));
                out.push_str(" = ");
                write_toml_value(out, v);
            }
            out.push('}');
        }
    }
}

fn write_metadata_section(out: &mut String, metadata: &serde_json::Value) {
    let Some(map) = metadata.as_object() else {
        return;
    };
    if map.is_empty() {
        return;
    }
    out.push_str("\n[package.metadata]\n");
    for (k, v) in map {
        out.push_str(&toml_key(k));
        out.push_str(" = ");
        write_toml_value(out, v);
        out.push('\n');
    }
}

fn package_metadata_json(dir: &Path) -> anyhow::Result<serde_json::Value> {
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let output = std::process::Command::new(&cargo)
        .arg("metadata")
        .arg("--no-deps")
        .arg("--format-version")
        .arg("1")
        .arg("--manifest-path")
        .arg(dir.join("Cargo.toml"))
        .output()
        .with_context(|| format!("running cargo metadata for {}", dir.display()))?;
    if !output.status.success() {
        bail!(
            "cargo metadata failed for {}: {}",
            dir.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let meta: serde_json::Value =
        serde_json::from_slice(&output.stdout).context("parsing cargo metadata output")?;
    let target_manifest =
        fs::canonicalize(dir.join("Cargo.toml")).unwrap_or_else(|_| dir.join("Cargo.toml"));
    let packages = meta["packages"]
        .as_array()
        .context("cargo metadata has no packages")?;
    packages
        .iter()
        .find(|pkg| {
            pkg["manifest_path"].as_str().is_some_and(|p| {
                fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p)) == target_manifest
            })
        })
        .or_else(|| packages.first())
        .cloned()
        .context("cargo metadata returned no package")
}

fn format_retargeted_dep(
    dep: &serde_json::Value,
    target_minor: &str,
    target_version: &semver::Version,
    local_override: Option<&Path>,
) -> String {
    let name = dep["name"].as_str().unwrap_or_default();
    let mut fields = Vec::new();
    if RETARGET_NSH_CRATES.contains(&name)
        && dep["path"].as_str().is_none()
        && dep["req"]
            .as_str()
            .is_none_or(|req| version_req_needs_retarget(req, target_version))
    {
        fields.push(format!("version = {}", toml_string(target_minor)));
    } else if let Some(dir) = local_override {
        fields.push(format!("path = {}", toml_string(&dir.to_string_lossy())));
    } else if let Some(path) = dep["path"].as_str() {
        fields.push(format!("path = {}", toml_string(path)));
    } else if let Some(source) = dep["source"].as_str().and_then(|s| s.strip_prefix("git+")) {
        let (url_part, rev) = source.split_once('#').unwrap_or((source, ""));
        let (url, query) = url_part.split_once('?').unwrap_or((url_part, ""));
        fields.push(format!("git = {}", toml_string(url)));
        let param = |key: &str| {
            query
                .split('&')
                .find_map(|kv| kv.strip_prefix(key)?.strip_prefix('='))
        };
        if let Some(branch) = param("branch") {
            fields.push(format!("branch = {}", toml_string(branch)));
        } else if let Some(tag) = param("tag") {
            fields.push(format!("tag = {}", toml_string(tag)));
        } else if let Some(rev) = param("rev") {
            // A declared `rev = "..."` dependency: cargo metadata reports it
            // in the query, without a `#sha` fragment.
            fields.push(format!("rev = {}", toml_string(rev)));
        } else if !rev.is_empty() {
            fields.push(format!("rev = {}", toml_string(rev)));
        }
    } else {
        if let Some(req) = dep["req"].as_str() {
            fields.push(format!("version = {}", toml_string(req)));
        }
        if let Some(registry) = dep["registry"].as_str() {
            fields.push(format!("registry-index = {}", toml_string(registry)));
        }
    }
    fields.push(format!("package = {}", toml_string(name)));
    if dep["uses_default_features"].as_bool() == Some(false) {
        fields.push("default-features = false".to_owned());
    }
    if dep["optional"].as_bool() == Some(true) {
        fields.push("optional = true".to_owned());
    }
    if let Some(features) = dep["features"].as_array().filter(|f| !f.is_empty()) {
        let list: Vec<String> = features
            .iter()
            .filter_map(|f| f.as_str().map(toml_string))
            .collect();
        fields.push(format!("features = [{}]", list.join(", ")));
    }
    format!("{{ {} }}", fields.join(", "))
}

fn write_retargeted_crate(
    retarget_root: &Path,
    dir: &Path,
    metadata: Option<serde_json::Value>,
    target_minor: &str,
    target_version: &semver::Version,
    visited: &mut BTreeMap<PathBuf, PathBuf>,
) -> anyhow::Result<(String, PathBuf)> {
    let canonical = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if let Some(existing) = visited.get(&canonical) {
        let name = package_version_in(existing)
            .and_then(|_| {
                let text = fs::read_to_string(existing.join("Cargo.toml")).ok()?;
                package_name(&text).map(str::to_owned)
            })
            .unwrap_or_default();
        return Ok((name, existing.clone()));
    }
    let package = match metadata {
        Some(pkg) => pkg,
        None => package_metadata_json(&canonical)?,
    };
    let name = package["name"]
        .as_str()
        .context("retargeted package missing name")?
        .to_owned();
    let out = retarget_root.join(&name);
    visited.insert(canonical.clone(), out.clone());

    let targets = package["targets"]
        .as_array()
        .context("retargeted package missing targets")?;
    let has_kind = |t: &serde_json::Value, kind: &str| {
        t["kind"]
            .as_array()
            .is_some_and(|kinds| kinds.iter().any(|v| v == kind))
    };
    let lib = targets
        .iter()
        .find(|t| {
            ["lib", "rlib", "dylib", "cdylib", "staticlib", "proc-macro"]
                .iter()
                .any(|kind| has_kind(t, kind))
        })
        .with_context(|| format!("retargeted package {name} has no library target"))?;

    let mut text = format!(
        "# Generated by nsh-platform-harmonyos from {}: do not edit.\n\
         [package]\nname = {}\nversion = {}\nedition = {}\n",
        canonical.join("Cargo.toml").display(),
        toml_string(&name),
        toml_string(package["version"].as_str().unwrap_or("0.0.0")),
        toml_string(package["edition"].as_str().unwrap_or("2021")),
    );
    if let Some(links) = package["links"].as_str() {
        text.push_str(&format!("links = {}\n", toml_string(links)));
    }
    match targets.iter().find(|t| has_kind(t, "custom-build")) {
        Some(build) => {
            if let Some(path) = build["src_path"].as_str() {
                text.push_str(&format!("build = {}\n", toml_string(path)));
            }
        }
        None => text.push_str("build = false\n"),
    }
    if let Some(metadata) = package.get("metadata") {
        write_metadata_section(&mut text, metadata);
    }
    let lib_types: Vec<String> = lib["crate_types"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(toml_string))
        .collect();
    text.push_str(&format!(
        "\n[lib]\nname = {}\npath = {}\ncrate-type = [{}]\n\n[features]\n",
        toml_string(lib["name"].as_str().unwrap_or(&name)),
        toml_string(lib["src_path"].as_str().unwrap_or("src/lib.rs")),
        lib_types.join(", "),
    ));
    if let Some(features) = package["features"].as_object() {
        for (feature, enables) in features {
            let list: Vec<String> = enables
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(toml_string))
                .collect();
            text.push_str(&format!("{} = [{}]\n", toml_key(feature), list.join(", ")));
        }
    }
    let mut tables: BTreeMap<String, String> = BTreeMap::new();
    for dep in package["dependencies"].as_array().into_iter().flatten() {
        let kind = dep["kind"].as_str();
        if kind == Some("dev") {
            continue;
        }
        let dep_name = dep["name"].as_str().unwrap_or_default();
        let local_override = if let Some(path) = dep["path"].as_str()
            && !RETARGET_NSH_CRATES.contains(&dep_name)
        {
            let dep_dir = Path::new(path);
            if let Ok(dep_pkg) = package_metadata_json(dep_dir)
                && package_needs_retarget(&dep_pkg, target_version)
            {
                Some(
                    write_retargeted_crate(
                        retarget_root,
                        dep_dir,
                        Some(dep_pkg),
                        target_minor,
                        target_version,
                        visited,
                    )?
                    .1,
                )
            } else {
                None
            }
        } else {
            None
        };
        let base_table = if kind == Some("build") {
            "build-dependencies"
        } else {
            "dependencies"
        };
        let table = match dep["target"].as_str() {
            Some(target) => format!("target.{}.{base_table}", toml_string(target)),
            None => base_table.to_owned(),
        };
        let key = dep["rename"].as_str().unwrap_or(dep_name);
        tables.entry(table).or_default().push_str(&format!(
            "{} = {}\n",
            toml_key(key),
            format_retargeted_dep(dep, target_minor, target_version, local_override.as_deref()),
        ));
    }
    for (table, lines) in tables {
        text.push_str(&format!("\n[{table}]\n{lines}"));
    }
    fs::create_dir_all(&out)?;
    fs::write(out.join("Cargo.toml"), text)?;
    fs::write(
        out.join("nsh-source-dir"),
        canonical.to_string_lossy().as_bytes(),
    )?;
    Ok((name, out))
}

fn retarget_tsx_crates(
    crates: &[LinkedCrate],
    lock_patches: &[PatchEntry],
    workspace: &Path,
    retarget_root: &Path,
) -> anyhow::Result<(
    Vec<LinkedCrate>,
    Vec<PatchEntry>,
    std::collections::BTreeSet<String>,
)> {
    let target_version = target_nsh_version();
    let target_minor = target_nsh_minor();
    let mut visited = BTreeMap::new();
    let mut retargeted_by_pkg: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut local_nsh_patches: BTreeMap<String, PathBuf> = BTreeMap::new();
    let mut dropped_lock_patches: std::collections::BTreeSet<String> =
        std::collections::BTreeSet::new();
    let mut out_crates = Vec::with_capacity(crates.len());

    for krate in crates {
        let mut next = krate.clone();
        let is_nsh_crate = RETARGET_NSH_CRATES.contains(&krate.package.as_str());
        match &krate.source {
            crate::nshm::CrateSource::Path(dir) if is_nsh_crate => {
                let package = package_metadata_json(dir).ok();
                let crate_version = package
                    .as_ref()
                    .and_then(|pkg| pkg["version"].as_str().map(str::to_owned))
                    .or_else(|| package_version_in(dir))
                    .and_then(|v| semver::Version::parse(&v).ok());
                if let Some(ver) = crate_version
                    && ((ver.major, ver.minor) != (target_version.major, target_version.minor)
                        || ver < target_version)
                {
                    // An installed/local NSH crate from a different minor series or below
                    // the minimum NSH crate floor (e.g. `nsh-extra 0.10.0` or `0.11.0`)
                    // cannot unify with the runner's `0.11.1+` backend: resolve it directly
                    // from crates.io and drop any stale lock/workspace patch for the old copy.
                    eprintln!(
                        "warning: replacing local `{}` {} ({}) with crates.io `{target_minor}` to match this platform",
                        krate.package,
                        ver,
                        dir.display(),
                    );
                    next.source = crate::nshm::CrateSource::Registry {
                        version: target_minor.clone(),
                        registry: None,
                    };
                    dropped_lock_patches.insert(krate.package.clone());
                } else if let Some(package) = package
                    && package_needs_retarget(&package, &target_version)
                {
                    let has_ohos_metadata = package_has_harmonyos_metadata(&package);
                    let ws_copy = workspace.join("app-crates").join(&krate.package);
                    let redirected = if !has_ohos_metadata && ws_copy.join("Cargo.toml").is_file() {
                        ws_copy
                    } else {
                        write_retargeted_crate(
                            retarget_root,
                            dir,
                            Some(package),
                            &target_minor,
                            &target_version,
                            &mut visited,
                        )?
                        .1
                    };
                    retargeted_by_pkg.insert(krate.package.clone(), redirected.clone());
                    next.source = crate::nshm::CrateSource::Path(redirected);
                } else if !is_cargo_registry_source(dir) {
                    // Local `0.11.x` NSH crate (such as `nsh-extra`): emit a
                    // matching `[patch.crates-io]` entry so Cargo unifies both
                    // the app's path dependency and `nsh-platform-harmonyos`'s
                    // registry dependency onto a single crate instance.
                    let canonical = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
                    next.source = crate::nshm::CrateSource::Path(canonical.clone());
                    local_nsh_patches.insert(krate.package.clone(), canonical);
                }
            }
            crate::nshm::CrateSource::Registry { version, registry }
                if is_nsh_crate && version_req_needs_retarget(version, &target_version) =>
            {
                next.source = crate::nshm::CrateSource::Registry {
                    version: target_minor.clone(),
                    registry: registry.clone(),
                };
                dropped_lock_patches.insert(krate.package.clone());
            }
            crate::nshm::CrateSource::Path(dir) => {
                if let Ok(package) = package_metadata_json(dir)
                    && package_needs_retarget(&package, &target_version)
                {
                    let has_ohos_metadata = package_has_harmonyos_metadata(&package);
                    let ws_copy = workspace.join("app-crates").join(&krate.package);
                    let redirected = if !has_ohos_metadata && ws_copy.join("Cargo.toml").is_file() {
                        ws_copy
                    } else {
                        write_retargeted_crate(
                            retarget_root,
                            dir,
                            Some(package),
                            &target_minor,
                            &target_version,
                            &mut visited,
                        )?
                        .1
                    };
                    retargeted_by_pkg.insert(krate.package.clone(), redirected.clone());
                    next.source = crate::nshm::CrateSource::Path(redirected);
                }
            }
            _ => {}
        }
        out_crates.push(next);
    }

    let mut out_patches: Vec<PatchEntry> = lock_patches
        .iter()
        .filter(|entry| !dropped_lock_patches.contains(&entry.package))
        .map(|entry| {
            let mut next = entry.clone();
            if let Some(path) = retargeted_by_pkg
                .get(&entry.package)
                .or_else(|| local_nsh_patches.get(&entry.package))
            {
                next.path = path.clone();
            }
            next
        })
        .collect();
    for (pkg, path) in retargeted_by_pkg.iter().chain(local_nsh_patches.iter()) {
        if !out_patches
            .iter()
            .any(|p| p.package == *pkg && p.table == crate::nshm::PatchTable::CratesIo)
        {
            out_patches.push(PatchEntry {
                table: crate::nshm::PatchTable::CratesIo,
                package: pkg.clone(),
                path: path.clone(),
            });
        }
    }
    Ok((out_crates, out_patches, dropped_lock_patches))
}

/// Writes the runner crate in `dir` for `app`.
pub(crate) fn write(
    dir: &Path,
    app: App<'_>,
    plan: &Plan,
    dev: bool,
    extra: ExtraFeatures,
    api: ApiLevel,
) -> anyhow::Result<()> {
    let needs_extra = extra.any_feature();
    let (app_dependency, mut patch, lib) = match app {
        App::Rust(rust_app) => {
            let manifest = fs::read_to_string(rust_app.join("Cargo.toml"))
                .with_context(|| format!("reading {}", rust_app.display()))?;
            let package =
                package_name(&manifest).context("NSH's rust-app crate has no [package] name")?;
            let mut patches = rust_app
                .parent()
                .map(patches_of)
                .unwrap_or_else(|| crate::embedded::NSH_PATCH.to_owned());
            if dev {
                patches =
                    sibling_nsh_patch(&patches, Some(&manifest), Some(rust_app), "nsh-testing");
            }
            if needs_extra {
                if let Some(extra_dir) = extra.extra_local_dir.as_deref() {
                    let mut sections = parse_patch_sections(&patches);
                    insert_patch_line(
                        &mut sections,
                        "[patch.crates-io]",
                        "nsh-extra",
                        format!(
                            "nsh-extra = {{ path = {} }}",
                            toml_string(&extra_dir.to_string_lossy())
                        ),
                    );
                    patches = format_patch_sections(sections);
                }
                patches = sibling_nsh_patch(&patches, Some(&manifest), Some(rust_app), "nsh-extra");
            }
            let call = if !dev && matches!(plan.ui, UiRegistration::RustApp) {
                "backend::app!(rust = nsh_rust_app::app_ui_sets, nsh_rust_app::root);"
            } else {
                "backend::app!(nsh_rust_app::ui_sets, nsh_rust_app::root);"
            };
            (
                format!(
                    "nsh_rust_app = {{ package = {}, path = {} }}\n",
                    toml_string(package),
                    toml_string(&rust_app.to_string_lossy()),
                ),
                patches,
                format!(
                    "// An app written in Rust: its UI sets and its root, which `NshSurface.runApp()` starts.\n\
                     {call}\n"
                ),
            )
        }
        App::TsxWithCrates {
            crates,
            patches: lock_patches,
            workspace,
        } => {
            let retarget_root = dir.join("retargeted");
            let (effective_crates, effective_patches, dropped_patches) =
                retarget_tsx_crates(crates, lock_patches, workspace, &retarget_root)?;
            let mut dependencies = String::new();
            let mut sets = Vec::new();
            for (i, krate) in effective_crates.iter().enumerate() {
                // Renamed, so the runner names each crate without knowing its
                // library's name.
                let alias = format!("app_{i}");
                dependencies.push_str(&krate.dependency_line(&alias));
                sets.push(format!("{alias}::registry"));
            }
            let base_patches = if dropped_patches.is_empty() {
                patches_of(workspace)
            } else {
                let mut sections = parse_patch_sections(&patches_of(workspace));
                for pkg in &dropped_patches {
                    remove_patch_package(&mut sections, "[patch.crates-io]", pkg);
                }
                format_patch_sections(sections)
            };
            let mut patches = merge_patch_entries(&base_patches, &effective_patches);
            if dev {
                patches = sibling_nsh_patch(&patches, None, None, "nsh-testing");
            }
            if needs_extra && !dropped_patches.contains("nsh-extra") {
                if let Some(extra_dir) = extra.extra_local_dir.as_deref() {
                    let mut sections = parse_patch_sections(&patches);
                    insert_patch_line(
                        &mut sections,
                        "[patch.crates-io]",
                        "nsh-extra",
                        format!(
                            "nsh-extra = {{ path = {} }}",
                            toml_string(&extra_dir.to_string_lossy())
                        ),
                    );
                    patches = format_patch_sections(sections);
                }
                patches = sibling_nsh_patch(&patches, None, None, "nsh-extra");
            }
            let call = match (&plan.ui, dev) {
                (UiRegistration::Parts(parts), false) => format!(
                    "backend::app!(parts = [{}], sets = [{}]);",
                    parts.join(", "),
                    sets.join(", ")
                ),
                _ => format!("backend::app!(sets = [{}]);", sets.join(", ")),
            };
            (
                dependencies,
                patches,
                format!(
                    "// A TSX app with Rust crates of its own: its bundle is a raw file of the\n\
                     // HAP (`loadResource`), and it imports the crates' UI sets.\n\
                     {call}\n"
                ),
            )
        }
        App::Tsx => {
            let mut patches = crate::embedded::NSH_PATCH.to_owned();
            if needs_extra {
                patches = sibling_nsh_patch(&patches, None, None, "nsh-extra");
            }
            let call = match (&plan.ui, dev) {
                (UiRegistration::Parts(parts), false) => {
                    format!("backend::app!(parts = [{}]);", parts.join(", "))
                }
                _ => "backend::app!();".to_owned(),
            };
            (
                String::new(),
                patches,
                format!(
                    "// A TSX app: its bundle is a raw file of the HAP (`loadResource`).\n\
                     {call}\n"
                ),
            )
        }
    };
    let mut sections = parse_patch_sections(&patch);
    if !has_patch_package(&sections, "[patch.crates-io]", "cap-primitives") {
        let retarget_root = dir.join("retargeted");
        let staged_cap = match extra.cap_primitives_dir.as_deref() {
            Some(cap_dir) => stage_ohos_cap_primitives(&retarget_root, cap_dir)?,
            None => {
                let existing = retarget_root.join("cap-primitives");
                existing.join("Cargo.toml").is_file().then_some(existing)
            }
        };
        if let Some(staged) = staged_cap {
            insert_patch_line(
                &mut sections,
                "[patch.crates-io]",
                "cap-primitives",
                format!(
                    "cap-primitives = {{ path = {} }}",
                    toml_string(&staged.to_string_lossy())
                ),
            );
            patch = format_patch_sections(sections);
        }
    }
    let override_source = std::env::var_os("NSH_HARMONYOS_SOURCE").map(PathBuf::from);
    let checkout = backend_checkout(
        override_source.as_deref(),
        Path::new(env!("CARGO_MANIFEST_DIR")),
    );
    let (backend_dep, patch) = backend_spec(
        plan,
        dev,
        &extra,
        api,
        checkout.as_deref(),
        override_source.is_some(),
        &patch,
    );
    fs::create_dir_all(dir)?;
    fs::write(
        dir.join("Cargo.toml"),
        format!(
            "# Generated by nsh-platform-harmonyos: do not edit.\n\
             [package]\nname = \"nsh-harmonyos-runner\"\nversion = \"0.0.0\"\nedition = \"2024\"\npublish = false\n\n\
             [lib]\nname = \"nsh_platform_harmonyos\"\npath = \"lib.rs\"\ncrate-type = [\"cdylib\"]\n\n\
             [dependencies]\nbackend = {backend_dep}\n{app_dependency}\n\
             [build-dependencies]\nnapi-build-ohos = \"1.2\"\n\n\
             [profile.release]\nlto = \"fat\"\ncodegen-units = 1\nstrip = true\n\n\
             [profile.dev.package.quickjs-jit-sys]\nopt-level = 3\n\
             [profile.dev.package.taffy]\nopt-level = 3\n\n\
             {patch}\n[workspace]\nresolver = \"3\"\n",
        ),
    )?;
    fs::write(
        dir.join("lib.rs"),
        format!(
            "//! The app's native library for HarmonyOS: NSH's engine and the ArkUI\n\
             //! backend, with the app.\n\n{lib}"
        ),
    )?;
    fs::write(
        dir.join("build.rs"),
        "//! N-API's link setup for OHOS (the unwinder in place of libgcc).\n\n\
         fn main() {\n    napi_build_ohos::setup();\n}\n",
    )?;
    Ok(())
}

/// Extracts a direct `path = "..."` dependency for `crate_name` from a manifest.
fn manifest_crate_path<'a>(manifest: &'a str, crate_name: &str) -> Option<&'a str> {
    if let Some(path) = value(manifest, crate_name, "path") {
        return Some(path);
    }
    let needle = format!("package = \"{crate_name}\"");
    manifest.lines().find_map(|line| {
        if !line.contains(&needle) {
            return None;
        }
        let idx = line.find("path = \"")?;
        let rest = &line[idx + 8..];
        Some(&rest[..rest.find('"')?])
    })
}

/// Optional NSH workspace crates (`nsh-testing`, `nsh-extra`) must use the same
/// core/engine as the app, including when its generated workspace points to a
/// local NSH checkout instead of crates.io.
fn sibling_nsh_patch(
    patches: &str,
    app_manifest: Option<&str>,
    app_dir: Option<&Path>,
    crate_name: &str,
) -> String {
    let prefix = format!("{crate_name} =");
    let mut in_crates_io = false;
    for line in patches.lines() {
        if line.starts_with('[') {
            in_crates_io = line.trim() == "[patch.crates-io]";
        }
        if in_crates_io && line.trim_start().starts_with(&prefix) {
            return patches.to_owned();
        }
    }
    let target_version = target_nsh_version();
    let direct_path = app_manifest
        .and_then(|m| manifest_crate_path(m, crate_name))
        .map(|raw| {
            let path = Path::new(raw);
            let resolved = if path.is_absolute() {
                path.to_path_buf()
            } else if let Some(base) = app_dir {
                base.join(path)
            } else {
                path.to_path_buf()
            };
            fs::canonicalize(&resolved).unwrap_or(resolved)
        })
        .filter(|path| {
            package_version_in(path).is_none_or(|ver| {
                semver::Version::parse(ver.trim()).is_ok_and(|v| {
                    (v.major, v.minor) == (target_version.major, target_version.minor)
                })
            })
        });
    let core = value(patches, "nsh-core", "path")
        .or_else(|| app_manifest.and_then(|m| value(m, "nsh-core", "path")));
    let patch = if let Some(direct) = direct_path {
        format!(
            "{crate_name} = {{ path = {} }}",
            toml_string(&direct.to_string_lossy())
        )
    } else if let Some(core) = core {
        format!(
            "{crate_name} = {{ path = {:?} }}",
            Path::new(core).with_file_name(crate_name)
        )
    } else if let Some(line) = patches
        .lines()
        .find(|line| line.trim_start().starts_with("nsh-core ="))
    {
        line.replacen("nsh-core", crate_name, 1)
    } else if let Some(line) = crate::embedded::NSH_PATCH
        .lines()
        .find(|line| line.starts_with(&prefix))
    {
        line.to_owned()
    } else {
        return patches.to_owned();
    };
    let mut result = String::new();
    let mut inserted = false;
    for line in patches.lines() {
        result.push_str(line);
        result.push('\n');
        if line.trim() == "[patch.crates-io]" {
            result.push_str(&patch);
            result.push('\n');
            inserted = true;
        }
    }
    if !inserted {
        result.push_str(&format!("\n[patch.crates-io]\n{patch}\n"));
    }
    result
}

/// Returns a summary string (`"<version> (<source>)"`) for every `[[package]]`
/// entry named `pkg_name` in a `Cargo.lock` file.
fn packages_in_lock(lock: &str, pkg_name: &str) -> Vec<String> {
    let mut packages = Vec::new();
    let mut in_package = false;
    let mut name: Option<&str> = None;
    let mut version: Option<&str> = None;
    let mut source: Option<&str> = None;

    let flush = |packages: &mut Vec<String>,
                 name: &mut Option<&str>,
                 version: &mut Option<&str>,
                 source: &mut Option<&str>| {
        if name.take() == Some(pkg_name) {
            let ver = version.take().unwrap_or("unknown");
            let src = source.take().unwrap_or("path");
            packages.push(format!("{ver} ({src})"));
        } else {
            *version = None;
            *source = None;
        }
    };

    for line in lock.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            flush(&mut packages, &mut name, &mut version, &mut source);
            let header = line.split('#').next().unwrap_or("").trim();
            in_package = header == "[[package]]";
            continue;
        }
        if !in_package {
            continue;
        }
        if let Some(val) = toml_string_field(line, "name") {
            name = Some(val);
        } else if let Some(val) = toml_string_field(line, "version") {
            version = Some(val);
        } else if let Some(val) = toml_string_field(line, "source") {
            source = Some(val);
        }
    }
    flush(&mut packages, &mut name, &mut version, &mut source);
    packages
}

/// Fails if Cargo resolved more than one copy of `nsh-platform-harmonyos` or
/// `nsh-extra` in the runner's `Cargo.lock`.
///
/// Linking two copies of `nsh-platform-harmonyos` splits `thread_local!` host
/// state (such as `SESSION_BINDER`) and crashes at startup, while linking two
/// copies of `nsh-extra` splits `set_backend` global registries so calls from
/// the app never reach the HarmonyOS host bridge.
fn check_single_backend_in_lock(lock_path: &Path) -> anyhow::Result<()> {
    let lock = match fs::read_to_string(lock_path) {
        Ok(lock) => lock,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => {
            return Err(err).with_context(|| format!("reading {}", lock_path.display()));
        }
    };
    for (pkg_name, impact) in [
        (
            "nsh-platform-harmonyos",
            "Linking multiple copies splits N-API host state and causes a startup crash.",
        ),
        (
            "nsh-extra",
            "Linking multiple copies splits `nsh-extra` backend registrations.",
        ),
    ] {
        let packages = packages_in_lock(&lock, pkg_name);
        if packages.len() > 1 {
            let listed = packages
                .iter()
                .map(|pkg| format!("  - {pkg}"))
                .collect::<Vec<_>>()
                .join("\n");
            bail!(
                "runner resolved {} copies of `{pkg_name}` in {}:\n{listed}\n\
                 {impact}\n\
                 Align your app's `{pkg_name}` version/source with this CLI \
                 (or add a matching `[patch]` entry in your workspace `Cargo.toml`).",
                packages.len(),
                lock_path.display(),
            );
        }
    }
    Ok(())
}

/// Builds the runner in `dir` for `arch` with the NDK; the library's path.
pub(crate) fn build(
    dir: &Path,
    ndk: &Ndk,
    arch: Arch,
    release: bool,
    verbose: bool,
) -> anyhow::Result<PathBuf> {
    let abi = arch.abi();
    let triple = arch.triple();
    println!(
        "• building {LIBRARY} for {abi} (cargo build{})",
        if release { " --release" } else { "" }
    );
    let mut cmd = ndk.cargo(arch);
    cmd.args([
        "build",
        "--target",
        triple,
        "--message-format=json-render-diagnostics",
    ])
    .current_dir(dir);
    if release {
        cmd.arg("--release");
    }
    let library = run_cargo(&mut cmd, abi, triple, verbose)?;
    check_single_backend_in_lock(&dir.join("Cargo.lock"))?;
    Ok(library)
}

const STDERR_TAIL_LIMIT: usize = 64 * 1024;

fn is_cargo_status_line(line: &str) -> bool {
    const VERBS: &[&str] = &[
        "Compiling ",
        "Checking ",
        "Downloading ",
        "Downloaded ",
        "Updating ",
        "Locking ",
        "Blocking ",
        "Packaging ",
        "Building ",
        "Finished ",
        "Fresh ",
    ];
    let trimmed = line.trim_start_matches(' ');
    line.len().saturating_sub(trimmed.len()) >= 2 && VERBS.iter().any(|v| trimmed.starts_with(v))
}

fn push_bounded_tail(tail: &mut std::collections::VecDeque<u8>, bytes: &[u8]) {
    if bytes.len() >= STDERR_TAIL_LIMIT {
        tail.clear();
        tail.extend(&bytes[bytes.len() - STDERR_TAIL_LIMIT..]);
        return;
    }
    let overflow = (tail.len() + bytes.len()).saturating_sub(STDERR_TAIL_LIMIT);
    if overflow > 0 {
        tail.drain(..overflow);
    }
    tail.extend(bytes);
}

fn run_cargo(
    cmd: &mut std::process::Command,
    abi: &str,
    triple: &str,
    verbose: bool,
) -> anyhow::Result<PathBuf> {
    cmd.stdout(Stdio::piped()).stderr(if verbose {
        Stdio::inherit()
    } else {
        Stdio::piped()
    });
    let mut child = cmd.spawn().context("running cargo")?;
    let stdout = match child.stdout.take().context("cargo's output") {
        Ok(stdout) => stdout,
        Err(err) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
    };
    let stderr_reader = child.stderr.take().map(|stderr| {
        std::thread::spawn(move || -> std::collections::VecDeque<u8> {
            use std::io::Write as _;
            let mut tail = std::collections::VecDeque::with_capacity(8192);
            let mut reader = std::io::BufReader::new(stderr);
            let mut buf = Vec::with_capacity(512);
            let mut in_warning = false;
            loop {
                buf.clear();
                match reader.read_until(b'\n', &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        push_bounded_tail(&mut tail, &buf);
                        let text = String::from_utf8_lossy(&buf);
                        if text.starts_with("warning") {
                            in_warning = true;
                        } else if text.starts_with("error")
                            || is_cargo_status_line(&text)
                            || (in_warning && !text.starts_with(' ') && !text.trim().is_empty())
                        {
                            in_warning = false;
                        }
                        if in_warning {
                            let _ = std::io::stderr().write_all(&buf);
                        }
                    }
                }
            }
            tail
        })
    });

    let mut library = None;
    let mut stdout_error = None;
    for line in std::io::BufReader::new(stdout).lines() {
        let line = match line {
            Ok(line) => line,
            Err(err) => {
                stdout_error = Some(err);
                break;
            }
        };
        let Ok(message) = serde_json::from_str::<serde_json::Value>(&line) else {
            continue;
        };
        if message["reason"] == "compiler-artifact"
            && message["target"]["name"] == "nsh_platform_harmonyos"
            && message["target"]["kind"]
                .as_array()
                .is_some_and(|kinds| kinds.iter().any(|k| k == "cdylib"))
        {
            library = message["filenames"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|f| f.as_str())
                .find(|f| f.ends_with(".so"))
                .map(PathBuf::from);
        }
    }

    if let Some(err) = stdout_error {
        let _ = child.kill();
        let _ = child.wait();
        if let Some(handle) = stderr_reader {
            let _ = handle.join();
        }
        return Err(err).context("reading cargo output");
    }

    let status = child.wait().context("waiting for cargo")?;
    let stderr_tail = stderr_reader
        .and_then(|handle| handle.join().ok())
        .map(|mut d| String::from_utf8_lossy(d.make_contiguous()).into_owned())
        .unwrap_or_default();

    if !status.success() {
        bail!(
            "the native library did not build for {abi} (exit {status}; rustup target add {triple}?)\n{stderr_tail}"
        );
    }
    library.with_context(|| {
        if stderr_tail.trim().is_empty() {
            "cargo built no .so".to_string()
        } else {
            format!("cargo built no .so\n{stderr_tail}")
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUST_APP: &str = "[package]\nname = \"counter-rust-app\"\nversion = \"0.0.0\"\n\n\
        [dependencies]\nnsh-core = { path = \"/src/nsh/crates/nsh-core\" }\n";

    #[test]
    fn takes_the_generated_workspace_s_patches() {
        let workspace = "[workspace]\nmembers = []\n\n[profile.web]\nopt-level = \"z\"\n\n\
            [patch.crates-io]\nnsh-core = { path = \"/c/crates/nsh-core\" }\n";
        let patches = workspace_patches(workspace);
        assert!(patches.starts_with("[patch.crates-io]\n"), "{patches}");
        assert!(!patches.contains("opt-level"));
    }

    #[test]
    fn the_runner_links_the_app_and_the_backend() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-runner-{}", std::process::id()));
        let app = dir.join("rust-app");
        fs::create_dir_all(&app).unwrap();
        fs::write(app.join("Cargo.toml"), RUST_APP).unwrap();
        fs::write(
            dir.join("Cargo.toml"),
            "[workspace]\n[patch.crates-io]\nnsh-core = { path = \"/src/nsh/crates/nsh-core\" }\n",
        )
        .unwrap();
        let rust_plan = Plan::for_rust_app(None, &[]);
        write(
            &dir.join("runner"),
            App::Rust(&app),
            &rust_plan,
            false,
            ExtraFeatures::default(),
            ApiLevel::Api20,
        )
        .unwrap();
        let manifest = fs::read_to_string(dir.join("runner").join("Cargo.toml")).unwrap();
        assert!(manifest.contains("nsh_rust_app = { package = \"counter-rust-app\", path = "));
        assert!(manifest.contains("[lib]\nname = \"nsh_platform_harmonyos\""));
        assert!(manifest.contains("crate-type = [\"cdylib\"]"));
        assert!(manifest.contains("nsh-core = { path = \"/src/nsh/crates/nsh-core\" }"));
        assert!(!manifest.contains("features ="), "{manifest}");
        let lib = fs::read_to_string(dir.join("runner").join("lib.rs")).unwrap();
        assert!(
            lib.contains("backend::app!(rust = nsh_rust_app::app_ui_sets, nsh_rust_app::root)")
        );

        write(
            &dir.join("runner-dev"),
            App::Rust(&app),
            &rust_plan,
            true,
            ExtraFeatures {
                speech: true,
                location: true,
                camera: true,
                photos: true,
                push: true,
                share: false,
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let dev_manifest = fs::read_to_string(dir.join("runner-dev").join("Cargo.toml")).unwrap();
        assert!(dev_manifest.contains(
            "features = [\"backend\", \"dev\", \"speech\", \"location\", \"camera\", \"photos\", \"push\"]"
        ));
        let dev_lib = fs::read_to_string(dir.join("runner-dev").join("lib.rs")).unwrap();
        assert!(dev_lib.contains("backend::app!(nsh_rust_app::ui_sets, nsh_rust_app::root)"));
        let expected_testing = format!(
            "nsh-testing = {{ path = {:?} }}",
            Path::new("/src/nsh/crates/nsh-core").with_file_name("nsh-testing")
        );
        assert!(dev_manifest.contains(&expected_testing), "{dev_manifest}");
        let expected_extra = format!(
            "nsh-extra = {{ path = {:?} }}",
            Path::new("/src/nsh/crates/nsh-core").with_file_name("nsh-extra")
        );
        assert!(dev_manifest.contains(&expected_extra), "{dev_manifest}");

        write(
            &dir.join("runner-share"),
            App::Rust(&app),
            &rust_plan,
            false,
            ExtraFeatures {
                speech: false,
                share: true,
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let share_manifest =
            fs::read_to_string(dir.join("runner-share").join("Cargo.toml")).unwrap();
        assert!(
            share_manifest.contains("features = [\"share\"]"),
            "{share_manifest}"
        );
        assert!(!share_manifest.contains("\"speech\""), "{share_manifest}");
        assert!(share_manifest.contains(&expected_extra), "{share_manifest}");

        let keep_share_plan = Plan::for_rust_app(None, &["share".into()]);
        write(
            &dir.join("runner-keep-share-pass1"),
            App::Rust(&app),
            &keep_share_plan,
            false,
            ExtraFeatures::default(),
            ApiLevel::Api20,
        )
        .unwrap();
        let keep_share_pass1 =
            fs::read_to_string(dir.join("runner-keep-share-pass1").join("Cargo.toml")).unwrap();
        assert!(
            !keep_share_pass1.contains("\"share\""),
            "Pass 1 must not pull crates.io nsh-extra before ModuleMeta discovers local path:\n{keep_share_pass1}"
        );
        write(
            &dir.join("runner-keep-share"),
            App::Rust(&app),
            &keep_share_plan,
            false,
            ExtraFeatures {
                share: true,
                ..ExtraFeatures::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let keep_share_manifest =
            fs::read_to_string(dir.join("runner-keep-share").join("Cargo.toml")).unwrap();
        assert!(
            keep_share_manifest.contains("features = [\"share\"]"),
            "{keep_share_manifest}"
        );
        assert!(
            !keep_share_manifest.contains("\"speech\""),
            "{keep_share_manifest}"
        );
        assert!(
            keep_share_manifest.contains(&expected_extra),
            "{keep_share_manifest}"
        );

        write(
            &dir.join("runner-both-extra"),
            App::Rust(&app),
            &rust_plan,
            false,
            ExtraFeatures {
                speech: true,
                share: true,
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let both_manifest =
            fs::read_to_string(dir.join("runner-both-extra").join("Cargo.toml")).unwrap();
        assert!(
            both_manifest.contains("features = [\"speech\", \"share\"]"),
            "{both_manifest}"
        );
        assert_eq!(both_manifest.matches("nsh-extra =").count(), 1);

        let full = Plan::full();
        write(
            &dir.join("tsx"),
            App::Tsx,
            &full,
            true,
            ExtraFeatures::default(),
            ApiLevel::Api23,
        )
        .unwrap();
        let tsx_manifest = fs::read_to_string(dir.join("tsx").join("Cargo.toml")).unwrap();
        assert!(tsx_manifest.contains("features = [\"backend\", \"dev\", \"api-23\"]"));
        let lib = fs::read_to_string(dir.join("tsx").join("lib.rs")).unwrap();
        assert!(lib.contains("backend::app!();"));

        write(
            &dir.join("tsx-api26"),
            App::Tsx,
            &full,
            false,
            ExtraFeatures::default(),
            ApiLevel::Api26,
        )
        .unwrap();
        let api26_manifest = fs::read_to_string(dir.join("tsx-api26").join("Cargo.toml")).unwrap();
        assert!(api26_manifest.contains("features = [\"backend\", \"api-26\"]"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_tsx_app_s_runner_links_its_crates_ui_sets() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-crates-{}", std::process::id()));
        let (one, two, ws) = (
            dir.join("native"),
            dir.join("charts"),
            join_all(&dir, [".nsh", "rust"]),
        );
        fs::create_dir_all(&one).unwrap();
        fs::write(
            one.join("Cargo.toml"),
            "[package]\nname = \"app-native\"\nversion = \"0.1.0\"\n\n[lib]\nname = \"other\"\n",
        )
        .unwrap();
        fs::create_dir_all(&two).unwrap();
        fs::write(
            two.join("Cargo.toml"),
            "[lib]\nname = \"other\"\n\n[package]\n  name = \"app-charts\"\nversion = \"0.1.0\"\n",
        )
        .unwrap();
        fs::create_dir_all(&ws).unwrap();
        fs::write(
            ws.join("Cargo.toml"),
            "[workspace]\n[patch.crates-io]\nnsh-core = { path = \"/src/nsh/crates/nsh-core\" }\n",
        )
        .unwrap();
        let mut two_linked = LinkedCrate::path("app-charts".into(), two.clone());
        two_linked.features = vec!["camera".into()];
        let crates = [
            LinkedCrate::path("app-native".into(), one.clone()),
            two_linked,
        ];
        let lock_patches = [
            PatchEntry {
                table: crate::nshm::PatchTable::CratesIo,
                package: "app-charts".into(),
                path: two.clone(),
            },
            PatchEntry {
                table: crate::nshm::PatchTable::Git("https://github.com/acme/ui".into()),
                package: "acme-ui".into(),
                path: one.clone(),
            },
        ];
        let full = Plan::full();
        write(
            &dir.join("runner"),
            App::TsxWithCrates {
                crates: &crates,
                patches: &lock_patches,
                workspace: &ws,
            },
            &full,
            false,
            ExtraFeatures::default(),
            ApiLevel::Api20,
        )
        .unwrap();
        let manifest = fs::read_to_string(dir.join("runner").join("Cargo.toml")).unwrap();
        assert!(
            manifest.contains(&format!(
                "app_0 = {{ package = \"app-native\", path = {:?} }}",
                one.to_string_lossy()
            )),
            "{manifest}"
        );
        assert!(
            manifest.contains(&format!(
                "app_1 = {{ package = \"app-charts\", path = {:?}, features = [\"camera\"] }}",
                two.to_string_lossy()
            )),
            "{manifest}"
        );
        assert!(
            manifest.contains("nsh-core = { path = \"/src/nsh/crates/nsh-core\" }"),
            "{manifest}"
        );
        // Existing [patch.crates-io] is extended in place without duplicating the header.
        assert_eq!(
            manifest.matches("[patch.crates-io]").count(),
            1,
            "{manifest}"
        );
        assert!(
            manifest.contains(&format!(
                "app-charts = {{ path = {:?} }}",
                two.to_string_lossy()
            )),
            "{manifest}"
        );
        assert!(
            manifest.contains("[patch.\"https://github.com/acme/ui\"]"),
            "{manifest}"
        );
        assert!(!manifest.contains("features = [\"backend\", \"dev\"]"));
        let lib = fs::read_to_string(dir.join("runner").join("lib.rs")).unwrap();
        assert!(
            lib.contains("backend::app!(sets = [app_0::registry, app_1::registry]);"),
            "{lib}"
        );

        write(
            &dir.join("runner-dev"),
            App::TsxWithCrates {
                crates: &crates,
                patches: &lock_patches,
                workspace: &ws,
            },
            &full,
            true,
            ExtraFeatures::default(),
            ApiLevel::Api20,
        )
        .unwrap();
        let dev_manifest = fs::read_to_string(dir.join("runner-dev").join("Cargo.toml")).unwrap();
        assert!(dev_manifest.contains("features = [\"backend\", \"dev\"]"));
        let expected_testing = format!(
            "nsh-testing = {{ path = {:?} }}",
            Path::new("/src/nsh/crates/nsh-core").with_file_name("nsh-testing")
        );
        assert!(dev_manifest.contains(&expected_testing), "{dev_manifest}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn dev_runners_inherit_backend_pins_without_app_patches() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-released-{}", std::process::id()));
        let app = dir.join("rust-app");
        fs::create_dir_all(&app).unwrap();
        fs::write(
            app.join("Cargo.toml"),
            "[package]\nname = \"counter-rust-app\"\nversion = \"0.0.0\"\n\n\
             [dependencies]\nnsh-core = \"0.7\"\n",
        )
        .unwrap();
        fs::write(
            dir.join("Cargo.toml"),
            "[workspace]\nmembers = [\"rust-app\"]\n",
        )
        .unwrap();
        write(
            &dir.join("runner-dev"),
            App::Rust(&app),
            &Plan::for_rust_app(None, &[]),
            true,
            ExtraFeatures::default(),
            ApiLevel::Api20,
        )
        .unwrap();
        let dev_manifest = fs::read_to_string(dir.join("runner-dev").join("Cargo.toml")).unwrap();
        assert!(dev_manifest.contains("features = [\"backend\", \"dev\"]"));
        let expected_patches = workspace_patches(&dev_manifest);
        for line in crate::embedded::NSH_PATCH.lines() {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                assert!(
                    expected_patches.contains(trimmed),
                    "missing NSH_PATCH line `{trimmed}` in:\n{dev_manifest}",
                );
            }
        }
        assert!(
            expected_patches.contains("nsh-platform-harmonyos = { path = "),
            "expected local checkout patch in:\n{dev_manifest}",
        );
        if crate::embedded::NSH_PATCH.contains("git = \"https://github.com/longbridge/nsh\"") {
            assert!(
                crate::embedded::NSH_PATCH.contains("rev = \""),
                "expected locked rev in NSH_PATCH:\n{}",
                crate::embedded::NSH_PATCH
            );
            assert!(
                !crate::embedded::NSH_PATCH.contains("branch = \"main\""),
                "unpinned branch in NSH_PATCH:\n{}",
                crate::embedded::NSH_PATCH
            );
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn run_cargo_drains_large_stderr_without_deadlock_and_extracts_cdylib() {
        let mut cmd = std::process::Command::new("python3");
        cmd.arg("-c").arg(
            r#"import sys
line = "   Compiling dep v0.1.0\n" * 4096
for _ in range(16):
    sys.stderr.write(line)
    sys.stderr.flush()
    sys.stdout.write('{"reason":"build-script-executed"}\n')
    sys.stdout.flush()
sys.stdout.write('{"reason":"compiler-artifact","target":{"name":"nsh_platform_harmonyos","kind":["cdylib"]},"filenames":["/tmp/out/libnsh_platform_harmonyos.so"]}\n')
sys.stdout.flush()
"#,
        );
        let so = run_cargo(&mut cmd, "arm64-v8a", "aarch64-unknown-linux-ohos", false).unwrap();
        assert_eq!(so, PathBuf::from("/tmp/out/libnsh_platform_harmonyos.so"));
    }

    #[cfg(unix)]
    #[test]
    fn run_cargo_preserves_failure_diagnostics_with_bounded_stderr() {
        let mut cmd = std::process::Command::new("python3");
        cmd.arg("-c").arg(
            r#"import sys
sys.stderr.write("   Compiling big v0.1.0\n" * 8000)
sys.stderr.write("error[E0425]: cannot find value `missing_sym` in this scope\n --> src/lib.rs:42:9\n")
sys.stderr.flush()
sys.exit(101)
"#,
        );
        let err = run_cargo(&mut cmd, "arm64-v8a", "aarch64-unknown-linux-ohos", false)
            .unwrap_err()
            .to_string();
        assert!(err.contains("error[E0425]"), "{err}");
        assert!(err.contains("src/lib.rs:42:9"), "{err}");
        assert!(err.len() <= STDERR_TAIL_LIMIT + 512, "len={}", err.len());
    }

    #[test]
    fn preserves_backend_nsh_pins_when_workspace_only_patches_third_party_crates() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-patch-merge-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let ws = dir.join("ws");
        fs::create_dir_all(&ws).unwrap();
        fs::write(
            ws.join("Cargo.toml"),
            "[workspace]\n[patch.\"https://github.com/acme/kit\"]\nacme-kit = { path = \"/tmp/kit\" }\n",
        )
        .unwrap();
        let merged = patches_of(&ws);
        assert!(
            merged.contains("[patch.\"https://github.com/acme/kit\"]"),
            "{merged}"
        );
        assert!(
            merged.contains("acme-kit = { path = \"/tmp/kit\" }"),
            "{merged}"
        );
        if crate::embedded::NSH_PATCH.contains("nsh-core =") {
            assert!(merged.contains("nsh-core ="), "{merged}");
        }
        assert_eq!(toml_string("/tmp/项目/a\"b"), r#""/tmp/项目/a\"b""#);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn ignores_cargo_registry_cache_as_local_backend_checkout() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-reg-check-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        // Simulated `.cargo/registry/src/...` checkout (even without `.cargo-ok`).
        let registry_by_path = join_all(
            &dir,
            [
                ".cargo",
                "registry",
                "src",
                "index.crates.io-1949cf8c6b5b557f",
                "nsh-platform-harmonyos-0.8.0",
            ],
        );
        fs::create_dir_all(registry_by_path.join("src")).unwrap();
        fs::write(registry_by_path.join("src/lib.rs"), "").unwrap();
        assert!(is_cargo_registry_source(&registry_by_path));
        assert_eq!(backend_checkout(None, &registry_by_path), None);

        // Simulated custom CARGO_HOME unpacked crate carrying `.cargo-ok`.
        let registry_by_sentinel = dir.join("custom-cache/nsh-platform-harmonyos-0.8.0");
        fs::create_dir_all(registry_by_sentinel.join("src")).unwrap();
        fs::write(registry_by_sentinel.join("src/lib.rs"), "").unwrap();
        fs::write(registry_by_sentinel.join(".cargo-ok"), r#"{"v":1}"#).unwrap();
        assert!(is_cargo_registry_source(&registry_by_sentinel));
        assert_eq!(backend_checkout(None, &registry_by_sentinel), None);

        // Real local checkout is accepted, and an explicit non-existent override forces crates.io.
        let local = dir.join("checkout");
        fs::create_dir_all(local.join("src")).unwrap();
        fs::write(local.join("src/lib.rs"), "").unwrap();
        fs::write(
            local.join("Cargo.toml"),
            "[package]\nname = \"nsh-platform-harmonyos\"\nversion = \"0.8.0\"\n",
        )
        .unwrap();
        assert!(!is_cargo_registry_source(&local));
        assert_eq!(backend_checkout(None, &local), Some(local.clone()));
        assert_eq!(
            backend_checkout(Some(&dir.join("nonexistent")), &local),
            None
        );

        // Without a checkout, backend uses crates.io version only with no self-patch.
        let (dep_crates, patch_crates) = backend_spec(
            &Plan::full(),
            false,
            &ExtraFeatures::default(),
            ApiLevel::Api20,
            None,
            false,
            "",
        );
        assert!(
            dep_crates.contains(&format!("version = \"={}\"", env!("CARGO_PKG_VERSION"))),
            "{dep_crates}"
        );
        assert!(!dep_crates.contains("path ="), "{dep_crates}");
        assert!(
            !patch_crates.contains("nsh-platform-harmonyos"),
            "{patch_crates}"
        );

        // With a local checkout, backend still uses `version = "=..."` and redirects via
        // `[patch.crates-io]` so app crates depending on crates.io share one crate instance.
        let (dep_local, patch_local) = backend_spec(
            &Plan::full(),
            false,
            &ExtraFeatures::default(),
            ApiLevel::Api20,
            Some(&local),
            false,
            "[patch.crates-io]\nnsh-core = { path = \"/src/nsh/crates/nsh-core\" }\n",
        );
        assert!(dep_local.contains("version = \"=0.8.0\""), "{dep_local}");
        assert!(!dep_local.contains("path ="), "{dep_local}");
        assert_eq!(
            patch_local.matches("[patch.crates-io]").count(),
            1,
            "{patch_local}"
        );
        assert!(
            patch_local.contains(&format!(
                "nsh-platform-harmonyos = {{ path = {} }}",
                toml_string(&local.to_string_lossy())
            )),
            "{patch_local}"
        );

        // An existing workspace `[patch.crates-io]` for `nsh-platform-harmonyos` is preserved
        // unless `NSH_HARMONYOS_SOURCE` explicitly overrides it.
        let fork = dir.join("fork");
        fs::create_dir_all(fork.join("src")).unwrap();
        fs::write(fork.join("src/lib.rs"), "").unwrap();
        fs::write(
            fork.join("Cargo.toml"),
            "[package]\nname = \"nsh-platform-harmonyos\"\nversion = \"0.8.1\"\n",
        )
        .unwrap();
        let existing_patch = format!(
            "[patch.crates-io]\nnsh-platform-harmonyos = {{ path = {} }}\n",
            toml_string(&fork.to_string_lossy())
        );
        let (dep_keep, patch_keep) = backend_spec(
            &Plan::full(),
            false,
            &ExtraFeatures::default(),
            ApiLevel::Api20,
            Some(&local),
            false,
            &existing_patch,
        );
        assert!(dep_keep.contains("version = \"=0.8.1\""), "{dep_keep}");
        assert!(
            patch_keep.contains(&toml_string(&fork.to_string_lossy())),
            "{patch_keep}"
        );

        let (dep_override, patch_override) = backend_spec(
            &Plan::full(),
            false,
            &ExtraFeatures::default(),
            ApiLevel::Api20,
            Some(&local),
            true,
            &existing_patch,
        );
        assert!(
            dep_override.contains("version = \"=0.8.0\""),
            "{dep_override}"
        );
        assert!(
            patch_override.contains(&toml_string(&local.to_string_lossy())),
            "{patch_override}"
        );
        assert!(
            !patch_override.contains(&toml_string(&fork.to_string_lossy())),
            "{patch_override}"
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn package_version_in_resolves_workspace_package_version() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-ws-ver-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);

        // Same-file `[workspace.package]` inheritance.
        let single = dir.join("single");
        fs::create_dir_all(&single).unwrap();
        fs::write(
            single.join("Cargo.toml"),
            "[package]\nname = \"nsh-platform-harmonyos\"\nversion.workspace = true\n\n\
             [workspace]\n[workspace.package]\nversion = \"0.9.0\"\n",
        )
        .unwrap();
        assert_eq!(package_version_in(&single).as_deref(), Some("0.9.0"));

        // Member crate inheriting from an ancestor virtual workspace manifest.
        let virtual_ws = dir.join("virtual-ws");
        let member = join_all(&virtual_ws, ["crates", "harmonyos"]);
        fs::create_dir_all(&member).unwrap();
        fs::write(
            virtual_ws.join("Cargo.toml"),
            "[workspace]\nmembers = [\"crates/harmonyos\"]\n\n\
             [workspace.package]\nversion = \"0.9.1\"\n",
        )
        .unwrap();
        fs::write(
            member.join("Cargo.toml"),
            "[package]\nname = \"nsh-platform-harmonyos\"\nversion = { workspace = true }\n",
        )
        .unwrap();
        assert_eq!(package_version_in(&member).as_deref(), Some("0.9.1"));

        // An enclosing `[workspace]` without `[workspace.package] version` stops the climb.
        let inner_ws = virtual_ws.join("isolated");
        let inner_member = inner_ws.join("pkg");
        fs::create_dir_all(&inner_member).unwrap();
        fs::write(
            inner_ws.join("Cargo.toml"),
            "[workspace]\nmembers = [\"pkg\"]\n",
        )
        .unwrap();
        fs::write(
            inner_member.join("Cargo.toml"),
            "[package]\nname = \"nsh-platform-harmonyos\"\nversion.workspace = true\n",
        )
        .unwrap();
        assert_eq!(package_version_in(&inner_member), None);

        // `version.workspace = false` does not inherit.
        let disabled = virtual_ws.join("disabled");
        fs::create_dir_all(&disabled).unwrap();
        fs::write(
            disabled.join("Cargo.toml"),
            "[package]\nname = \"nsh-platform-harmonyos\"\nversion.workspace = false\n",
        )
        .unwrap();
        assert_eq!(package_version_in(&disabled), None);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn check_single_backend_in_lock_rejects_duplicate_backend_crates() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-lock-guard-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("Cargo.lock");

        // Missing lockfile is allowed.
        check_single_backend_in_lock(&lock_path).unwrap();

        // Single crates.io backend (even with `[[patch.unused]]` and dependency refs) passes.
        fs::write(
            &lock_path,
            r#"version = 4

[[package]]
name = "nsh-harmonyos-runner"
version = "0.0.0"
dependencies = [
 "nsh-platform-harmonyos",
]

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[patch.unused]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
"#,
        )
        .unwrap();
        check_single_backend_in_lock(&lock_path).unwrap();

        // Single local path backend passes.
        fs::write(
            &lock_path,
            r#"version = 4

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
"#,
        )
        .unwrap();
        check_single_backend_in_lock(&lock_path).unwrap();

        // Duplicate registry + path copies fail loudly with both entries listed.
        fs::write(
            &lock_path,
            r#"version = 4

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
"#,
        )
        .unwrap();
        let err = check_single_backend_in_lock(&lock_path)
            .unwrap_err()
            .to_string();
        assert!(err.contains("2 copies"), "{err}");
        assert!(err.contains("0.8.0 (path)"), "{err}");
        assert!(
            err.contains("0.8.0 (registry+https://github.com/rust-lang/crates.io-index)"),
            "{err}"
        );

        // Semver mismatch (0.7.0 + 0.8.0) fails loudly.
        fs::write(
            &lock_path,
            r#"version = 4

[[package]]
name = "nsh-platform-harmonyos"
version = "0.7.0"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
"#,
        )
        .unwrap();
        let err = check_single_backend_in_lock(&lock_path)
            .unwrap_err()
            .to_string();
        assert!(err.contains("0.7.0 (registry+"), "{err}");
        assert!(err.contains("0.8.0 (registry+"), "{err}");

        // Direct git dependency + crates.io dependency fails loudly.
        fs::write(
            &lock_path,
            r#"version = 4

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
source = "git+https://github.com/huacnlee/nsh-platform-harmonyos#abc123"

[[package]]
name = "nsh-platform-harmonyos"
version = "0.8.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
"#,
        )
        .unwrap();
        let err = check_single_backend_in_lock(&lock_path)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("0.8.0 (git+https://github.com/huacnlee/nsh-platform-harmonyos#abc123)"),
            "{err}"
        );
        assert!(err.contains("0.8.0 (registry+"), "{err}");

        // Duplicate `nsh-extra` (local path + crates.io) also fails loudly.
        fs::write(
            &lock_path,
            r#"version = 4

[[package]]
name = "nsh-platform-harmonyos"
version = "0.11.0"

[[package]]
name = "nsh-extra"
version = "0.11.0"

[[package]]
name = "nsh-extra"
version = "0.11.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
"#,
        )
        .unwrap();
        let err = check_single_backend_in_lock(&lock_path)
            .unwrap_err()
            .to_string();
        assert!(err.contains("2 copies of `nsh-extra`"), "{err}");
        assert!(err.contains("0.11.0 (path)"), "{err}");
        assert!(err.contains("0.11.0 (registry+"), "{err}");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn target_nsh_version_enforces_0_11_1_floor_and_same_series_retargeting() {
        let floor = target_nsh_version();
        assert!(floor >= semver::Version::new(0, 11, 1), "got {floor}");

        let target = semver::Version::new(0, 11, 1);
        for compatible in [
            "*",
            "",
            ">=0.7",
            "0.11",
            "^0.11.0",
            "^0.11.1",
            "0.11.1",
            "^0.11.2",
            "~0.11.1",
            "~0.11.2",
            "=0.11.1",
            "=0.11.2",
            ">=0.11.1, <0.11.5",
            ">0.11.1, <0.11.4",
            ">=0.11.2, <=0.11.5",
        ] {
            assert!(
                !version_req_needs_retarget(compatible, &target),
                "expected `{compatible}` to be compatible with {target}"
            );
        }
        for incompatible in [
            "0.8",
            "0.10",
            "^0.10.1",
            "~0.10.0",
            "0.12",
            "^0.12.0",
            "=0.11.0",
            "<0.11.1",
            ">=0.11.0, <0.11.1",
            ">0.11",
            ">0.11.1, <0.11.2",
            "<=0.11.0",
        ] {
            assert!(
                version_req_needs_retarget(incompatible, &target),
                "expected `{incompatible}` to require retargeting against {target}"
            );
        }

        let major_target = semver::Version::new(1, 2, 3);
        for compatible in [
            "*",
            "",
            ">=0.9",
            "1",
            "^1.0.0",
            "^1.2.3",
            "^1.3.0",
            "~1.2.3",
            "~1.2.4",
            "~1.3.0",
            "=1.2.3",
            "=1.5.0",
            ">=1.2.3, <1.4.0",
            ">1.2, <2.0",
        ] {
            assert!(
                !version_req_needs_retarget(compatible, &major_target),
                "expected `{compatible}` to be compatible with {major_target}"
            );
        }
        for incompatible in [
            "0.11",
            "^2.0.0",
            "2",
            "=1.2.2",
            "<1.2.3",
            ">=1.0.0, <1.2.3",
            "~1.1.0",
        ] {
            assert!(
                version_req_needs_retarget(incompatible, &major_target),
                "expected `{incompatible}` to require retargeting against {major_target}"
            );
        }
    }

    #[test]
    fn earlier_nsh_requirement_is_detected_and_retargeted_with_metadata_preserved() {
        let target = target_nsh_version();
        assert!(version_req_needs_retarget("0.10", &target));
        assert!(version_req_needs_retarget("^0.7.2", &target));
        assert!(version_req_needs_retarget("~0.10.1", &target));
        assert!(!version_req_needs_retarget("0.11", &target));
        assert!(!version_req_needs_retarget("^0.11.0", &target));
        assert!(!version_req_needs_retarget(">=0.7", &target));
        assert!(!version_req_needs_retarget("*", &target));

        assert!(package_needs_retarget(
            &serde_json::json!({
                "dependencies": [{ "name": "nsh-core", "req": "^0.10", "kind": null, "path": null }]
            }),
            &target,
        ));
        assert!(!package_needs_retarget(
            &serde_json::json!({
                "dependencies": [{ "name": "nsh-core", "req": "^0.10", "kind": null, "path": "/local/nsh-core" }]
            }),
            &target,
        ));
        assert!(!package_needs_retarget(
            &serde_json::json!({
                "dependencies": [{ "name": "nsh-core", "req": "^0.11", "kind": null, "path": null }]
            }),
            &target,
        ));

        let old_manifest = r#"
[package]
name = "acme-icon"
version = "0.2.2"
edition = "2024"

[package.metadata.nsh.harmonyos]
permissions = [{ name = "ohos.permission.CAMERA" }]

[dependencies]
nsh-core = "0.10"
serde = "1"
"#;

        let root = std::env::temp_dir().join(format!(
            "nsh-harmonyos-retarget-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let crate_dir = root.join("acme-icon");
        let retarget_root = root.join("retargeted");
        let ws_dir = root.join("ws");
        fs::create_dir_all(crate_dir.join("src")).unwrap();
        fs::write(crate_dir.join("Cargo.toml"), old_manifest).unwrap();
        fs::write(crate_dir.join("src/lib.rs"), "pub fn ping() {}\n").unwrap();

        let crates = vec![LinkedCrate::path("acme-icon".into(), crate_dir.clone())];
        let lock_patches = vec![PatchEntry {
            table: crate::nshm::PatchTable::CratesIo,
            package: "acme-icon".into(),
            path: crate_dir.clone(),
        }];
        let (retargeted_crates, retargeted_patches, dropped) =
            retarget_tsx_crates(&crates, &lock_patches, &ws_dir, &retarget_root).unwrap();
        assert!(dropped.is_empty());

        let expected_dir = retarget_root.join("acme-icon");
        assert_eq!(
            retargeted_crates[0].source,
            crate::nshm::CrateSource::Path(expected_dir.clone())
        );
        assert_eq!(retargeted_patches.len(), 1);
        assert_eq!(retargeted_patches[0].path, expected_dir);

        let generated = fs::read_to_string(expected_dir.join("Cargo.toml")).unwrap();
        assert!(
            generated.contains("version = \"0.11\", package = \"nsh-core\""),
            "generated:\n{generated}"
        );
        assert!(
            generated.contains("[package.metadata]"),
            "metadata missing:\n{generated}"
        );
        assert!(
            generated.contains("ohos.permission.CAMERA"),
            "harmonyos metadata missing:\n{generated}"
        );
        let src_dir = fs::read_to_string(expected_dir.join("nsh-source-dir")).unwrap();
        assert_eq!(
            PathBuf::from(src_dir),
            fs::canonicalize(&crate_dir).unwrap()
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn patches_cap_primitives_for_ohos_seccomp_and_keeps_version_pinned() {
        const UNPATCHED_MOD: &str = r#"#[cfg(target_os = "linux")]
mod canonicalize_impl;
#[cfg(target_os = "linux")]
mod file_metadata;
mod file_path;
#[cfg(target_os = "linux")]
mod open_entry_impl;
mod open_impl;
mod procfs;
mod set_permissions_impl;
mod set_times_impl;
#[cfg(target_os = "linux")]
mod stat_impl;

#[cfg(target_os = "android")]
pub(crate) use crate::fs::manually::canonicalize as canonicalize_impl;
#[cfg(target_os = "android")]
pub(crate) use crate::fs::manually::open_entry as open_entry_impl;
#[cfg(target_os = "android")]
pub(crate) use crate::fs::manually::stat as stat_impl;
pub(crate) use crate::fs::via_parent::set_times_nofollow as set_times_nofollow_impl;
#[cfg(target_os = "linux")]
pub(crate) use canonicalize_impl::canonicalize_impl;
pub(crate) use file_path::file_path;
#[cfg(target_os = "linux")]
pub(crate) use open_entry_impl::open_entry_impl;
#[cfg(target_os = "linux")]
pub(crate) use open_impl::open_beneath;
pub(crate) use open_impl::open_impl;
pub(crate) use set_permissions_impl::set_permissions_impl;
pub(crate) use set_times_impl::set_times_impl;
#[cfg(target_os = "linux")]
pub(crate) use stat_impl::stat_impl;
"#;

        let patched = patch_cap_primitives_linux_fs_mod(UNPATCHED_MOD).unwrap();
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_LINUX_GUARD}\nmod canonicalize_impl;"
        )));
        assert!(patched.contains(&format!("{CAP_PRIMITIVES_LINUX_GUARD}\nmod file_metadata;")));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_LINUX_GUARD}\nmod open_entry_impl;"
        )));
        assert!(patched.contains(&format!("{CAP_PRIMITIVES_LINUX_GUARD}\nmod open_impl;")));
        assert!(patched.contains(&format!("{CAP_PRIMITIVES_LINUX_GUARD}\nmod stat_impl;")));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_LINUX_GUARD}\npub(crate) use open_impl::open_beneath;"
        )));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_LINUX_GUARD}\npub(crate) use open_impl::open_impl;"
        )));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_ANDROID_OHOS_GUARD}\npub(crate) use crate::fs::manually::open as open_impl;"
        )));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_ANDROID_OHOS_GUARD}\npub(crate) use crate::fs::manually::canonicalize as canonicalize_impl;"
        )));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_ANDROID_OHOS_GUARD}\npub(crate) use crate::fs::manually::open_entry as open_entry_impl;"
        )));
        assert!(patched.contains(&format!(
            "{CAP_PRIMITIVES_ANDROID_OHOS_GUARD}\npub(crate) use crate::fs::manually::stat as stat_impl;"
        )));
        assert!(!patched.contains("#[cfg(target_os = \"linux\")]"));
        assert!(!patched.contains("#[cfg(target_os = \"android\")]"));
        assert_eq!(
            patch_cap_primitives_linux_fs_mod(&patched).unwrap(),
            patched
        );

        let root = std::env::temp_dir().join(format!(
            "nsh-hm-cap-primitives-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let cap_src = root.join("cap-primitives-4.0.3");
        let cap_mod = join_all(&cap_src, CAP_PRIMITIVES_LINUX_FS_MOD);
        fs::create_dir_all(cap_mod.parent().unwrap()).unwrap();
        fs::write(
            cap_src.join("Cargo.toml"),
            "[package]\nname = \"cap-primitives\"\nversion = \"4.0.3\"\n",
        )
        .unwrap();
        fs::write(&cap_mod, UNPATCHED_MOD).unwrap();
        fs::write(cap_src.join(".cargo-ok"), r#"{"v":1}"#).unwrap();

        assert!(cap_primitives_needs_ohos_patch(&cap_src));
        let runner_dir = root.join("runner");
        write(
            &runner_dir,
            App::Tsx,
            &Plan::full(),
            false,
            ExtraFeatures {
                cap_primitives_dir: Some(cap_src.clone()),
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let staged = join_all(&runner_dir, ["retargeted", "cap-primitives"]);
        assert!(staged.join("Cargo.toml").is_file());
        assert!(!staged.join(".cargo-ok").exists());
        assert!(!cap_primitives_needs_ohos_patch(&staged));
        let expected_line = format!(
            "cap-primitives = {{ path = {} }}",
            toml_string(&staged.to_string_lossy())
        );
        let runner_toml = fs::read_to_string(runner_dir.join("Cargo.toml")).unwrap();
        assert!(runner_toml.contains(&expected_line), "{runner_toml}");

        // A second build starts with `ExtraFeatures::default()` (pass 1) before
        // `cargo metadata` runs; preserving the staged patch keeps the version pinned.
        write(
            &runner_dir,
            App::Tsx,
            &Plan::full(),
            false,
            ExtraFeatures::default(),
            ApiLevel::Api20,
        )
        .unwrap();
        let pass1_toml = fs::read_to_string(runner_dir.join("Cargo.toml")).unwrap();
        assert!(
            pass1_toml.contains(&expected_line),
            "pass 1 must keep staged cap-primitives patch pinned:\n{pass1_toml}"
        );
        // Pass 2 also keeps the staged patch when `cap_primitives_dir` is `None`.
        write(
            &runner_dir,
            App::Tsx,
            &Plan::full(),
            false,
            ExtraFeatures {
                speech: true,
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let pass2_toml = fs::read_to_string(runner_dir.join("Cargo.toml")).unwrap();
        assert!(
            pass2_toml.contains(&expected_line),
            "pass 2 must keep staged cap-primitives patch pinned:\n{pass2_toml}"
        );

        // Once upstream ships the OHOS guard, staging is a no-op for fresh build folders.
        fs::write(&cap_mod, &patched).unwrap();
        assert!(!cap_primitives_needs_ohos_patch(&cap_src));
        assert_eq!(
            stage_ohos_cap_primitives(&runner_dir.join("retargeted-noop"), &cap_src).unwrap(),
            None
        );

        // An existing app workspace `[patch.crates-io]` for `cap-primitives` is respected.
        fs::write(&cap_mod, UNPATCHED_MOD).unwrap();
        let ws = root.join("ws-custom");
        let rust_app = ws.join("rust-app");
        fs::create_dir_all(&rust_app).unwrap();
        fs::write(rust_app.join("Cargo.toml"), RUST_APP).unwrap();
        fs::write(
            ws.join("Cargo.toml"),
            "[workspace]\n[patch.crates-io]\ncap-primitives = { path = \"/custom/cap-primitives\" }\n",
        )
        .unwrap();
        let runner_custom = root.join("runner-custom-cap");
        write(
            &runner_custom,
            App::Rust(&rust_app),
            &Plan::for_rust_app(None, &[]),
            false,
            ExtraFeatures {
                cap_primitives_dir: Some(cap_src.clone()),
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let custom_toml = fs::read_to_string(runner_custom.join("Cargo.toml")).unwrap();
        assert!(
            custom_toml.contains("cap-primitives = { path = \"/custom/cap-primitives\" }"),
            "{custom_toml}"
        );
        assert!(
            !runner_custom.join("retargeted/cap-primitives").exists(),
            "existing workspace patch should skip staging"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn retargets_nsh_extra_single_instance_and_forwards_rust_root_local_path() {
        let root = std::env::temp_dir().join(format!(
            "nsh-hm-extra-retarget-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let ws = root.join("ws");
        let retarget_root = root.join("runner/retargeted");
        fs::create_dir_all(&ws).unwrap();

        // 1. Local 0.10.0 `nsh-extra` switches to Registry("0.11") and drops stale lock/workspace patches.
        let old_extra = root.join("old-extra");
        fs::create_dir_all(old_extra.join("src")).unwrap();
        fs::write(
            old_extra.join("Cargo.toml"),
            "[package]\nname = \"nsh-extra\"\nversion = \"0.10.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::write(old_extra.join("src/lib.rs"), "").unwrap();
        fs::write(
            ws.join("Cargo.toml"),
            format!(
                "[workspace]\n[patch.crates-io]\nnsh-extra = {{ path = {} }}\n",
                toml_string(&old_extra.to_string_lossy())
            ),
        )
        .unwrap();
        let old_linked = LinkedCrate::path("nsh-extra".into(), old_extra.clone());
        let old_lock_patches = vec![PatchEntry {
            table: crate::nshm::PatchTable::CratesIo,
            package: "nsh-extra".into(),
            path: old_extra.clone(),
        }];
        let (out_crates, out_patches, dropped) = retarget_tsx_crates(
            std::slice::from_ref(&old_linked),
            &old_lock_patches,
            &ws,
            &retarget_root,
        )
        .unwrap();
        assert_eq!(
            out_crates[0].source,
            crate::nshm::CrateSource::Registry {
                version: target_nsh_minor(),
                registry: None,
            }
        );
        assert!(out_patches.is_empty(), "{out_patches:?}");
        assert!(dropped.contains("nsh-extra"));

        let runner_old = root.join("runner-old");
        write(
            &runner_old,
            App::TsxWithCrates {
                crates: &[old_linked],
                patches: &old_lock_patches,
                workspace: &ws,
            },
            &Plan::full(),
            false,
            ExtraFeatures {
                speech: true,
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let old_runner_toml = fs::read_to_string(runner_old.join("Cargo.toml")).unwrap();
        assert!(
            old_runner_toml.contains(&format!(
                "app_0 = {{ package = \"nsh-extra\", version = \"{}\" }}",
                target_nsh_minor()
            )),
            "{old_runner_toml}"
        );
        assert!(
            !old_runner_toml.contains(old_extra.to_string_lossy().as_ref()),
            "{old_runner_toml}"
        );

        // 1b. Local 0.11.0 `nsh-extra` (below the 0.11.1 floor) also switches to Registry("0.11").
        let old_floor_extra = root.join("old-floor-extra");
        fs::create_dir_all(old_floor_extra.join("src")).unwrap();
        fs::write(
            old_floor_extra.join("Cargo.toml"),
            "[package]\nname = \"nsh-extra\"\nversion = \"0.11.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::write(old_floor_extra.join("src/lib.rs"), "").unwrap();
        let old_floor_linked = LinkedCrate::path("nsh-extra".into(), old_floor_extra.clone());
        let old_floor_patches = vec![PatchEntry {
            table: crate::nshm::PatchTable::CratesIo,
            package: "nsh-extra".into(),
            path: old_floor_extra.clone(),
        }];
        let (out_crates, out_patches, dropped) = retarget_tsx_crates(
            std::slice::from_ref(&old_floor_linked),
            &old_floor_patches,
            &ws,
            &retarget_root,
        )
        .unwrap();
        assert_eq!(
            out_crates[0].source,
            crate::nshm::CrateSource::Registry {
                version: target_nsh_minor(),
                registry: None,
            }
        );
        assert!(out_patches.is_empty(), "{out_patches:?}");
        assert!(dropped.contains("nsh-extra"));

        // 2. Local `target_nsh_version()` (0.11.1+) `nsh-extra` stays local and emits `[patch.crates-io]`.
        let local_extra = root.join("local-extra");
        fs::create_dir_all(local_extra.join("src")).unwrap();
        fs::write(
            local_extra.join("Cargo.toml"),
            format!(
                "[package]\nname = \"nsh-extra\"\nversion = \"{}\"\nedition = \"2024\"\n",
                target_nsh_version()
            ),
        )
        .unwrap();
        fs::write(local_extra.join("src/lib.rs"), "").unwrap();
        let local_linked = LinkedCrate::path("nsh-extra".into(), local_extra.clone());
        let (out_crates, out_patches, dropped) =
            retarget_tsx_crates(&[local_linked], &[], &ws, &retarget_root).unwrap();
        let canonical_local = fs::canonicalize(&local_extra).unwrap();
        assert_eq!(
            out_crates[0].source,
            crate::nshm::CrateSource::Path(canonical_local.clone())
        );
        assert!(dropped.is_empty());
        assert_eq!(
            out_patches,
            vec![PatchEntry {
                table: crate::nshm::PatchTable::CratesIo,
                package: "nsh-extra".into(),
                path: canonical_local.clone(),
            }]
        );

        // 3. Rust-root app forwards `extra_local_dir` and resolves relative `../local-extra` paths.
        let rust_app = root.join("rust-app");
        fs::create_dir_all(&rust_app).unwrap();
        fs::write(
            rust_app.join("Cargo.toml"),
            "[package]\nname = \"rel-rust-app\"\nversion = \"0.0.0\"\n\n\
             [dependencies]\nnsh-extra = { path = \"../local-extra\" }\n",
        )
        .unwrap();
        let runner_rust = root.join("runner-rust-local-extra");
        write(
            &runner_rust,
            App::Rust(&rust_app),
            &Plan::for_rust_app(None, &[]),
            false,
            ExtraFeatures {
                speech: true,
                ..Default::default()
            },
            ApiLevel::Api20,
        )
        .unwrap();
        let rust_runner_toml = fs::read_to_string(runner_rust.join("Cargo.toml")).unwrap();
        assert!(
            rust_runner_toml.contains(&format!(
                "nsh-extra = {{ path = {} }}",
                toml_string(&canonical_local.to_string_lossy())
            )),
            "{rust_runner_toml}"
        );

        let _ = fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
mod retarget_dep_tests {
    use super::format_retargeted_dep;
    use serde_json::json;

    #[test]
    fn declared_git_rev_keeps_its_pin() {
        let target = semver::Version::new(0, 11, 1);
        let dep = json!({
            "name": "foo",
            "source": "git+https://github.com/acme/foo?rev=abc123",
        });
        let line = format_retargeted_dep(&dep, "0.11", &target, None);
        assert!(
            line.contains("git = \"https://github.com/acme/foo\""),
            "{line}"
        );
        assert!(line.contains("rev = \"abc123\""), "{line}");
        let dep = json!({
            "name": "foo",
            "source": "git+https://github.com/acme/foo?branch=dev",
        });
        assert!(format_retargeted_dep(&dep, "0.11", &target, None).contains("branch = \"dev\""));
    }

    #[test]
    fn compatible_nsh_dep_preserves_req_while_incompatible_retargets() {
        let target = semver::Version::new(0, 11, 1);
        let compatible_exact = json!({
            "name": "nsh-core",
            "req": "=0.11.1",
        });
        assert!(
            format_retargeted_dep(&compatible_exact, "0.11", &target, None)
                .contains("version = \"=0.11.1\"")
        );
        let compatible_caret = json!({
            "name": "nsh-core",
            "req": "^0.11.2",
        });
        assert!(
            format_retargeted_dep(&compatible_caret, "0.11", &target, None)
                .contains("version = \"^0.11.2\"")
        );
        let incompatible_old_minor = json!({
            "name": "nsh-base",
            "req": "0.10",
        });
        assert!(
            format_retargeted_dep(&incompatible_old_minor, "0.11", &target, None)
                .contains("version = \"0.11\"")
        );
        let incompatible_below_floor = json!({
            "name": "nsh-core",
            "req": "=0.11.0",
        });
        assert!(
            format_retargeted_dep(&incompatible_below_floor, "0.11", &target, None)
                .contains("version = \"0.11\"")
        );
    }
}

#[cfg(test)]
mod review79 {
    use super::*;
    use crate::nshm::CrateSource;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(label: &str, details: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "nsh-review-{}-{label}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&dir).unwrap();
            let root = Self(dir);
            let krate = root.0.join("original");
            fs::create_dir_all(krate.join("src")).unwrap();
            fs::write(krate.join("src/lib.rs"), "").unwrap();
            fs::write(
                krate.join("Cargo.toml"),
                format!(
                    "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n{details}"
                ),
            )
            .unwrap();
            root
        }

        fn workspace_copy(&self) {
            // The manifest produced by nsh-cli 0.9.0 doesn't carry package.metadata.
            let dir = self.0.join("generated/app-crates/sample");
            fs::create_dir_all(dir.join("src")).unwrap();
            fs::write(dir.join("src/lib.rs"), "").unwrap();
            fs::write(
                dir.join("Cargo.toml"),
                "[package]\nname = \"sample\"\nversion = \"0.1.0\"\nedition = \"2024\"\n[dependencies]\nnsh-core = \"0.11\"\n",
            )
            .unwrap();
            fs::write(
                dir.join("nsh-source-dir"),
                self.0.join("original").to_string_lossy().as_bytes(),
            )
            .unwrap();
        }

        fn effective_package(&self) -> serde_json::Value {
            let (out, _, _) = retarget_tsx_crates(
                &[LinkedCrate::path("sample".into(), self.0.join("original"))],
                &[],
                &self.0.join("generated"),
                &self.0.join("runner/retargeted"),
            )
            .unwrap();
            let CrateSource::Path(path) = &out[0].source else {
                panic!("expected a path")
            };
            package_metadata_json(path).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn preserves_git_rev() {
        let fixture = Fixture::new(
            "rev",
            r#"
[package.metadata.nsh.harmonyos]
permissions = []
[dependencies]
nsh-core = "0.9"
other = { git = "https://example.invalid/other.git", rev = "abc123" }
"#,
        );
        let pkg = fixture.effective_package();
        let dep = pkg["dependencies"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["name"] == "other")
            .unwrap();
        assert_eq!(
            dep["source"],
            "git+https://example.invalid/other.git?rev=abc123"
        );
    }

    #[test]
    fn retargets_inherited_dependency() {
        let fixture = Fixture::new("workspace", "[dependencies]\nnsh-core.workspace = true");
        fs::write(
            fixture.0.join("Cargo.toml"),
            "[workspace]\nresolver = \"3\"\nmembers = [\"original\"]\nexclude = [\"generated\", \"runner\"]\n[workspace.dependencies]\nnsh-core = \"0.9\"\n",
        )
        .unwrap();
        fixture.workspace_copy();
        let pkg = fixture.effective_package();
        assert_eq!(pkg["dependencies"][0]["req"], "^0.11");
    }

    #[test]
    fn preserves_nested_metadata() {
        let fixture = Fixture::new(
            "nested",
            r#"
[package.metadata.nsh.harmonyos.dependencies]
"@acme/my-kit" = "^1.0.0"
[dependencies]
nsh-core = "0.9"
"#,
        );
        fixture.workspace_copy();
        let pkg = fixture.effective_package();
        assert_eq!(
            pkg["metadata"]["nsh"]["harmonyos"]["dependencies"]["@acme/my-kit"],
            "^1.0.0"
        );
    }

    #[test]
    fn preserves_feature_scoped_harmonyos_metadata() {
        let fixture = Fixture::new(
            "feat-meta",
            r#"
[features]
foo = []
[package.metadata.nsh.features.foo.harmonyos.dependencies]
"@acme/feat-kit" = "^2.0.0"
[dependencies]
nsh-core = "0.9"
"#,
        );
        fixture.workspace_copy();
        let pkg = fixture.effective_package();
        assert_eq!(
            pkg["metadata"]["nsh"]["features"]["foo"]["harmonyos"]["dependencies"]["@acme/feat-kit"],
            "^2.0.0"
        );
    }

    #[test]
    fn resolves_local_har_from_original_crate() {
        let fixture = Fixture::new(
            "har",
            r#"
[package.metadata.nsh.harmonyos]
dependencies = { "@acme/my-kit" = "file:kit.har" }
[dependencies]
nsh-core = "0.9"
"#,
        );
        fs::write(fixture.0.join("original/kit.har"), b"fixture").unwrap();
        let pkg = fixture.effective_package();
        let metadata = serde_json::json!({
            "resolve": { "nodes": [{ "id": pkg["id"], "features": [] }] },
            "packages": [pkg]
        });
        let (found, _) = crate::module_meta::ModuleMeta::from_metadata(&metadata).unwrap();
        assert!(found.meta.dependencies.contains_key("@acme/my-kit"));
    }
}
