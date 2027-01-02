//! HarmonyOS package metadata declared by the app (`nsh.json` `"harmonyos"`)
//! and by crates / nshms in the runner's resolved Cargo dependency graph
//! (`[package.metadata.nsh.harmonyos]` and
//! `[package.metadata.nsh.features.<feature>.harmonyos]`):
//!
//! ```toml
//! [package.metadata.nsh.features.camera.harmonyos]
//! querySchemes = ["weixin"]
//! backgroundModes = ["audioPlayback"]
//!
//! [[package.metadata.nsh.features.camera.harmonyos.permissions]]
//! name = "ohos.permission.CAMERA" # or bare "CAMERA"
//! reason = "Take photos with the camera."
//! when = "inuse" # optional: "inuse" (default) or "always"
//! abilities = ["EntryAbility"] # optional
//!
//! [[package.metadata.nsh.features.push.harmonyos.metadata]]
//! name = "client_id"
//! value = "123456"
//!
//! [[package.metadata.nsh.features.push.harmonyos.extensionAbilities]]
//! name = "PushExtAbility"
//! srcEntry = "./ets/push/PushExtAbility.ets"
//! type = "remoteNotification"
//!
//! [package.metadata.nsh.features.lottie.harmonyos.dependencies]
//! "@ohos/lottie" = "^2.0.0"
//! "@acme/kit" = "file:ohos/kit.har"
//! ```
//!
//! Precedence matches upstream `nsh`'s `module_meta.rs`:
//! - Only sections for Cargo features actually enabled for the OHOS target are merged.
//! - Identical entries across crates are deduplicated.
//! - Conflicting values set by two crates are recorded as clashes; setting the
//!   entry in the app's `nsh.json` `"harmonyos"` wins and settles the clash,
//!   otherwise packaging fails naming both crates.
//! - Reserved keys owned by NSH (`EntryAbility`, `@nsh/harmonyos`,
//!   `libnsh_platform_harmonyos.so`, `app_name`) are rejected.

use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context as _, bail};
use serde_json::{Map, Value};

/// HarmonyOS permission entry for `module.json5` `requestPermissions`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Permission {
    /// Full permission name (e.g. `ohos.permission.CAMERA`).
    pub(crate) name: String,
    /// Optional base reason: either a `$string:<name>` resource reference or plain
    /// text (which `project::write` turns into an entry in `resources/base/element/string.json`).
    pub(crate) reason: Option<String>,
    /// Optional per-locale plain-text reasons keyed by normalized OpenHarmony
    /// locale qualifier (e.g. `zh_CN`, `en_US`), written to
    /// `resources/<locale>/element/string.json`.
    pub(crate) localized_reasons: BTreeMap<String, String>,
    /// Optional `usedScene` (`abilities` and `when`).
    pub(crate) used_scene: Option<UsedScene>,
}

/// `usedScene` block of a HarmonyOS `user_grant` permission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct UsedScene {
    pub(crate) abilities: Vec<String>,
    pub(crate) when: String,
}

/// One entry of `module.json5` `module.metadata`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MetadataItem {
    pub(crate) name: String,
    pub(crate) value: Option<String>,
    pub(crate) resource: Option<String>,
}

/// One ohpm dependency for `entry/oh-package.json5`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OhpmDep {
    /// Registry version requirement (e.g. `"^2.0.0"`).
    Version(String),
    /// Local `.har` / `.tgz` archive or HAR module directory on disk, copied
    /// into the generated DevEco project under `entry/nshm-deps/`.
    LocalPath(PathBuf),
}

/// External HAR / SDK module specifiers (`"pkg"` for default export or
/// `"pkg#exportName"` for a named export) that implement NSH platform provider
/// interfaces (`NshPlatformProviders`, `NshShareProvider`, `NshTrashProvider`,
/// `NshSpeechProvider`, `NshTrayProvider`, `NshPushProvider`).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct PlatformProviders {
    /// Unified module specifier exporting `NshPlatformProviders`.
    pub(crate) all: Option<String>,
    /// Module specifier for `NshShareProvider`.
    pub(crate) share: Option<String>,
    /// Module specifier for `NshTrashProvider`.
    pub(crate) trash: Option<String>,
    /// Module specifier for `NshSpeechProvider`.
    pub(crate) speech: Option<String>,
    /// Module specifier for `NshTrayProvider`.
    pub(crate) tray: Option<String>,
    /// Module specifier for `NshPushProvider`.
    pub(crate) push: Option<String>,
    /// Slots populated from crate metadata rather than the app's `nsh.json`,
    /// so `EntryAbilityStage` registers crate defaults before app-level overrides.
    pub(crate) crate_slots: BTreeSet<String>,
}

impl PlatformProviders {
    pub(crate) fn is_empty(&self) -> bool {
        self.all.is_none()
            && self.share.is_none()
            && self.trash.is_none()
            && self.speech.is_none()
            && self.tray.is_none()
            && self.push.is_none()
    }

    pub(crate) fn get(&self, slot: &str) -> Option<&str> {
        match slot {
            "all" => self.all.as_deref(),
            "share" => self.share.as_deref(),
            "trash" => self.trash.as_deref(),
            "speech" => self.speech.as_deref(),
            "tray" => self.tray.as_deref(),
            "push" => self.push.as_deref(),
            _ => None,
        }
    }

    pub(crate) fn set(&mut self, slot: &str, value: String) {
        match slot {
            "all" => self.all = Some(value),
            "share" => self.share = Some(value),
            "trash" => self.trash = Some(value),
            "speech" => self.speech = Some(value),
            "tray" => self.tray = Some(value),
            "push" => self.push = Some(value),
            _ => unreachable!("invalid provider slot: {slot}"),
        }
    }
}

/// Merged HarmonyOS packaging declarations (from `nsh.json` and/or crates).
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct HarmonyMeta {
    /// `module.json5` `requestPermissions` additions/overrides.
    pub(crate) permissions: Vec<Permission>,
    /// `module.json5` `querySchemes`.
    pub(crate) query_schemes: Vec<String>,
    /// `module.json5` `EntryAbility` `backgroundModes` (e.g. `audioPlayback`).
    pub(crate) background_modes: Vec<String>,
    /// `module.json5` `metadata`.
    pub(crate) metadata: Vec<MetadataItem>,
    /// Extra `module.json5` `abilities` objects (besides `EntryAbility`).
    pub(crate) abilities: Vec<Map<String, Value>>,
    /// `module.json5` `extensionAbilities` objects.
    pub(crate) extension_abilities: Vec<Map<String, Value>>,
    /// Extra `entry/oh-package.json5` `dependencies`.
    pub(crate) dependencies: BTreeMap<String, OhpmDep>,
    /// Extra `entry/src/main/resources/base/element/string.json` entries.
    pub(crate) strings: BTreeMap<String, String>,
    /// Per-locale `entry/src/main/resources/<locale>/element/string.json`
    /// entries, keyed by normalized OpenHarmony locale qualifier (e.g. `zh_CN`).
    pub(crate) localized_strings: BTreeMap<String, BTreeMap<String, String>>,
    /// Ability / extensionAbility `.ets` source files to stage into
    /// `entry/src/main/<rel_path>` (keyed by normalized `ets/...` path).
    pub(crate) ability_sources: BTreeMap<String, PathBuf>,
    /// External HAR / SDK provider modules for share, trash, speech, tray, and push.
    pub(crate) providers: PlatformProviders,
}

impl HarmonyMeta {
    /// Reads the app's own `"harmonyos"` section from `nsh.json` in `app_dir`.
    pub(crate) fn from_app_json(app_dir: &Path, json: &Value) -> anyhow::Result<Self> {
        let Some(section) = json.get("harmonyos") else {
            return Ok(Self::default());
        };
        let mut collector = ModuleMeta::default();
        let mut warnings = Vec::new();
        collector.merge_harmonyos(
            "nsh.json",
            Some(app_dir),
            "nsh.json",
            section,
            true,
            &mut warnings,
        )?;
        for warning in warnings {
            eprintln!("warning: {warning}");
        }
        if let Some(clash) = collector.clashes.first() {
            bail!("{clash}");
        }
        Ok(collector.meta)
    }
}

/// A conflicting entry declared differently by two crates.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Clash {
    kind: &'static str,
    key: String,
    first: String,
    second: String,
}

impl std::fmt::Display for Clash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} and {} set `{}` ({}) to different values: set it in the app's nsh.json `{}` to choose",
            self.first, self.second, self.key, self.kind, self.kind
        )
    }
}

/// Optional NSH features enabled by crates in the runner's OHOS dependency graph.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct CrateFeatures {
    pub(crate) shader: bool,
    pub(crate) gpu: bool,
    pub(crate) updater: bool,
    pub(crate) websocket: bool,
    pub(crate) editor: bool,
    pub(crate) rich_editor: bool,
    pub(crate) plot: bool,
    pub(crate) term: bool,
    pub(crate) highlight: bool,
    pub(crate) math: bool,
    pub(crate) emoji_picker: bool,
}

/// What the resolved crates of a HarmonyOS runner declare under
/// `[package.metadata.nsh]`.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct ModuleMeta {
    pub(crate) meta: HarmonyMeta,
    /// Whether `nsh-extra` is resolved with its `speech` feature enabled.
    pub(crate) speech_enabled: bool,
    /// Whether `nsh-extra` is resolved with its `location` feature enabled.
    pub(crate) location_enabled: bool,
    /// Whether `nsh-extra` is resolved with its `camera` feature enabled.
    pub(crate) camera_enabled: bool,
    /// Whether `nsh-extra` is resolved with its `photos` feature enabled.
    pub(crate) photos_enabled: bool,
    /// Whether `nsh-extra` is resolved with its `share` feature enabled.
    pub(crate) share_enabled: bool,
    /// Whether `nsh-extra` is resolved with its `push` feature enabled.
    pub(crate) push_enabled: bool,
    /// Local path checkout of `nsh-extra` resolved in Pass 1 metadata (if any),
    /// forwarded into the runner's `[patch.crates-io]` so the backend and app
    /// unify onto one `nsh-extra` crate instance.
    pub(crate) extra_local_dir: Option<PathBuf>,
    /// Resolved `cap-primitives` package directory, checked by the runner for
    /// the OHOS `openat2` seccomp guard (`cap-std#435`).
    pub(crate) cap_primitives_dir: Option<PathBuf>,
    /// Optional `nsh-core` / `nsh-base` features enabled in the dependency graph.
    pub(crate) crate_features: CrateFeatures,
    owners: BTreeMap<String, String>,
    clashes: Vec<Clash>,
}

type ResolvedFeatures = BTreeMap<(String, String), BTreeSet<String>>;

/// Parses `cargo tree --target <triple> -e normal,no-proc-macro --prefix none -f "{p}|{f}"`
/// output into Resolver v3 active feature sets per `(name, version)`.
///
/// `cargo metadata --format-version 1` always runs Cargo's legacy v1 feature
/// resolver, which unifies `[dev-dependencies]` and host `cfg(not(target_env = "ohos"))`
/// features of path dependencies onto `resolve.nodes[*].features`. Querying
/// `cargo tree` gives the exact target-filtered Resolver v3 graph.
fn parse_cargo_tree_features(output: &str) -> ResolvedFeatures {
    let mut map: ResolvedFeatures = BTreeMap::new();
    for raw in output.lines() {
        let line = raw.trim().trim_end_matches(" (*)");
        let Some((pkg_part, feat_part)) = line.split_once('|') else {
            continue;
        };
        let mut tokens = pkg_part.split_whitespace();
        let (Some(name), Some(version)) = (
            tokens.next(),
            tokens.next().and_then(|v| v.strip_prefix('v')),
        ) else {
            continue;
        };
        let entry = map
            .entry((name.to_owned(), version.to_owned()))
            .or_default();
        for feat in feat_part
            .split(',')
            .map(str::trim)
            .filter(|f| !f.is_empty())
        {
            entry.insert(feat.to_owned());
        }
    }
    map
}

impl ModuleMeta {
    /// Reads `[package.metadata.nsh]` from `cargo metadata` for the runner
    /// manifest at `manifest`, filtered to the OHOS target `triple`.
    pub(crate) fn of_manifest(manifest: &Path, triple: &str) -> anyhow::Result<Self> {
        let (meta, warnings) = Self::read_manifest(manifest, triple)?;
        for warning in warnings {
            eprintln!("warning: {warning}");
        }
        Ok(meta)
    }

    fn read_manifest(manifest: &Path, triple: &str) -> anyhow::Result<(Self, Vec<String>)> {
        let cargo = env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let out = Command::new(&cargo)
            .args([
                "metadata",
                "--format-version",
                "1",
                "--filter-platform",
                triple,
                "--manifest-path",
            ])
            .arg(manifest)
            .output()
            .context("running cargo metadata for HarmonyOS crate metadata")?;
        if !out.status.success() {
            bail!(
                "cargo metadata failed for {}:\n{}",
                manifest.display(),
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        let tree_out = Command::new(&cargo)
            .args([
                "tree",
                "--target",
                triple,
                "-e",
                "normal,no-proc-macro",
                "--prefix",
                "none",
                "-f",
                "{p}|{f}",
                "--manifest-path",
            ])
            .arg(manifest)
            .output()
            .context("running cargo tree for HarmonyOS target features")?;
        let tree_features = tree_out
            .status
            .success()
            .then(|| parse_cargo_tree_features(&String::from_utf8_lossy(&tree_out.stdout)));
        let json: Value =
            serde_json::from_slice(&out.stdout).context("cargo metadata printed no JSON")?;
        Self::from_metadata_with_features(&json, tree_features.as_ref())
    }

    /// Parses `cargo metadata --format-version 1` JSON and merges every
    /// resolved package's `[package.metadata.nsh.harmonyos]` and active
    /// `[package.metadata.nsh.features.<feat>.harmonyos]` tables.
    #[cfg(test)]
    pub(crate) fn from_metadata(json: &Value) -> anyhow::Result<(Self, Vec<String>)> {
        Self::from_metadata_with_features(json, None)
    }

    fn from_metadata_with_features(
        json: &Value,
        tree_features: Option<&ResolvedFeatures>,
    ) -> anyhow::Result<(Self, Vec<String>)> {
        let packages: BTreeMap<&str, &Value> = json["packages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| Some((p["id"].as_str()?, p)))
            .collect();
        let mut collected = ModuleMeta::default();
        let mut warnings = Vec::new();
        let mut extra_packages = Vec::new();
        let mut nodes: Vec<&Value> = json["resolve"]["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .collect();
        nodes.sort_by_key(|n| n["id"].as_str().unwrap_or_default());
        for node in nodes {
            let Some(package) = node["id"].as_str().and_then(|id| packages.get(id)) else {
                continue;
            };
            let name = package["name"].as_str().unwrap_or("?");
            let version = package["version"].as_str().unwrap_or("");
            let enabled: Vec<&str> = if let Some(tree) = tree_features {
                let Some(feats) = tree.get(&(name.to_owned(), version.to_owned())) else {
                    continue;
                };
                feats.iter().map(String::as_str).collect()
            } else {
                node["features"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect()
            };
            let manifest_dir = package["manifest_path"]
                .as_str()
                .and_then(|manifest| Path::new(manifest).parent());
            if name == "nsh-extra" {
                let source = package["source"].as_str().unwrap_or("path");
                extra_packages.push(format!("{version} ({source})"));
                if package["source"].is_null()
                    && collected.extra_local_dir.is_none()
                    && let Some(dir) = manifest_dir
                {
                    collected.extra_local_dir = Some(dir.to_path_buf());
                }
            }
            if name == "cap-primitives"
                && let Some(dir) = manifest_dir
            {
                let should_replace = collected.cap_primitives_dir.as_deref().is_none_or(|prev| {
                    !crate::runner::cap_primitives_needs_ohos_patch(prev)
                        && crate::runner::cap_primitives_needs_ohos_patch(dir)
                });
                if should_replace {
                    collected.cap_primitives_dir = Some(dir.to_path_buf());
                }
            }
            let is_extra_speech = name == "nsh-extra" && enabled.contains(&"speech");
            if is_extra_speech {
                collected.speech_enabled = true;
            }
            let is_extra_location = name == "nsh-extra" && enabled.contains(&"location");
            if is_extra_location {
                collected.location_enabled = true;
            }
            if name == "nsh-extra" && enabled.contains(&"camera") {
                collected.camera_enabled = true;
            }
            // Note: do NOT auto-inject `ohos.permission.READ_IMAGEVIDEO` here;
            // on HarmonyOS NEXT it is a `system_basic` ACL permission that fails
            // HAP installation (BMS 9568289) for normal apps without explicit ACL
            // provisioning. Apps must opt in via `nsh.json` `"harmonyos.permissions"`.
            if name == "nsh-extra" && enabled.contains(&"photos") {
                collected.photos_enabled = true;
            }
            if name == "nsh-extra" && enabled.contains(&"share") {
                collected.share_enabled = true;
            }
            if name == "nsh-extra" && enabled.contains(&"push") {
                collected.push_enabled = true;
            }
            if name == "nsh-gpu" {
                collected.crate_features.gpu = true;
            }
            if name == "nsh-core" {
                collected.crate_features.shader |= enabled.contains(&"shader");
                collected.crate_features.updater |= enabled.contains(&"updater");
                collected.crate_features.websocket |= enabled.contains(&"websocket");
            } else if name == "nsh-base" {
                collected.crate_features.editor |= enabled.contains(&"editor");
                collected.crate_features.rich_editor |= enabled.contains(&"rich-editor");
                collected.crate_features.plot |= enabled.contains(&"plot");
                collected.crate_features.term |= enabled.contains(&"term");
                collected.crate_features.highlight |= enabled.contains(&"highlight");
                collected.crate_features.math |= enabled.contains(&"math");
                collected.crate_features.emoji_picker |= enabled.contains(&"emoji-picker");
            }
            // A crate the runner retargeted to the current NSH minor lives in a
            // generated directory; resolve `srcFile`, `file:` deps and `ohos/`
            // against the original source directory recorded next to it. In
            // Rust-root builds, `nsh-cli 0.9.0` omits `[package.metadata]` from
            // generated manifests, so recover `metadata.nsh` from the original
            // crate manifest when absent.
            let source_dir = manifest_dir.map(original_source_dir);
            let recovered_nsh;
            let nsh = if let Some(nsh) = package["metadata"]["nsh"].as_object() {
                Some(nsh)
            } else if let (Some(m_dir), Some(orig_dir)) = (manifest_dir, source_dir.as_deref())
                && orig_dir != m_dir
            {
                recovered_nsh = original_package_nsh_metadata(orig_dir);
                recovered_nsh.as_ref()
            } else {
                None
            };
            if let Some(nsh) = nsh {
                let dir = source_dir.as_deref();
                if let Some(hm) = nsh.get("harmonyos") {
                    collected.merge_harmonyos(
                        name,
                        dir,
                        "[package.metadata.nsh]",
                        hm,
                        false,
                        &mut warnings,
                    )?;
                }
                let features = nsh.get("features").and_then(Value::as_object);
                for feature in &enabled {
                    if let Some(hm) = features
                        .and_then(|f| f.get(*feature))
                        .and_then(|f| f.get("harmonyos"))
                    {
                        let at = format!("[package.metadata.nsh.features.{feature}]");
                        collected.merge_harmonyos(name, dir, &at, hm, false, &mut warnings)?;
                    }
                }
            }
            if is_extra_speech
                && !collected
                    .meta
                    .permissions
                    .iter()
                    .any(|p| p.name == "ohos.permission.MICROPHONE")
            {
                let perm = Permission {
                    name: "ohos.permission.MICROPHONE".to_owned(),
                    reason: Some("$string:nsh_microphone_reason".to_owned()),
                    localized_reasons: BTreeMap::new(),
                    used_scene: Some(UsedScene {
                        abilities: vec!["EntryAbility".to_owned()],
                        when: "inuse".to_owned(),
                    }),
                };
                collected.owners.insert(
                    "harmonyos.permissions.ohos.permission.MICROPHONE".to_owned(),
                    name.to_owned(),
                );
                collected.meta.permissions.push(perm);
            }
        }
        if extra_packages.len() > 1 {
            let listed = extra_packages
                .iter()
                .map(|pkg| format!("  - {pkg}"))
                .collect::<Vec<_>>()
                .join("\n");
            bail!(
                "runner resolved {} copies of `nsh-extra`:\n{listed}\n\
                 Linking multiple copies splits `nsh-extra` backend registrations. \
                 Align your app's `nsh-extra` version/source with this CLI \
                 (or add a matching `[patch.crates-io]` entry).",
                extra_packages.len(),
            );
        }
        if collected.location_enabled {
            // Apply location permission defaults after collecting all crates so a crate
            // sorting before `nsh-extra` with bare `"LOCATION"` never suppresses mandatory
            // `reason` / `usedScene` attributes, and `APPROXIMATELY_LOCATION` precedes `LOCATION`.
            let default_scene = || UsedScene {
                abilities: vec!["EntryAbility".to_owned()],
                when: "inuse".to_owned(),
            };
            match collected
                .meta
                .permissions
                .iter_mut()
                .find(|p| p.name == "ohos.permission.APPROXIMATELY_LOCATION")
            {
                None => {
                    let perm = Permission {
                        name: "ohos.permission.APPROXIMATELY_LOCATION".to_owned(),
                        reason: Some("$string:nsh_location_reason".to_owned()),
                        localized_reasons: BTreeMap::new(),
                        used_scene: Some(default_scene()),
                    };
                    collected.owners.insert(
                        "harmonyos.permissions.ohos.permission.APPROXIMATELY_LOCATION".to_owned(),
                        "nsh-extra".to_owned(),
                    );
                    if let Some(loc_idx) = collected
                        .meta
                        .permissions
                        .iter()
                        .position(|p| p.name == "ohos.permission.LOCATION")
                    {
                        collected.meta.permissions.insert(loc_idx, perm);
                    } else {
                        collected.meta.permissions.push(perm);
                    }
                }
                Some(existing) => {
                    if existing.reason.is_none() {
                        existing.reason = Some("$string:nsh_location_reason".to_owned());
                    }
                    if existing.used_scene.is_none() {
                        existing.used_scene = Some(default_scene());
                    }
                }
            }
            match collected
                .meta
                .permissions
                .iter_mut()
                .find(|p| p.name == "ohos.permission.LOCATION")
            {
                None => {
                    collected.owners.insert(
                        "harmonyos.permissions.ohos.permission.LOCATION".to_owned(),
                        "nsh-extra".to_owned(),
                    );
                    collected.meta.permissions.push(Permission {
                        name: "ohos.permission.LOCATION".to_owned(),
                        reason: Some("$string:nsh_location_reason".to_owned()),
                        localized_reasons: BTreeMap::new(),
                        used_scene: Some(default_scene()),
                    });
                }
                Some(existing) => {
                    if existing.reason.is_none() {
                        existing.reason = Some("$string:nsh_location_reason".to_owned());
                    }
                    if existing.used_scene.is_none() {
                        existing.used_scene = Some(default_scene());
                    }
                }
            }
        }
        Ok((collected, warnings))
    }

    /// Merges crate declarations under the app's own `nsh.json` `"harmonyos"`:
    /// app entries always win and settle clashes between crates; any remaining
    /// clash stops packaging with an error naming both crates.
    pub(crate) fn apply(&self, app: &mut HarmonyMeta) -> anyhow::Result<()> {
        for clash in &self.clashes {
            let settled = match clash.kind {
                "harmonyos.permissions" => app
                    .permissions
                    .iter()
                    .any(|p| p.name == clash.key && (p.reason.is_some() || p.used_scene.is_some())),
                "harmonyos.metadata" => app.metadata.iter().any(|m| m.name == clash.key),
                "harmonyos.abilities" => app
                    .abilities
                    .iter()
                    .any(|a| a.get("name").and_then(Value::as_str) == Some(clash.key.as_str())),
                "harmonyos.extensionAbilities" => app
                    .extension_abilities
                    .iter()
                    .any(|a| a.get("name").and_then(Value::as_str) == Some(clash.key.as_str())),
                "harmonyos.dependencies" => app.dependencies.contains_key(&clash.key),
                "harmonyos.strings" => match clash.key.split_once('.') {
                    Some((locale, key)) => app
                        .localized_strings
                        .get(locale)
                        .is_some_and(|table| table.contains_key(key)),
                    None => app.strings.contains_key(&clash.key),
                },
                "harmonyos.providers" => {
                    app.providers.get(&clash.key).is_some() || app.providers.all.is_some()
                }
                _ => false,
            };
            if !settled {
                bail!("{clash}");
            }
        }

        for perm in &self.meta.permissions {
            match app.permissions.iter_mut().find(|p| p.name == perm.name) {
                None => app.permissions.push(perm.clone()),
                Some(existing) => {
                    // If the app only listed the bare permission name, inherit
                    // the crate's reason / usedScene; otherwise the app wins.
                    if existing.reason.is_none() && existing.used_scene.is_none() {
                        existing.reason = perm.reason.clone();
                        existing.localized_reasons = perm.localized_reasons.clone();
                        existing.used_scene = perm.used_scene.clone();
                    }
                }
            }
        }
        apply_read_imagevideo_defaults(&mut app.permissions);
        for scheme in &self.meta.query_schemes {
            if !app.query_schemes.contains(scheme) {
                app.query_schemes.push(scheme.clone());
            }
        }
        for mode in &self.meta.background_modes {
            if !app.background_modes.contains(mode) {
                app.background_modes.push(mode.clone());
            }
        }
        for item in &self.meta.metadata {
            if !app.metadata.iter().any(|m| m.name == item.name) {
                app.metadata.push(item.clone());
            }
        }
        for ability in &self.meta.abilities {
            let name = ability.get("name").and_then(Value::as_str);
            if !app
                .abilities
                .iter()
                .any(|a| a.get("name").and_then(Value::as_str) == name)
            {
                app.abilities.push(ability.clone());
            }
        }
        for ext in &self.meta.extension_abilities {
            let name = ext.get("name").and_then(Value::as_str);
            if !app
                .extension_abilities
                .iter()
                .any(|a| a.get("name").and_then(Value::as_str) == name)
            {
                app.extension_abilities.push(ext.clone());
            }
        }
        for (pkg, dep) in &self.meta.dependencies {
            app.dependencies
                .entry(pkg.clone())
                .or_insert_with(|| dep.clone());
        }
        for (key, value) in &self.meta.strings {
            app.strings
                .entry(key.clone())
                .or_insert_with(|| value.clone());
        }
        for (locale, entries) in &self.meta.localized_strings {
            let target = app.localized_strings.entry(locale.clone()).or_default();
            for (key, value) in entries {
                target.entry(key.clone()).or_insert_with(|| value.clone());
            }
        }
        for (dest, src) in &self.meta.ability_sources {
            app.ability_sources
                .entry(dest.clone())
                .or_insert_with(|| src.clone());
        }
        for slot in ["all", "share", "trash", "speech", "tray", "push"] {
            let clashed = self
                .clashes
                .iter()
                .any(|c| c.kind == "harmonyos.providers" && c.key == slot);
            if app.providers.get(slot).is_none()
                && (!clashed || app.providers.all.is_none())
                && let Some(spec) = self.meta.providers.get(slot)
            {
                app.providers.set(slot, spec.to_owned());
                app.providers.crate_slots.insert(slot.to_owned());
            }
        }
        if app.query_schemes.len() > 50 {
            bail!(
                "harmonyos.querySchemes has {} entries (HarmonyOS allows at most 50)",
                app.query_schemes.len()
            );
        }
        Ok(())
    }

    fn merge_harmonyos(
        &mut self,
        owner: &str,
        dir: Option<&Path>,
        at: &str,
        table: &Value,
        is_app: bool,
        warnings: &mut Vec<String>,
    ) -> anyhow::Result<()> {
        let table = table
            .as_object()
            .with_context(|| format!("{owner}: {at} `harmonyos` must be a table"))?;
        for (key, value) in table {
            match key.as_str() {
                "permissions" => self.merge_permissions(owner, at, value, warnings)?,
                "querySchemes" => self.merge_query_schemes(owner, at, value)?,
                "backgroundModes" => self.merge_background_modes(owner, at, value)?,
                "metadata" => self.merge_metadata(owner, at, value)?,
                "abilities" => self.merge_abilities(owner, dir, at, value, false, is_app)?,
                "extensionAbilities" => self.merge_abilities(owner, dir, at, value, true, is_app)?,
                "dependencies" => self.merge_dependencies(owner, dir, at, value, is_app)?,
                "strings" => self.merge_strings(owner, at, value, is_app)?,
                "provider" | "providers" => self.merge_providers(owner, at, key, value)?,
                "launchScreen" if is_app => {}
                _ => warnings.push(format!(
                    "{owner}: {at} `harmonyos.{key}` is not something this nsh-platform-harmonyos reads: left out"
                )),
            }
        }
        Ok(())
    }

    fn merge_permissions(
        &mut self,
        owner: &str,
        at: &str,
        value: &Value,
        warnings: &mut Vec<String>,
    ) -> anyhow::Result<()> {
        let list = value
            .as_array()
            .with_context(|| format!("{owner}: {at} `harmonyos.permissions` must be an array"))?;
        for item in list {
            let perm = parse_permission(owner, at, item, warnings)?;
            let owner_key = format!("harmonyos.permissions.{}", perm.name);
            match self
                .meta
                .permissions
                .iter_mut()
                .find(|p| p.name == perm.name)
            {
                None => {
                    self.owners.insert(owner_key, owner.to_owned());
                    self.meta.permissions.push(perm);
                }
                Some(existing) if *existing == perm => {}
                Some(existing) if existing.reason.is_none() && existing.used_scene.is_none() => {
                    *existing = perm;
                    self.owners.insert(owner_key, owner.to_owned());
                }
                Some(_) if perm.reason.is_none() && perm.used_scene.is_none() => {}
                Some(_) => {
                    let first = self
                        .owners
                        .get(&owner_key)
                        .map_or("another crate", String::as_str)
                        .to_owned();
                    self.clashes.push(Clash {
                        kind: "harmonyos.permissions",
                        key: perm.name,
                        first,
                        second: owner.to_owned(),
                    });
                }
            }
        }
        Ok(())
    }

    fn merge_query_schemes(&mut self, owner: &str, at: &str, value: &Value) -> anyhow::Result<()> {
        let list = value
            .as_array()
            .with_context(|| format!("{owner}: {at} `harmonyos.querySchemes` must be an array"))?;
        for item in list {
            let raw = item.as_str().with_context(|| {
                format!("{owner}: {at} `harmonyos.querySchemes` entries must be strings")
            })?;
            let scheme = normalize_query_scheme(raw).with_context(|| {
                format!("{owner}: {at} `harmonyos.querySchemes`: invalid scheme {raw:?}")
            })?;
            if !self.meta.query_schemes.contains(&scheme) {
                self.meta.query_schemes.push(scheme);
            }
            if self.meta.query_schemes.len() > 50 {
                bail!(
                    "{owner}: {at} `harmonyos.querySchemes` exceeds HarmonyOS limit of 50 schemes"
                );
            }
        }
        Ok(())
    }

    fn merge_background_modes(
        &mut self,
        owner: &str,
        at: &str,
        value: &Value,
    ) -> anyhow::Result<()> {
        let list = value.as_array().with_context(|| {
            format!("{owner}: {at} `harmonyos.backgroundModes` must be an array")
        })?;
        for item in list {
            let raw = item.as_str().with_context(|| {
                format!("{owner}: {at} `harmonyos.backgroundModes` entries must be strings")
            })?;
            let mode = validate_background_mode(raw).with_context(|| {
                format!("{owner}: {at} `harmonyos.backgroundModes`: invalid mode {raw:?}")
            })?;
            if !self.meta.background_modes.contains(&mode) {
                self.meta.background_modes.push(mode);
            }
        }
        Ok(())
    }

    fn merge_metadata(&mut self, owner: &str, at: &str, value: &Value) -> anyhow::Result<()> {
        let list = value
            .as_array()
            .with_context(|| format!("{owner}: {at} `harmonyos.metadata` must be an array"))?;
        for item in list {
            let obj = item.as_object().with_context(|| {
                format!("{owner}: {at} `harmonyos.metadata` entries must be tables")
            })?;
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 255 && !s.contains('\0'))
                .with_context(|| {
                    format!("{owner}: {at} `harmonyos.metadata` entry requires a valid non-empty `name` (<= 255 chars)")
                })?
                .to_owned();
            let val = match obj.get("value") {
                None => None,
                Some(v) => Some(
                    v.as_str()
                        .with_context(|| {
                            format!("{owner}: {at} `harmonyos.metadata` `{name}`: `value` must be a string")
                        })?
                        .to_owned(),
                ),
            };
            let resource = match obj.get("resource") {
                None => None,
                Some(v) => Some(
                    v.as_str()
                        .with_context(|| {
                            format!("{owner}: {at} `harmonyos.metadata` `{name}`: `resource` must be a string")
                        })?
                        .to_owned(),
                ),
            };
            if val.is_none() && resource.is_none() {
                bail!("{owner}: {at} `harmonyos.metadata` `{name}` must set `value` or `resource`");
            }
            for k in obj.keys() {
                if !matches!(k.as_str(), "name" | "value" | "resource") {
                    bail!("{owner}: {at} `harmonyos.metadata` `{name}`: unknown key `{k}`");
                }
            }
            let entry = MetadataItem {
                name: name.clone(),
                value: val,
                resource,
            };
            let owner_key = format!("harmonyos.metadata.{name}");
            match self.meta.metadata.iter().find(|m| m.name == name) {
                None => {
                    self.owners.insert(owner_key, owner.to_owned());
                    self.meta.metadata.push(entry);
                }
                Some(existing) if *existing == entry => {}
                Some(_) => {
                    let first = self
                        .owners
                        .get(&owner_key)
                        .map_or("another crate", String::as_str)
                        .to_owned();
                    self.clashes.push(Clash {
                        kind: "harmonyos.metadata",
                        key: name,
                        first,
                        second: owner.to_owned(),
                    });
                }
            }
        }
        Ok(())
    }

    fn merge_abilities(
        &mut self,
        owner: &str,
        dir: Option<&Path>,
        at: &str,
        value: &Value,
        extension: bool,
        is_app: bool,
    ) -> anyhow::Result<()> {
        let kind = if extension {
            "harmonyos.extensionAbilities"
        } else {
            "harmonyos.abilities"
        };
        let list = value
            .as_array()
            .with_context(|| format!("{owner}: {at} `{kind}` must be an array"))?;
        let target = if extension {
            &mut self.meta.extension_abilities
        } else {
            &mut self.meta.abilities
        };
        for item in list {
            let obj = item
                .as_object()
                .with_context(|| format!("{owner}: {at} `{kind}` entries must be tables"))?;
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .with_context(|| {
                    format!("{owner}: {at} `{kind}` entry requires a non-empty `name`")
                })?;
            if !extension && name == "EntryAbility" {
                bail!("{owner}: {at} `{kind}`: `EntryAbility` is owned by NSH");
            }
            let src_entry = obj
                .get("srcEntry")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .with_context(|| {
                    format!("{owner}: {at} `{kind}` `{name}` requires a non-empty `srcEntry`")
                })?;
            let dest_rel = normalize_ets_entry(src_entry).with_context(|| {
                format!("{owner}: {at} `{kind}` `{name}`: invalid `srcEntry` {src_entry:?}")
            })?;
            if extension {
                let ext_type = obj
                    .get("type")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .with_context(|| {
                        format!("{owner}: {at} `{kind}` `{name}` requires a non-empty `type`")
                    })?;
                if ext_type == "dataShare"
                    && obj
                        .get("uri")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .is_none()
                {
                    bail!(
                        "{owner}: {at} `{kind}` `{name}`: `dataShare` extensionAbility requires a non-empty `uri`"
                    );
                }
            }
            let mut cleaned = obj.clone();
            let staged_src = if let Some(raw_file) = cleaned.remove("srcFile") {
                let rel = raw_file
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .with_context(|| {
                        format!(
                            "{owner}: {at} `{kind}` `{name}`: `srcFile` must be a non-empty path string"
                        )
                    })?;
                Some(resolve_local_file(
                    owner, at, kind, name, "srcFile", rel, dir, is_app,
                )?)
            } else {
                dir.and_then(|d| {
                    let direct = d.join(&dest_rel);
                    if direct.is_file() {
                        return Some(direct.canonicalize().unwrap_or(direct));
                    }
                    let under_ohos = d.join("ohos").join(&dest_rel);
                    if under_ohos.is_file() {
                        return Some(under_ohos.canonicalize().unwrap_or(under_ohos));
                    }
                    None
                })
            };

            let owner_key = format!("{kind}.{name}");
            match target
                .iter()
                .find(|a| a.get("name").and_then(Value::as_str) == Some(name))
            {
                None => {
                    self.owners.insert(owner_key, owner.to_owned());
                    target.push(cleaned);
                    if let Some(src_path) = staged_src {
                        self.meta.ability_sources.insert(dest_rel, src_path);
                    }
                }
                Some(existing) if existing == &cleaned => {
                    if let Some(src_path) = staged_src {
                        self.meta
                            .ability_sources
                            .entry(dest_rel)
                            .or_insert(src_path);
                    }
                }
                Some(_) => {
                    let first = self
                        .owners
                        .get(&owner_key)
                        .map_or("another crate", String::as_str)
                        .to_owned();
                    self.clashes.push(Clash {
                        kind,
                        key: name.to_owned(),
                        first,
                        second: owner.to_owned(),
                    });
                }
            }
        }
        Ok(())
    }

    fn merge_dependencies(
        &mut self,
        owner: &str,
        dir: Option<&Path>,
        at: &str,
        value: &Value,
        is_app: bool,
    ) -> anyhow::Result<()> {
        let table = value.as_object().with_context(|| {
            format!(
                "{owner}: {at} `harmonyos.dependencies` must be a table of package -> version/path"
            )
        })?;
        for (pkg, spec) in table {
            validate_ohpm_package_name(pkg)
                .with_context(|| format!("{owner}: {at} `harmonyos.dependencies`"))?;
            if matches!(
                pkg.as_str(),
                "@nsh/harmonyos" | "libnsh_platform_harmonyos.so"
            ) {
                bail!("{owner}: {at} `harmonyos.dependencies.{pkg}` is set by NSH itself");
            }
            let spec = spec
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .with_context(|| {
                    format!(
                        "{owner}: {at} `harmonyos.dependencies.{pkg}` must be a non-empty string"
                    )
                })?;
            let dep = parse_ohpm_dep(owner, at, pkg, spec, dir, is_app)?;
            let owner_key = format!("harmonyos.dependencies.{pkg}");
            match self.meta.dependencies.get(pkg) {
                None => {
                    self.owners.insert(owner_key, owner.to_owned());
                    self.meta.dependencies.insert(pkg.clone(), dep);
                }
                Some(existing) if *existing == dep => {}
                Some(_) => {
                    let first = self
                        .owners
                        .get(&owner_key)
                        .map_or("another crate", String::as_str)
                        .to_owned();
                    self.clashes.push(Clash {
                        kind: "harmonyos.dependencies",
                        key: pkg.clone(),
                        first,
                        second: owner.to_owned(),
                    });
                }
            }
        }
        Ok(())
    }

    fn merge_strings(
        &mut self,
        owner: &str,
        at: &str,
        value: &Value,
        is_app: bool,
    ) -> anyhow::Result<()> {
        let table = value.as_object().with_context(|| {
            format!(
                "{owner}: {at} `harmonyos.strings` must be a table of name -> text or locale -> {{ name -> text }}"
            )
        })?;
        for (key, entry) in table {
            if let Some(text) = entry.as_str() {
                self.insert_string(owner, at, None, key, text, is_app)?;
            } else if let Some(locale_table) = entry.as_object() {
                let locale = normalize_locale_qualifier(key).with_context(|| {
                    format!("{owner}: {at} `harmonyos.strings.{key}`: invalid locale qualifier")
                })?;
                let target_locale = (locale != "base").then_some(locale.as_str());
                for (res_key, res_val) in locale_table {
                    let text = res_val.as_str().with_context(|| {
                        format!(
                            "{owner}: {at} `harmonyos.strings.{key}.{res_key}` must be a string"
                        )
                    })?;
                    self.insert_string(owner, at, target_locale, res_key, text, is_app)?;
                }
            } else {
                bail!(
                    "{owner}: {at} `harmonyos.strings.{key}` must be a string or a per-locale table of name -> text"
                );
            }
        }
        Ok(())
    }

    fn insert_string(
        &mut self,
        owner: &str,
        at: &str,
        locale: Option<&str>,
        key: &str,
        text: &str,
        is_app: bool,
    ) -> anyhow::Result<()> {
        let scope = match locale {
            Some(loc) => format!("harmonyos.strings.{loc}"),
            None => "harmonyos.strings".to_owned(),
        };
        validate_resource_name(key).with_context(|| format!("{owner}: {at} `{scope}`"))?;
        if key == "app_name"
            || (!is_app
                && (key == "nsh_microphone_reason"
                    || key == "nsh_location_reason"
                    || key.starts_with("nsh_perm_")))
        {
            bail!("{owner}: {at} `{scope}.{key}` is a key NSH sets itself");
        }
        let (owner_key, clash_key, existing) = match locale {
            None => (
                format!("harmonyos.strings.{key}"),
                key.to_owned(),
                self.meta.strings.get(key).map(String::as_str),
            ),
            Some(loc) => (
                format!("harmonyos.strings.{loc}.{key}"),
                format!("{loc}.{key}"),
                self.meta
                    .localized_strings
                    .get(loc)
                    .and_then(|map| map.get(key))
                    .map(String::as_str),
            ),
        };
        match existing {
            None => {
                self.owners.insert(owner_key, owner.to_owned());
                match locale {
                    None => {
                        self.meta.strings.insert(key.to_owned(), text.to_owned());
                    }
                    Some(loc) => {
                        self.meta
                            .localized_strings
                            .entry(loc.to_owned())
                            .or_default()
                            .insert(key.to_owned(), text.to_owned());
                    }
                }
            }
            Some(prev) if prev == text => {}
            Some(_) => {
                let first = self
                    .owners
                    .get(&owner_key)
                    .map_or("another crate", String::as_str)
                    .to_owned();
                self.clashes.push(Clash {
                    kind: "harmonyos.strings",
                    key: clash_key,
                    first,
                    second: owner.to_owned(),
                });
            }
        }
        Ok(())
    }

    fn merge_providers(
        &mut self,
        owner: &str,
        at: &str,
        field: &str,
        value: &Value,
    ) -> anyhow::Result<()> {
        if let Some(raw) = value.as_str() {
            let spec = validate_provider_specifier(raw)
                .with_context(|| format!("{owner}: {at} `harmonyos.{field}`"))?;
            self.set_provider_slot(owner, "all", spec);
            return Ok(());
        }
        let table = value.as_object().with_context(|| {
            format!(
                "{owner}: {at} `harmonyos.{field}` must be a module specifier string or a table of capability -> module specifier"
            )
        })?;
        for (slot, raw) in table {
            if !matches!(
                slot.as_str(),
                "all" | "share" | "trash" | "speech" | "tray" | "push"
            ) {
                bail!(
                    "{owner}: {at} `harmonyos.{field}`: unknown capability `{slot}` (expected `all`, `share`, `trash`, `speech`, `tray`, or `push`)"
                );
            }
            let raw_str = raw.as_str().with_context(|| {
                format!("{owner}: {at} `harmonyos.{field}.{slot}` must be a non-empty module specifier string")
            })?;
            let spec = validate_provider_specifier(raw_str)
                .with_context(|| format!("{owner}: {at} `harmonyos.{field}.{slot}`"))?;
            self.set_provider_slot(owner, slot, spec);
        }
        Ok(())
    }

    fn set_provider_slot(&mut self, owner: &str, slot: &str, spec: String) {
        let owner_key = format!("harmonyos.providers.{slot}");
        match self.meta.providers.get(slot) {
            None => {
                self.owners.insert(owner_key, owner.to_owned());
                self.meta.providers.set(slot, spec);
            }
            Some(existing) if existing == spec => {}
            Some(_) => {
                let first = self
                    .owners
                    .get(&owner_key)
                    .map_or("another crate", String::as_str)
                    .to_owned();
                self.clashes.push(Clash {
                    kind: "harmonyos.providers",
                    key: slot.to_owned(),
                    first,
                    second: owner.to_owned(),
                });
            }
        }
    }
}

pub(crate) fn split_provider_specifier(spec: &str) -> (&str, Option<&str>) {
    match spec.split_once('#') {
        Some((module_path, "default")) => (module_path, None),
        Some((module_path, export_name)) => (module_path, Some(export_name)),
        None => (spec, None),
    }
}

/// Extracts the ohpm package name (`"@scope/pkg"` or `"pkg"`) when `module_path`
/// refers to an ohpm package rather than a built-in ROM/SDK kit (`"@ohos.*"`,
/// `"@kit.*"`, `"@hms.*"`, `"@vendor.*"`).
pub(crate) fn provider_ohpm_package(module_path: &str) -> Option<String> {
    if let Some(rest) = module_path.strip_prefix('@') {
        let (scope, after_scope) = rest.split_once('/')?;
        let pkg = after_scope.split('/').next().unwrap_or(after_scope);
        Some(format!("@{scope}/{pkg}"))
    } else {
        Some(
            module_path
                .split('/')
                .next()
                .unwrap_or(module_path)
                .to_owned(),
        )
    }
}

fn is_valid_ident(ident: &str) -> bool {
    let mut chars = ident.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '_' | '$'))
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$'))
}

fn validate_provider_specifier(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || trimmed.contains("..") {
        bail!("invalid provider module specifier {raw:?}");
    }
    let (module_path, export_name) = match trimmed.split_once('#') {
        Some((m, e)) => {
            if e.is_empty() || e.contains('#') || !is_valid_ident(e) {
                bail!(
                    "invalid provider export name {e:?} in {raw:?} (expected `module#exportName`)"
                );
            }
            (m, (e != "default").then_some(e))
        }
        None => (trimmed, None),
    };
    if module_path.is_empty()
        || module_path.len() > 214
        || module_path.starts_with('/')
        || module_path.ends_with('/')
        || module_path.contains("//")
        || !module_path
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '/' | '.' | '-' | '_' | ':'))
    {
        bail!("invalid provider module specifier {raw:?}");
    }
    if let Some(rest) = module_path.strip_prefix('@')
        && !rest.contains('/')
        && !rest.contains('.')
    {
        bail!(
            "invalid scoped provider module specifier {raw:?} (expected `@scope/pkg` or `@kit.Name`)"
        );
    }
    let pkg_root = provider_ohpm_package(module_path);
    if matches!(
        pkg_root.as_deref().unwrap_or(module_path),
        "@nsh/harmonyos" | "libnsh_platform_harmonyos.so"
    ) {
        bail!("provider module specifier {raw:?} cannot reference NSH itself");
    }
    Ok(match export_name {
        Some(export) => format!("{module_path}#{export}"),
        None => module_path.to_owned(),
    })
}

/// Normalizes a BCP 47 or OpenHarmony locale qualifier (such as `zh-CN`,
/// `zh_CN`, `zh-Hans-CN`, `en-US`, `es-419`, `ja`, or `base`) to OpenHarmony's
/// canonical `resources/<qualifier>` directory name (`zh_CN`, `zh_Hans_CN`,
/// `en_US`, `es_419`, `ja`, `base`).
pub(crate) fn normalize_locale_qualifier(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if trimmed == "base" {
        return Ok("base".to_owned());
    }
    if trimmed.is_empty()
        || !trimmed.is_ascii()
        || trimmed.starts_with(['_', '-'])
        || trimmed.ends_with(['_', '-'])
    {
        bail!(
            "invalid locale {raw:?} (expected `base` or an OpenHarmony/BCP-47 locale like `zh_CN`, `zh-CN`, `en_US`, `zh_Hans_CN`)"
        );
    }
    let parts: Vec<&str> = trimmed.split(['_', '-']).collect();
    if parts.is_empty() || parts.len() > 3 || parts.iter().any(|p| p.is_empty()) {
        bail!(
            "invalid locale {raw:?} (expected `base` or `language[_Script][_REGION]` like `zh_CN`, `en_US`, `zh_Hans_CN`)"
        );
    }
    let lang = parts[0];
    if !(2..=3).contains(&lang.len()) || !lang.bytes().all(|b| b.is_ascii_alphabetic()) {
        bail!("invalid locale language subtag {lang:?} in {raw:?}");
    }
    let lang = lang.to_ascii_lowercase();
    let format_script = |s: &str| -> String {
        let mut chars = s.chars();
        let mut out = String::with_capacity(s.len());
        if let Some(first) = chars.next() {
            out.push(first.to_ascii_uppercase());
            for c in chars {
                out.push(c.to_ascii_lowercase());
            }
        }
        out
    };
    let is_script = |s: &str| s.len() == 4 && s.bytes().all(|b| b.is_ascii_alphabetic());
    let is_region = |s: &str| {
        (s.len() == 2 && s.bytes().all(|b| b.is_ascii_alphabetic()))
            || (s.len() == 3 && s.bytes().all(|b| b.is_ascii_digit()))
    };
    match parts.as_slice() {
        [_] => Ok(lang),
        [_, second] => {
            if is_script(second) {
                Ok(format!("{lang}_{}", format_script(second)))
            } else if is_region(second) {
                Ok(format!("{lang}_{}", second.to_ascii_uppercase()))
            } else {
                bail!("invalid locale script or region subtag {second:?} in {raw:?}");
            }
        }
        [_, script, region] => {
            if !is_script(script) {
                bail!("invalid locale script subtag {script:?} in {raw:?}");
            }
            if !is_region(region) {
                bail!("invalid locale region subtag {region:?} in {raw:?}");
            }
            Ok(format!(
                "{lang}_{}_{}",
                format_script(script),
                region.to_ascii_uppercase()
            ))
        }
        _ => unreachable!(),
    }
}

/// Returns whether `qualifier` is a canonical non-`base` OpenHarmony locale
/// qualifier directory name safe to join under `entry/src/main/resources/`.
pub(crate) fn is_safe_locale_qualifier(qualifier: &str) -> bool {
    qualifier != "base"
        && normalize_locale_qualifier(qualifier).is_ok_and(|normalized| normalized == qualifier)
}

/// Fills mandatory HarmonyOS `user_grant` `reason` and `usedScene` defaults when
/// an app or crate explicitly opts into `ohos.permission.READ_IMAGEVIDEO` using
/// bare shorthand (avoiding `hvigor` PreBuild `00303218 Configuration Error`)
/// without ever auto-injecting the permission when undeclared.
pub(crate) fn apply_read_imagevideo_defaults(permissions: &mut [Permission]) {
    for perm in permissions
        .iter_mut()
        .filter(|p| p.name == "ohos.permission.READ_IMAGEVIDEO")
    {
        if perm.reason.is_none() {
            perm.reason = Some("Allow access to your recent photos.".to_owned());
        }
        if perm.used_scene.is_none() {
            perm.used_scene = Some(UsedScene {
                abilities: vec!["EntryAbility".to_owned()],
                when: "inuse".to_owned(),
            });
        }
    }
}

/// Deterministic `string.json` resource key for a permission's plain-text reason.
pub(crate) fn permission_reason_key(permission_name: &str) -> String {
    let suffix = permission_name
        .strip_prefix("ohos.permission.")
        .unwrap_or(permission_name);
    let mut out = String::from("nsh_perm_");
    for c in suffix.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else {
            out.push('_');
        }
    }
    out
}

fn parse_permission(
    owner: &str,
    at: &str,
    value: &Value,
    warnings: &mut Vec<String>,
) -> anyhow::Result<Permission> {
    if let Some(raw) = value.as_str() {
        let name = normalize_permission_name(owner, at, raw, warnings)?;
        return Ok(Permission {
            name,
            reason: None,
            localized_reasons: BTreeMap::new(),
            used_scene: None,
        });
    }
    let obj = value.as_object().with_context(|| {
        format!("{owner}: {at} `harmonyos.permissions` entries must be strings or tables")
    })?;
    for k in obj.keys() {
        if !matches!(
            k.as_str(),
            "name" | "reason" | "usedScene" | "abilities" | "when"
        ) {
            bail!("{owner}: {at} `harmonyos.permissions`: unknown key `{k}`");
        }
    }
    let raw_name = obj
        .get("name")
        .and_then(Value::as_str)
        .with_context(|| format!("{owner}: {at} `harmonyos.permissions` entry requires `name`"))?;
    let name = normalize_permission_name(owner, at, raw_name, warnings)?;

    let (reason, localized_reasons) = match obj.get("reason") {
        None => (None, BTreeMap::new()),
        Some(Value::String(raw)) => {
            let s = raw.trim();
            if s.is_empty() {
                bail!(
                    "{owner}: {at} `harmonyos.permissions` `{name}`: `reason` must be a non-empty string or a table of locale -> text"
                );
            }
            if let Some(res_key) = s.strip_prefix("$string:") {
                validate_resource_name(res_key).with_context(|| {
                    format!("{owner}: {at} `harmonyos.permissions` `{name}`: invalid `reason` resource {s:?}")
                })?;
            }
            (Some(s.to_owned()), BTreeMap::new())
        }
        Some(Value::Object(map)) => {
            if map.is_empty() {
                bail!(
                    "{owner}: {at} `harmonyos.permissions` `{name}`: localized `reason` table must not be empty"
                );
            }
            let mut base_reason = None;
            let mut localized = BTreeMap::new();
            for (raw_locale, val) in map {
                let locale = normalize_locale_qualifier(raw_locale).with_context(|| {
                    format!("{owner}: {at} `harmonyos.permissions` `{name}`: invalid `reason` locale {raw_locale:?}")
                })?;
                let text = val
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .with_context(|| {
                        format!(
                            "{owner}: {at} `harmonyos.permissions` `{name}`: `reason.{raw_locale}` must be a non-empty string"
                        )
                    })?;
                if text.starts_with("$string:") {
                    bail!(
                        "{owner}: {at} `harmonyos.permissions` `{name}`: `reason.{raw_locale}` must be plain text (for `$string:...` references, put translations under `harmonyos.strings`)"
                    );
                }
                if locale == "base" {
                    if base_reason.replace(text.to_owned()).is_some() {
                        bail!(
                            "{owner}: {at} `harmonyos.permissions` `{name}`: duplicate `base` entry in `reason`"
                        );
                    }
                } else if localized.insert(locale.clone(), text.to_owned()).is_some() {
                    bail!(
                        "{owner}: {at} `harmonyos.permissions` `{name}`: duplicate locale `{locale}` in `reason`"
                    );
                }
            }
            let base = base_reason.with_context(|| {
                format!(
                    "{owner}: {at} `harmonyos.permissions` `{name}`: localized `reason` table must include a `base` fallback entry"
                )
            })?;
            (Some(base), localized)
        }
        Some(_) => bail!(
            "{owner}: {at} `harmonyos.permissions` `{name}`: `reason` must be a non-empty string or a table of locale -> text"
        ),
    };

    let used_scene = parse_used_scene(owner, at, &name, obj, reason.is_some())?;
    Ok(Permission {
        name,
        reason,
        localized_reasons,
        used_scene,
    })
}

fn parse_used_scene(
    owner: &str,
    at: &str,
    name: &str,
    obj: &Map<String, Value>,
    has_reason: bool,
) -> anyhow::Result<Option<UsedScene>> {
    let scene_obj = match obj.get("usedScene") {
        None => None,
        Some(v) => Some(v.as_object().with_context(|| {
            format!("{owner}: {at} `harmonyos.permissions` `{name}`: `usedScene` must be a table")
        })?),
    };
    if scene_obj.is_some() && (obj.contains_key("abilities") || obj.contains_key("when")) {
        bail!(
            "{owner}: {at} `harmonyos.permissions` `{name}`: use either `usedScene` or top-level `abilities`/`when`, not both"
        );
    }
    let abilities_val = scene_obj
        .and_then(|s| s.get("abilities"))
        .or_else(|| obj.get("abilities"));
    let when_val = scene_obj
        .and_then(|s| s.get("when"))
        .or_else(|| obj.get("when"));

    if scene_obj.is_none() && abilities_val.is_none() && when_val.is_none() {
        return Ok(has_reason.then(|| UsedScene {
            abilities: vec!["EntryAbility".to_owned()],
            when: "inuse".to_owned(),
        }));
    }
    if !has_reason {
        bail!(
            "{owner}: {at} `harmonyos.permissions` `{name}`: `usedScene` / `abilities` / `when` requires a `reason`"
        );
    }

    if let Some(s) = scene_obj {
        for k in s.keys() {
            if !matches!(k.as_str(), "abilities" | "when") {
                bail!(
                    "{owner}: {at} `harmonyos.permissions` `{name}`: unknown `usedScene` key `{k}`"
                );
            }
        }
    }

    let raw_abilities = match abilities_val {
        None => vec!["EntryAbility".to_owned()],
        Some(v) => v
            .as_array()
            .and_then(|a| {
                a.iter()
                    .map(|item| {
                        item.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .filter(|list| !list.is_empty())
            .with_context(|| {
                format!("{owner}: {at} `harmonyos.permissions` `{name}`: `abilities` must be a non-empty list of strings")
            })?,
    };
    let mut abilities = Vec::with_capacity(raw_abilities.len());
    for ability in raw_abilities {
        if !abilities.contains(&ability) {
            abilities.push(ability);
        }
    }
    let when = match when_val {
        None => "inuse".to_owned(),
        Some(v) => {
            let w = v.as_str().with_context(|| {
                format!("{owner}: {at} `harmonyos.permissions` `{name}`: `when` must be \"inuse\" or \"always\"")
            })?;
            if !matches!(w, "inuse" | "always") {
                bail!(
                    "{owner}: {at} `harmonyos.permissions` `{name}`: `when` must be \"inuse\" or \"always\", not {w:?}"
                );
            }
            w.to_owned()
        }
    };
    Ok(Some(UsedScene { abilities, when }))
}

fn normalize_permission_name(
    owner: &str,
    at: &str,
    raw: &str,
    warnings: &mut Vec<String>,
) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
    {
        bail!("{owner}: {at} `harmonyos.permissions`: invalid permission name {raw:?}");
    }
    if trimmed.contains('.') {
        Ok(trimmed.to_owned())
    } else {
        if trimmed.chars().any(|c| c.is_ascii_lowercase()) {
            warnings.push(format!(
                "{owner}: {at} `harmonyos.permissions`: bare permission `{trimmed}` contains lowercase letters (expected e.g. `CAMERA` or `ohos.permission.CAMERA`)"
            ));
        }
        Ok(format!("ohos.permission.{trimmed}"))
    }
}

fn normalize_query_scheme(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if trimmed.len() > 128 {
        bail!("scheme exceeds 128 characters");
    }
    let mut chars = trimmed.chars();
    let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !valid {
        bail!(
            "scheme must start with an ASCII letter and contain only letters, digits, `+`, `-`, `.`"
        );
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn validate_background_mode(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        bail!("background mode must be 1..=128 characters");
    }
    let mut chars = trimmed.chars();
    let valid = chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_alphanumeric());
    if !valid {
        bail!(
            "background mode must start with a lowercase ASCII letter and contain only ASCII letters and digits"
        );
    }
    Ok(trimmed.to_owned())
}

fn valid_ohpm_segment(seg: &str) -> bool {
    let mut bytes = seg.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !seg.contains("..")
}

fn validate_ohpm_package_name(name: &str) -> anyhow::Result<()> {
    if name.is_empty()
        || name.len() > 214
        || name.contains('\0')
        || name.contains('\\')
        || name.contains("..")
        || name.starts_with('/')
        || name.ends_with('/')
    {
        bail!("invalid ohpm package name {name:?}");
    }
    let slashes = name.matches('/').count();
    if let Some(rest) = name.strip_prefix('@') {
        if slashes != 1 {
            bail!("scoped ohpm package name {name:?} must be `@scope/name`");
        }
        let (scope, pkg) = rest.split_once('/').unwrap();
        if !valid_ohpm_segment(scope) || !valid_ohpm_segment(pkg) {
            bail!("invalid scoped ohpm package name {name:?}");
        }
    } else if slashes > 0 || !valid_ohpm_segment(name) {
        bail!("invalid ohpm package name {name:?}");
    }
    Ok(())
}

fn normalize_ets_entry(src_entry: &str) -> anyhow::Result<String> {
    let trimmed = src_entry.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        bail!("must be a clean `./ets/.../*.ets` path");
    }
    let rel = trimmed.strip_prefix("./").unwrap_or(trimmed);
    if !rel.starts_with("ets/") || !rel.ends_with(".ets") {
        bail!("must point to an `.ets` file under `./ets/`");
    }
    let path = Path::new(rel);
    if path.is_absolute()
        || path.components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        })
    {
        bail!("must not escape `entry/src/main/ets/`");
    }
    if matches!(
        rel,
        "ets/entryability/EntryAbility.ets"
            | "ets/entryabilitystage/EntryAbilityStage.ets"
            | "ets/pages/Index.ets"
    ) {
        bail!("`{rel}` is reserved by NSH");
    }
    Ok(rel.to_owned())
}

#[allow(clippy::too_many_arguments)]
fn resolve_local_file(
    owner: &str,
    at: &str,
    kind: &str,
    name: &str,
    field: &str,
    rel: &str,
    base_dir: Option<&Path>,
    is_app: bool,
) -> anyhow::Result<PathBuf> {
    if rel.contains('\0') {
        bail!("{owner}: {at} `{kind}` `{name}`: invalid `{field}`");
    }
    let rel_path = Path::new(rel);
    if !is_app
        && (rel_path.is_absolute()
            || rel_path.components().any(|c| {
                matches!(
                    c,
                    std::path::Component::ParentDir
                        | std::path::Component::RootDir
                        | std::path::Component::Prefix(_)
                )
            }))
    {
        bail!(
            "{owner}: {at} `{kind}` `{name}`: `{field}` ({rel:?}) must be a relative path inside the crate directory"
        );
    }
    let path = if rel_path.is_absolute() {
        rel_path.to_path_buf()
    } else {
        let dir = base_dir.with_context(|| {
            format!("{owner}: {at} `{kind}` `{name}`: no base directory for `{field}` {rel:?}")
        })?;
        dir.join(rel_path)
    };
    if let Some(dir) = base_dir
        && dir.exists()
    {
        if !path.is_file() {
            bail!(
                "{owner}: {at} `{kind}` `{name}`: `{field}` not found at {}",
                path.display()
            );
        }
        let resolved = path.canonicalize().unwrap_or(path);
        if !is_app {
            let root = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
            if !resolved.starts_with(&root) {
                bail!(
                    "{owner}: {at} `{kind}` `{name}`: `{field}` resolves outside {}",
                    root.display()
                );
            }
        }
        return Ok(resolved);
    }
    Ok(path.canonicalize().unwrap_or(path))
}

fn validate_resource_name(name: &str) -> anyhow::Result<()> {
    let mut chars = name.chars();
    let valid = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !valid {
        bail!("invalid HarmonyOS string resource name {name:?}");
    }
    Ok(())
}

fn parse_ohpm_dep(
    owner: &str,
    at: &str,
    pkg: &str,
    spec: &str,
    base_dir: Option<&Path>,
    is_app: bool,
) -> anyhow::Result<OhpmDep> {
    let local_rel = if let Some(rest) = spec.strip_prefix("file:") {
        Some(rest)
    } else if spec.starts_with("./")
        || spec.starts_with("../")
        || spec.ends_with(".har")
        || spec.ends_with(".tgz")
    {
        Some(spec)
    } else {
        None
    };
    if let Some(rel) = local_rel {
        if rel.is_empty() || rel.contains('\0') {
            bail!("{owner}: {at} `harmonyos.dependencies.{pkg}`: empty file path");
        }
        let rel_path = Path::new(rel);
        if !is_app
            && (rel_path.is_absolute()
                || rel_path.components().any(|c| {
                    matches!(
                        c,
                        std::path::Component::ParentDir
                            | std::path::Component::RootDir
                            | std::path::Component::Prefix(_)
                    )
                }))
        {
            bail!(
                "{owner}: {at} `harmonyos.dependencies.{pkg}`: local path {rel:?} must stay inside the crate directory"
            );
        }
        let path = if rel_path.is_absolute() {
            PathBuf::from(rel)
        } else {
            let dir = base_dir.with_context(|| {
                format!("{owner}: {at} `harmonyos.dependencies.{pkg}`: no base directory for local path {rel:?}")
            })?;
            dir.join(rel_path)
        };
        if let Some(dir) = base_dir
            && dir.exists()
        {
            if !path.exists() {
                bail!(
                    "{owner}: {at} `harmonyos.dependencies.{pkg}`: local package not found at {}",
                    path.display()
                );
            }
            let resolved = path.canonicalize().unwrap_or(path);
            if !is_app {
                let root = dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf());
                if !resolved.starts_with(&root) {
                    bail!(
                        "{owner}: {at} `harmonyos.dependencies.{pkg}`: local path resolves outside {}",
                        root.display()
                    );
                }
            }
            return Ok(OhpmDep::LocalPath(resolved));
        }
        let resolved = path.canonicalize().unwrap_or(path);
        Ok(OhpmDep::LocalPath(resolved))
    } else {
        Ok(OhpmDep::Version(spec.to_owned()))
    }
}

/// The crate's own directory, or the original one when `dir` is a crate the
/// runner rewrote for another NSH minor (it writes `nsh-source-dir` there).
fn original_source_dir(dir: &Path) -> PathBuf {
    std::fs::read_to_string(dir.join("nsh-source-dir"))
        .ok()
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| dir.to_path_buf())
}

/// Loads `[package.metadata.nsh]` from the original crate manifest at
/// `orig_dir/Cargo.toml` when a retargeted manifest omitted `[package.metadata]`.
fn original_package_nsh_metadata(orig_dir: &Path) -> Option<Map<String, Value>> {
    let manifest = orig_dir.join("Cargo.toml");
    if !manifest.is_file() {
        return None;
    }
    let cargo = env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let out = Command::new(cargo)
        .args([
            "metadata",
            "--no-deps",
            "--format-version",
            "1",
            "--manifest-path",
        ])
        .arg(&manifest)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let json: Value = serde_json::from_slice(&out.stdout).ok()?;
    let target = manifest.canonicalize().unwrap_or(manifest);
    json["packages"]
        .as_array()?
        .iter()
        .find(|pkg| {
            pkg["manifest_path"].as_str().is_some_and(|p| {
                Path::new(p)
                    .canonicalize()
                    .unwrap_or_else(|_| PathBuf::from(p))
                    == target
            })
        })
        .and_then(|pkg| pkg["metadata"]["nsh"].as_object())
        .cloned()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde_json::json;

    use super::*;

    fn metadata(packages: &[(&str, &str, Value, &[&str])]) -> Value {
        let id = |name: &str| format!("path+file:///work/{name}#0.1.0");
        json!({
            "packages": packages.iter().map(|(name, manifest, metadata, _)| json!({
                "id": id(name),
                "name": name,
                "manifest_path": manifest,
                "metadata": metadata,
            })).collect::<Vec<_>>(),
            "resolve": { "nodes": packages.iter().map(|(name, _, _, features)| json!({
                "id": id(name),
                "features": features,
            })).collect::<Vec<_>>() },
        })
    }

    #[test]
    fn merges_only_enabled_features_and_ignores_other_platforms() {
        let extra = json!({
            "nsh": {
                "ios": { "infoPlist": { "NSCameraUsageDescription": "iOS camera" } },
                "android": { "permissions": ["CAMERA"] },
                "features": {
                    "camera": {
                        "harmonyos": {
                            "permissions": [
                                { "name": "CAMERA", "reason": "Take photos with the camera." }
                            ],
                            "querySchemes": ["Weixin"]
                        }
                    },
                    "push": {
                        "harmonyos": {
                            "metadata": [{ "name": "client_id", "value": "999" }],
                            "dependencies": { "@hms/push": "^1.0.0" }
                        }
                    }
                }
            }
        });
        let (on, warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            extra.clone(),
            &["camera"],
        )]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(on.camera_enabled);
        assert!(!on.speech_enabled);
        assert_eq!(on.meta.permissions.len(), 1);
        assert_eq!(on.meta.permissions[0].name, "ohos.permission.CAMERA");
        assert_eq!(
            on.meta.permissions[0].reason.as_deref(),
            Some("Take photos with the camera.")
        );
        assert_eq!(
            on.meta.permissions[0].used_scene,
            Some(UsedScene {
                abilities: vec!["EntryAbility".into()],
                when: "inuse".into(),
            })
        );
        assert_eq!(on.meta.query_schemes, vec!["weixin"]);
        assert!(on.meta.metadata.is_empty());
        assert!(on.meta.dependencies.is_empty());

        let (off, _) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            extra.clone(),
            &[],
        )]))
        .unwrap();
        assert_eq!(off.meta, HarmonyMeta::default());
        assert!(!off.speech_enabled);
        assert!(!off.location_enabled);
        assert!(!off.camera_enabled);
        assert!(!off.photos_enabled);
        assert!(!off.push_enabled);

        // Real `nsh-extra` `camera` declares no HarmonyOS permission (system cameraPicker
        // runs out-of-process without requiring `ohos.permission.CAMERA`).
        let (cam_no_perm, cam_warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            json!({ "nsh": { "features": { "camera": { "ios": { "infoPlist": { "NSCameraUsageDescription": "Camera" } } } } } }),
            &["camera"],
        )]))
        .unwrap();
        assert!(cam_warnings.is_empty(), "{cam_warnings:?}");
        assert!(cam_no_perm.camera_enabled);
        assert!(!cam_no_perm.speech_enabled);
        assert!(cam_no_perm.meta.permissions.is_empty());

        let (push, warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            extra.clone(),
            &["push"],
        )]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(push.push_enabled);
        assert!(!push.speech_enabled);

        let (speech, warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            extra.clone(),
            &["speech"],
        )]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(speech.speech_enabled);
        assert!(!speech.location_enabled);
        assert!(!speech.camera_enabled);
        assert!(!speech.photos_enabled);
        assert!(!speech.push_enabled);
        let mic = speech
            .meta
            .permissions
            .iter()
            .find(|p| p.name == "ohos.permission.MICROPHONE")
            .unwrap();
        assert_eq!(mic.reason.as_deref(), Some("$string:nsh_microphone_reason"));
        assert_eq!(
            mic.used_scene,
            Some(UsedScene {
                abilities: vec!["EntryAbility".into()],
                when: "inuse".into(),
            })
        );

        let (location, warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            extra.clone(),
            &["location"],
        )]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(!location.speech_enabled);
        assert!(location.location_enabled);
        assert_eq!(
            location
                .meta
                .permissions
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            vec![
                "ohos.permission.APPROXIMATELY_LOCATION",
                "ohos.permission.LOCATION",
            ]
        );
        for perm in &location.meta.permissions {
            assert_eq!(perm.reason.as_deref(), Some("$string:nsh_location_reason"));
            assert_eq!(
                perm.used_scene,
                Some(UsedScene {
                    abilities: vec!["EntryAbility".into()],
                    when: "inuse".into(),
                })
            );
        }

        let (photos, warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "nsh-extra",
            "/work/nsh-extra/Cargo.toml",
            extra,
            &["photos"],
        )]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(photos.photos_enabled);
        assert!(!photos.speech_enabled);
        // Critical HarmonyOS ACL rule: `READ_IMAGEVIDEO` must NEVER be auto-injected.
        assert!(
            !photos
                .meta
                .permissions
                .iter()
                .any(|p| p.name == "ohos.permission.READ_IMAGEVIDEO"),
            "READ_IMAGEVIDEO must not be auto-injected: {:?}",
            photos.meta.permissions
        );

        // When an app explicitly declares bare `"ohos.permission.READ_IMAGEVIDEO"`,
        // `apply` fills mandatory HarmonyOS `user_grant` `reason` and `usedScene` defaults
        // while preserving any explicit user reason / localized reasons / usedScene.
        let mut bare_app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "permissions": ["ohos.permission.READ_IMAGEVIDEO"]
                }
            }),
        )
        .unwrap();
        photos.apply(&mut bare_app).unwrap();
        let read_perm = bare_app
            .permissions
            .iter()
            .find(|p| p.name == "ohos.permission.READ_IMAGEVIDEO")
            .unwrap();
        assert_eq!(
            read_perm.reason.as_deref(),
            Some("Allow access to your recent photos.")
        );
        assert_eq!(
            read_perm.used_scene,
            Some(UsedScene {
                abilities: vec!["EntryAbility".into()],
                when: "inuse".into(),
            })
        );

        let mut custom_app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "permissions": [{
                        "name": "READ_IMAGEVIDEO",
                        "reason": {
                            "base": "Pick your recent photos.",
                            "zh-CN": "读取最近照片。"
                        },
                        "when": "always",
                        "abilities": ["EntryAbility", "GalleryAbility"]
                    }]
                }
            }),
        )
        .unwrap();
        photos.apply(&mut custom_app).unwrap();
        let custom_perm = custom_app
            .permissions
            .iter()
            .find(|p| p.name == "ohos.permission.READ_IMAGEVIDEO")
            .unwrap();
        assert_eq!(
            custom_perm.reason.as_deref(),
            Some("Pick your recent photos.")
        );
        assert_eq!(
            custom_perm
                .localized_reasons
                .get("zh_CN")
                .map(String::as_str),
            Some("读取最近照片。")
        );
        assert_eq!(
            custom_perm.used_scene,
            Some(UsedScene {
                abilities: vec!["EntryAbility".into(), "GalleryAbility".into()],
                when: "always".into(),
            })
        );
    }

    #[test]
    fn rejects_duplicate_nsh_extra_instances_and_records_matching_local_path() {
        let dup = json!({
            "packages": [
                {
                    "id": "path+file:///work/old/nsh-extra#0.10.0",
                    "name": "nsh-extra",
                    "version": "0.10.0",
                    "source": null,
                    "manifest_path": "/work/old/nsh-extra/Cargo.toml",
                    "metadata": {}
                },
                {
                    "id": "registry+https://github.com/rust-lang/crates.io-index#nsh-extra@0.11.0",
                    "name": "nsh-extra",
                    "version": "0.11.0",
                    "source": "registry+https://github.com/rust-lang/crates.io-index",
                    "manifest_path": "/cargo/nsh-extra-0.11.0/Cargo.toml",
                    "metadata": {}
                }
            ],
            "resolve": {
                "nodes": [
                    { "id": "path+file:///work/old/nsh-extra#0.10.0", "features": ["camera"] },
                    { "id": "registry+https://github.com/rust-lang/crates.io-index#nsh-extra@0.11.0", "features": ["camera"] }
                ]
            }
        });
        let err = ModuleMeta::from_metadata(&dup).unwrap_err().to_string();
        assert!(err.contains("2 copies of `nsh-extra`"), "{err}");
        assert!(err.contains("0.10.0 (path)"), "{err}");
        assert!(err.contains("0.11.0 (registry+"), "{err}");

        let local_011 = json!({
            "packages": [{
                "id": "path+file:///work/local/nsh-extra#0.11.0",
                "name": "nsh-extra",
                "version": env!("CARGO_PKG_VERSION"),
                "source": null,
                "manifest_path": "/work/local/nsh-extra/Cargo.toml",
                "metadata": {}
            }],
            "resolve": {
                "nodes": [{
                    "id": "path+file:///work/local/nsh-extra#0.11.0",
                    "features": ["camera"]
                }]
            }
        });
        let (meta, _) = ModuleMeta::from_metadata(&local_011).unwrap();
        assert!(meta.camera_enabled);
        assert_eq!(
            meta.extra_local_dir,
            Some(PathBuf::from("/work/local/nsh-extra"))
        );
    }

    #[test]
    fn clashes_fail_until_settled_by_app_nsh_json() {
        let a = json!({
            "nsh": {
                "harmonyos": {
                    "permissions": [{ "name": "CAMERA", "reason": "Crate A reason" }],
                    "metadata": [{ "name": "client_id", "value": "aaa" }],
                    "dependencies": { "@ohos/lottie": "^2.0.0" }
                }
            }
        });
        let b = json!({
            "nsh": {
                "harmonyos": {
                    "permissions": [{ "name": "ohos.permission.CAMERA", "reason": "Crate B reason" }],
                    "metadata": [{ "name": "client_id", "value": "bbb" }],
                    "dependencies": { "@ohos/lottie": "^3.0.0" }
                }
            }
        });
        let (meta, _) = ModuleMeta::from_metadata(&metadata(&[
            ("crate-a", "/work/a/Cargo.toml", a, &[]),
            ("crate-b", "/work/b/Cargo.toml", b, &[]),
        ]))
        .unwrap();

        let err = meta
            .apply(&mut HarmonyMeta::default())
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("crate-a and crate-b") && err.contains("ohos.permission.CAMERA"),
            "{err}"
        );

        let mut app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "permissions": [{ "name": "CAMERA", "reason": "App camera reason" }],
                    "metadata": [{ "name": "client_id", "value": "app-id" }],
                    "dependencies": { "@ohos/lottie": "^2.1.0" }
                }
            }),
        )
        .unwrap();
        meta.apply(&mut app).unwrap();
        assert_eq!(
            app.permissions[0].reason.as_deref(),
            Some("App camera reason")
        );
        assert_eq!(app.metadata[0].value.as_deref(), Some("app-id"));
        assert_eq!(
            app.dependencies.get("@ohos/lottie"),
            Some(&OhpmDep::Version("^2.1.0".into()))
        );
    }

    #[test]
    fn validates_reserved_names_and_bad_entries() {
        let run = |hm: Value| {
            ModuleMeta::from_metadata(&metadata(&[(
                "bad",
                "/work/bad/Cargo.toml",
                json!({ "nsh": { "harmonyos": hm } }),
                &[],
            )]))
        };
        assert!(
            run(json!({ "abilities": [{ "name": "EntryAbility", "srcEntry": "./a.ets" }] }))
                .is_err()
        );
        assert!(run(json!({ "dependencies": { "@nsh/harmonyos": "^1.0.0" } })).is_err());
        assert!(
            run(json!({ "dependencies": { "libnsh_platform_harmonyos.so": "^1.0.0" } })).is_err()
        );
        assert!(run(json!({ "strings": { "app_name": "hack" } })).is_err());
        assert!(run(json!({ "strings": { "nsh_microphone_reason": "hack" } })).is_err());
        assert!(run(json!({ "strings": { "nsh_location_reason": "hack" } })).is_err());
        assert!(run(json!({ "permissions": ["bad perm!"] })).is_err());
        assert!(run(json!({ "permissions": [{ "name": "CAMERA", "when": "never" }] })).is_err());
        assert!(run(json!({ "querySchemes": ["123bad"] })).is_err());

        let (ok, warnings) = run(json!({ "permissions": ["camera"], "futureKey": true })).unwrap();
        assert_eq!(ok.meta.permissions[0].name, "ohos.permission.camera");
        assert_eq!(warnings.len(), 2, "{warnings:?}");
    }

    #[test]
    fn validates_strict_metadata_rules_and_stages_ability_sources() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-meta-strict-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let echo_ets = dir.join("EchoAbility.ets");
        fs::write(&echo_ets, "export default class EchoAbility {}").unwrap();

        let run = |hm: Value| {
            ModuleMeta::from_metadata(&metadata(&[(
                "bad",
                "/work/bad/Cargo.toml",
                json!({ "nsh": { "harmonyos": hm } }),
                &[],
            )]))
        };
        // usedScene without reason is rejected by HarmonyOS.
        assert!(run(json!({ "permissions": [{ "name": "CAMERA", "when": "inuse" }] })).is_err());
        // Crates cannot hijack generated nsh_perm_* string keys.
        assert!(run(json!({ "strings": { "nsh_perm_camera": "hijack" } })).is_err());
        // extensionAbilities require type, and dataShare requires uri.
        assert!(
            run(json!({ "extensionAbilities": [{ "name": "ExtA", "srcEntry": "./ets/a/ExtA.ets" }] }))
                .is_err()
        );
        assert!(
            run(json!({ "extensionAbilities": [{ "name": "DsA", "srcEntry": "./ets/a/DsA.ets", "type": "dataShare" }] }))
                .is_err()
        );
        // srcEntry must stay under ./ets/*.ets.
        assert!(
            run(json!({ "abilities": [{ "name": "BadAb", "srcEntry": "./ets/../escape.ets" }] }))
                .is_err()
        );
        // Crate dependencies cannot traverse outside the crate.
        assert!(run(json!({ "dependencies": { "@acme/x": "file:../outside" } })).is_err());
        // querySchemes limit (>50).
        let too_many: Vec<String> = (0..51).map(|i| format!("scheme{i}")).collect();
        assert!(run(json!({ "querySchemes": too_many })).is_err());
        // Intra-nsh.json permission clash fails.
        assert!(
            HarmonyMeta::from_app_json(
                &dir,
                &json!({
                    "harmonyos": {
                        "permissions": [
                            { "name": "CAMERA", "reason": "One" },
                            { "name": "CAMERA", "reason": "Two" }
                        ]
                    }
                })
            )
            .is_err()
        );
        // srcFile on app ability is resolved and recorded in ability_sources.
        let app = HarmonyMeta::from_app_json(
            &dir,
            &json!({
                "harmonyos": {
                    "abilities": [{
                        "name": "EchoAbility",
                        "srcEntry": "./ets/echo/EchoAbility.ets",
                        "srcFile": "EchoAbility.ets"
                    }]
                }
            }),
        )
        .unwrap();
        assert_eq!(
            app.ability_sources.get("ets/echo/EchoAbility.ets"),
            Some(&echo_ets.canonicalize().unwrap())
        );
        assert!(app.abilities[0].get("srcFile").is_none());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn merges_and_validates_platform_providers() {
        let a = json!({
            "nsh": {
                "harmonyos": {
                    "providers": {
                        "share": "@acme/ohos-share",
                        "trash": "@acme/ohos-trash"
                    }
                }
            }
        });
        let b = json!({
            "nsh": {
                "harmonyos": {
                    "providers": {
                        "share": "@other/ohos-share",
                        "speech": "@other/ohos-speech"
                    }
                }
            }
        });
        let (meta, warnings) = ModuleMeta::from_metadata(&metadata(&[
            ("crate-a", "/work/a/Cargo.toml", a, &[]),
            ("crate-b", "/work/b/Cargo.toml", b, &[]),
        ]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");

        let err = meta
            .apply(&mut HarmonyMeta::default())
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("crate-a and crate-b") && err.contains("harmonyos.providers"),
            "{err}"
        );

        let mut app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "providers": {
                        "share": "@app/ohos-share",
                        "tray": "@app/ohos-tray",
                        "push": "@app/ohos-push#pushProvider"
                    }
                }
            }),
        )
        .unwrap();
        meta.apply(&mut app).unwrap();
        assert_eq!(app.providers.share.as_deref(), Some("@app/ohos-share"));
        assert_eq!(app.providers.trash.as_deref(), Some("@acme/ohos-trash"));
        assert_eq!(app.providers.speech.as_deref(), Some("@other/ohos-speech"));
        assert_eq!(app.providers.tray.as_deref(), Some("@app/ohos-tray"));
        assert_eq!(
            app.providers.push.as_deref(),
            Some("@app/ohos-push#pushProvider")
        );

        // Unified `provider` string in nsh.json also settles per-slot clashes,
        // and `#default` normalizes to default import while named exports stay intact.
        let mut unified_app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "provider": "@app/all-providers#default",
                    "providers": {
                        "speech": "@app/all-providers#customSpeech"
                    }
                }
            }),
        )
        .unwrap();
        meta.apply(&mut unified_app).unwrap();
        assert_eq!(
            unified_app.providers.all.as_deref(),
            Some("@app/all-providers")
        );
        assert_eq!(
            unified_app.providers.speech.as_deref(),
            Some("@app/all-providers#customSpeech")
        );
        // Clashed crate slots are settled by the app's unified `provider`, while
        // non-clashing crate slots stay intact and are marked as crate-provided.
        assert_eq!(unified_app.providers.share, None);
        assert_eq!(
            unified_app.providers.trash.as_deref(),
            Some("@acme/ohos-trash")
        );
        assert_eq!(unified_app.providers.push, None);
        assert!(unified_app.providers.crate_slots.contains("trash"));
        assert!(!unified_app.providers.crate_slots.contains("speech"));

        // Invalid provider keys or specifiers are rejected.
        for bad in [
            json!({ "harmonyos": { "providers": { "unknown": "@acme/x" } } }),
            json!({ "harmonyos": { "provider": "@nsh/harmonyos" } }),
            json!({ "harmonyos": { "provider": "@nsh/harmonyos#registerPlatformProviders" } }),
            json!({ "harmonyos": { "provider": "../bad" } }),
            json!({ "harmonyos": { "provider": "@bare" } }),
            json!({ "harmonyos": { "provider": "@acme/pkg#bad-ident" } }),
            json!({ "harmonyos": { "provider": "@acme/pkg#" } }),
        ] {
            assert!(
                HarmonyMeta::from_app_json(Path::new("/app"), &bad).is_err(),
                "expected error for {bad}"
            );
        }
    }

    #[test]
    fn merges_and_validates_background_modes() {
        let a = json!({
            "nsh": {
                "harmonyos": {
                    "backgroundModes": ["audioPlayback", "dataTransfer"]
                }
            }
        });
        let b = json!({
            "nsh": {
                "harmonyos": {
                    "backgroundModes": ["audioPlayback", "location"]
                }
            }
        });
        let (meta, warnings) = ModuleMeta::from_metadata(&metadata(&[
            ("crate-a", "/work/a/Cargo.toml", a, &[]),
            ("crate-b", "/work/b/Cargo.toml", b, &[]),
        ]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(
            meta.meta.background_modes,
            vec!["audioPlayback", "dataTransfer", "location"]
        );

        let mut app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "backgroundModes": ["audioPlayback", "voip", "audioPlayback"]
                }
            }),
        )
        .unwrap();
        meta.apply(&mut app).unwrap();
        assert_eq!(
            app.background_modes,
            vec!["audioPlayback", "voip", "dataTransfer", "location"]
        );

        for bad in [
            json!({ "harmonyos": { "backgroundModes": "audioPlayback" } }),
            json!({ "harmonyos": { "backgroundModes": [123] } }),
            json!({ "harmonyos": { "backgroundModes": [""] } }),
            json!({ "harmonyos": { "backgroundModes": ["AudioPlayback"] } }),
            json!({ "harmonyos": { "backgroundModes": ["audio_playback"] } }),
            json!({ "harmonyos": { "backgroundModes": ["audio playback"] } }),
        ] {
            assert!(
                HarmonyMeta::from_app_json(Path::new("/app"), &bad).is_err(),
                "expected error for {bad}"
            );
        }
    }

    #[test]
    fn normalizes_and_validates_locale_qualifiers() {
        for (raw, expected) in [
            ("base", "base"),
            ("en", "en"),
            ("ZH", "zh"),
            ("fil", "fil"),
            ("zh-CN", "zh_CN"),
            ("zh_cn", "zh_CN"),
            ("en-US", "en_US"),
            ("zh-Hans", "zh_Hans"),
            ("zh-hant-hk", "zh_Hant_HK"),
            ("sr-Latn-RS", "sr_Latn_RS"),
            ("es-419", "es_419"),
        ] {
            assert_eq!(normalize_locale_qualifier(raw).unwrap(), expected);
        }

        assert!(is_safe_locale_qualifier("zh_CN"));
        assert!(is_safe_locale_qualifier("zh_Hans_CN"));
        assert!(!is_safe_locale_qualifier("base"));
        assert!(!is_safe_locale_qualifier("zh-CN"));
        assert!(!is_safe_locale_qualifier("../dark"));

        for bad in [
            "",
            "dark",
            "rawfile",
            "../etc",
            "zh/CN",
            "zh--CN",
            "_zh",
            "zh_",
            "en-12",
            "zh-CN-extra",
            "english",
        ] {
            assert!(
                normalize_locale_qualifier(bad).is_err(),
                "expected invalid locale qualifier error for {bad:?}"
            );
        }
    }

    #[test]
    fn merges_and_settles_per_locale_strings_and_permission_reasons() {
        let a = json!({
            "nsh": {
                "harmonyos": {
                    "permissions": [
                        {
                            "name": "CAMERA",
                            "reason": {
                                "base": "Take photos.",
                                "zh-CN": "拍摄照片。"
                            }
                        }
                    ],
                    "strings": {
                        "custom_prompt": "Base A",
                        "zh-CN": {
                            "custom_prompt": "中文 A"
                        },
                        "ja": {
                            "custom_prompt": "日本語 A"
                        }
                    }
                }
            }
        });
        let b = json!({
            "nsh": {
                "harmonyos": {
                    "strings": {
                        "zh_CN": {
                            "custom_prompt": "中文 B"
                        }
                    }
                }
            }
        });
        let (meta, warnings) = ModuleMeta::from_metadata(&metadata(&[
            ("crate-a", "/work/a/Cargo.toml", a, &[]),
            ("crate-b", "/work/b/Cargo.toml", b, &[]),
        ]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");

        // Unsettled per-locale clash between crate-a and crate-b fails.
        let mut unsettled = HarmonyMeta::default();
        let err = meta.apply(&mut unsettled).unwrap_err().to_string();
        assert!(err.contains("zh_CN.custom_prompt"), "{err}");

        // App nsh.json settles the clash and can also localize NSH's own permission keys.
        let mut app = HarmonyMeta::from_app_json(
            Path::new("/app"),
            &json!({
                "harmonyos": {
                    "strings": {
                        "base": {
                            "nsh_microphone_reason": "Voice input."
                        },
                        "zh-CN": {
                            "custom_prompt": "应用中文",
                            "nsh_microphone_reason": "使用麦克风进行语音输入。"
                        },
                        "en-US": {
                            "nsh_microphone_reason": "Use the microphone for voice input."
                        }
                    }
                }
            }),
        )
        .unwrap();
        meta.apply(&mut app).unwrap();
        assert_eq!(
            app.strings.get("custom_prompt").map(String::as_str),
            Some("Base A")
        );
        assert_eq!(
            app.strings.get("nsh_microphone_reason").map(String::as_str),
            Some("Voice input.")
        );
        assert_eq!(
            app.localized_strings["zh_CN"]
                .get("custom_prompt")
                .map(String::as_str),
            Some("应用中文")
        );
        assert_eq!(
            app.localized_strings["zh_CN"]
                .get("nsh_microphone_reason")
                .map(String::as_str),
            Some("使用麦克风进行语音输入。")
        );
        assert_eq!(
            app.localized_strings["ja"]
                .get("custom_prompt")
                .map(String::as_str),
            Some("日本語 A")
        );
        let cam = app
            .permissions
            .iter()
            .find(|p| p.name == "ohos.permission.CAMERA")
            .unwrap();
        assert_eq!(cam.reason.as_deref(), Some("Take photos."));
        assert_eq!(
            cam.localized_reasons.get("zh_CN").map(String::as_str),
            Some("拍摄照片。")
        );

        // Invalid per-locale declarations are rejected.
        for bad in [
            // Missing `base` fallback in localized permission reason
            json!({ "harmonyos": { "permissions": [{ "name": "CAMERA", "reason": { "zh-CN": "拍照" } }] } }),
            // Duplicate normalized locale in permission reason
            json!({ "harmonyos": { "permissions": [{ "name": "CAMERA", "reason": { "base": "Photo", "zh-CN": "A", "zh_CN": "B" } }] } }),
            // Resource reference inside localized reason map
            json!({ "harmonyos": { "permissions": [{ "name": "CAMERA", "reason": { "base": "$string:cam" } }] } }),
            // Invalid locale qualifier in strings
            json!({ "harmonyos": { "strings": { "../dark": { "foo": "bar" } } } }),
            // Reserved key in localized strings
            json!({ "harmonyos": { "strings": { "zh-CN": { "app_name": "X" } } } }),
            // Conflicting flat base string and `base` locale table in same nsh.json
            json!({ "harmonyos": { "strings": { "foo": "a", "base": { "foo": "b" } } } }),
        ] {
            assert!(
                HarmonyMeta::from_app_json(Path::new("/app"), &bad).is_err(),
                "expected error for {bad}"
            );
        }
    }

    #[test]
    fn recovers_omitted_nsh_metadata_from_nsh_source_dir() {
        let root = std::env::temp_dir().join(format!(
            "nsh-hm-meta-recover-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let orig = root.join("orig");
        let generated = root.join("generated");
        fs::create_dir_all(orig.join("src")).unwrap();
        fs::create_dir_all(&generated).unwrap();
        fs::write(orig.join("src/lib.rs"), "").unwrap();
        let har = orig.join("kit.har");
        fs::write(&har, "har").unwrap();
        fs::write(
            orig.join("Cargo.toml"),
            r#"[package]
name = "retargeted-ext"
version = "0.1.0"
edition = "2024"

[features]
extra = []
disabled = []

[package.metadata.nsh.harmonyos.dependencies]
"@acme/kit" = "file:kit.har"

[package.metadata.nsh.features.extra.harmonyos]
querySchemes = ["AcmeExtra"]

[package.metadata.nsh.features.disabled.harmonyos]
querySchemes = ["ShouldNotMerge"]
"#,
        )
        .unwrap();
        let gen_manifest = generated.join("Cargo.toml");
        fs::write(
            &gen_manifest,
            "[package]\nname = \"retargeted-ext\"\nversion = \"0.1.0\"\nedition = \"2024\"\n",
        )
        .unwrap();
        fs::write(
            generated.join("nsh-source-dir"),
            orig.to_string_lossy().as_bytes(),
        )
        .unwrap();

        let (meta, warnings) = ModuleMeta::from_metadata(&metadata(&[(
            "retargeted-ext",
            gen_manifest.to_str().unwrap(),
            Value::Null,
            &["extra"],
        )]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert_eq!(
            meta.meta.dependencies.get("@acme/kit"),
            Some(&OhpmDep::LocalPath(har.canonicalize().unwrap()))
        );
        assert_eq!(meta.meta.query_schemes, vec!["acmeextra"]);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn tracks_local_nsh_extra_and_cap_primitives_and_rejects_duplicate_nsh_extra() {
        let single = json!({
            "packages": [
                {
                    "id": "path+file:///work/nsh-extra#0.11.0",
                    "name": "nsh-extra",
                    "version": "0.11.0",
                    "source": null,
                    "manifest_path": "/work/nsh-extra/Cargo.toml",
                    "metadata": null
                },
                {
                    "id": "registry+crates-io#cap-primitives@4.0.3",
                    "name": "cap-primitives",
                    "version": "4.0.3",
                    "source": "registry+https://github.com/rust-lang/crates.io-index",
                    "manifest_path": "/cargo/cap-primitives-4.0.3/Cargo.toml",
                    "metadata": null
                }
            ],
            "resolve": {
                "nodes": [
                    { "id": "path+file:///work/nsh-extra#0.11.0", "features": ["speech", "push"] },
                    { "id": "registry+crates-io#cap-primitives@4.0.3", "features": [] }
                ]
            }
        });
        let (meta, _) = ModuleMeta::from_metadata(&single).unwrap();
        assert!(meta.speech_enabled);
        assert!(meta.push_enabled);
        assert_eq!(meta.extra_local_dir, Some(PathBuf::from("/work/nsh-extra")));
        assert_eq!(
            meta.cap_primitives_dir,
            Some(PathBuf::from("/cargo/cap-primitives-4.0.3"))
        );

        let duplicate = json!({
            "packages": [
                {
                    "id": "path+file:///work/nsh-extra#0.11.0",
                    "name": "nsh-extra",
                    "version": "0.11.0",
                    "source": null,
                    "manifest_path": "/work/nsh-extra/Cargo.toml",
                    "metadata": null
                },
                {
                    "id": "registry+crates-io#nsh-extra@0.11.0",
                    "name": "nsh-extra",
                    "version": "0.11.0",
                    "source": "registry+https://github.com/rust-lang/crates.io-index",
                    "manifest_path": "/cargo/nsh-extra-0.11.0/Cargo.toml",
                    "metadata": null
                }
            ],
            "resolve": {
                "nodes": [
                    { "id": "path+file:///work/nsh-extra#0.11.0", "features": ["speech"] },
                    { "id": "registry+crates-io#nsh-extra@0.11.0", "features": ["speech"] }
                ]
            }
        });
        let err = ModuleMeta::from_metadata(&duplicate)
            .unwrap_err()
            .to_string();
        assert!(err.contains("2 copies of `nsh-extra`"), "{err}");
        assert!(err.contains("0.11.0 (path)"), "{err}");
        assert!(err.contains("0.11.0 (registry+"), "{err}");
    }

    #[test]
    fn location_permission_defaults_are_order_independent() {
        // Crate sorting alphabetically before `nsh-extra` with bare `"LOCATION"` still gets
        // mandatory `reason` and `usedScene`, and `APPROXIMATELY_LOCATION` precedes `LOCATION`.
        let (meta, warnings) = ModuleMeta::from_metadata(&metadata(&[
            (
                "aaa-maps",
                "/work/aaa-maps/Cargo.toml",
                json!({ "nsh": { "harmonyos": { "permissions": ["LOCATION"] } } }),
                &[],
            ),
            (
                "nsh-extra",
                "/work/nsh-extra/Cargo.toml",
                Value::Null,
                &["location"],
            ),
        ]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        assert!(meta.location_enabled);
        assert_eq!(meta.extra_local_dir, Some(PathBuf::from("/work/nsh-extra")));
        assert_eq!(
            meta.meta
                .permissions
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            vec![
                "ohos.permission.APPROXIMATELY_LOCATION",
                "ohos.permission.LOCATION",
            ]
        );
        for perm in &meta.meta.permissions {
            assert_eq!(perm.reason.as_deref(), Some("$string:nsh_location_reason"));
            assert_eq!(
                perm.used_scene,
                Some(UsedScene {
                    abilities: vec!["EntryAbility".into()],
                    when: "inuse".into(),
                })
            );
        }

        // Crate sorting after `nsh-extra` with a custom reason preserves it without clashing.
        let (custom, warnings) = ModuleMeta::from_metadata(&metadata(&[
            (
                "nsh-extra",
                "/work/nsh-extra/Cargo.toml",
                Value::Null,
                &["location"],
            ),
            (
                "zzz-maps",
                "/work/zzz-maps/Cargo.toml",
                json!({
                    "nsh": {
                        "harmonyos": {
                            "permissions": [{ "name": "LOCATION", "reason": "Track route." }]
                        }
                    }
                }),
                &[],
            ),
        ]))
        .unwrap();
        assert!(warnings.is_empty(), "{warnings:?}");
        let loc = custom
            .meta
            .permissions
            .iter()
            .find(|p| p.name == "ohos.permission.LOCATION")
            .unwrap();
        assert_eq!(loc.reason.as_deref(), Some("Track route."));
        assert!(custom.clashes.is_empty());
    }
}
