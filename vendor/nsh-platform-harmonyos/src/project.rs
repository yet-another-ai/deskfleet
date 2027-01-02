//! The DevEco project `package` writes: the template (`template/`, embedded
//! in this program) named from the app's `nsh.json`, the ArkTS package
//! `@nsh/harmonyos` as the module `nsh`, the native library in
//! `entry/libs/<abi>`, and a TSX app's bundle and the app's assets as raw
//! files.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};

use anyhow::{Context as _, bail};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use serde_json::{Map, Value, json};

use crate::{
    module_meta::{
        HarmonyMeta, OhpmDep, Permission, PlatformProviders, UsedScene, is_safe_locale_qualifier,
        permission_reason_key, provider_ohpm_package, split_provider_specifier,
    },
    paths::{join_all, join_relative},
    prune::{DeclaredCapabilities, HostFeatures},
    sdk::{ApiLevel, Arch},
};

/// Result of writing the DevEco Studio project.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ProjectOutput {
    /// Whether product `"default"` resolves to a signing config defined in
    /// `.sign/sign-config.json5` or `build-profile.json5`.
    pub(crate) signed: bool,
    /// Whether the resolved signing config is defined in
    /// `.sign/sign-config.json5` (DevEco Studio 26.0.1+, where it takes
    /// precedence over `build-profile.json5`).
    pub(crate) uses_sign_config_file: bool,
}

/// Background layer of an explicit HarmonyOS layered icon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum IconBackground {
    /// A PNG file relative to the app root.
    Image(PathBuf),
    /// Solid RGBA color (`#RRGGBB` or `#RRGGBBAA`).
    Color([u8; 4]),
}

/// One value for both light and dark appearances, or one for each.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Themed<T> {
    Both(T),
    Each { light: T, dark: T },
}

impl<T> Themed<T> {
    fn light(&self) -> &T {
        match self {
            Self::Both(v) => v,
            Self::Each { light, .. } => light,
        }
    }

    fn dark(&self) -> &T {
        match self {
            Self::Both(v) => v,
            Self::Each { dark, .. } => dark,
        }
    }

    fn dark_if_separate(&self) -> Option<&T> {
        match self {
            Self::Both(_) => None,
            Self::Each { dark, .. } => Some(dark),
        }
    }
}

/// HarmonyOS launch screen configuration from `nsh.json` `"harmonyos.launchScreen"`,
/// aligned with `ios.launchScreen` and `android.launchScreen`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct LaunchScreen {
    /// Window background color (`#RRGGBB`, `#RRGGBBAA`, or `{ light, dark }`).
    pub(crate) background: Option<Themed<[u8; 4]>>,
    /// Centered start window PNG (`path.png` or `{ light, dark }`).
    pub(crate) image: Option<Themed<PathBuf>>,
}

/// App icon configuration resolved from `nsh.json` `"icon"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum AppIcon {
    /// A single PNG (`"icon": "icon.png"` or `"icon": { "harmonyos": "icon.png" }`).
    Single(PathBuf),
    /// Explicit HarmonyOS layered icon (`"icon": { "harmonyos": { "foreground": "...", "background": "..." } }`).
    Layered {
        foreground: PathBuf,
        background: IconBackground,
    },
}

/// What the project takes from the app's `nsh.json`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct AppConfig {
    /// `"name"`: the app's label.
    pub(crate) name: String,
    /// `"id"`: the bundle name.
    pub(crate) id: String,
    /// `"version"`: the version name.
    pub(crate) version: String,
    /// `"build"`: the version code.
    pub(crate) build: u64,
    /// `"icon"`: a single PNG or HarmonyOS `{ foreground, background }` layered icon.
    pub(crate) icon: Option<AppIcon>,
    /// `"harmonyos.launchScreen"`: custom start window background color and/or icon image.
    pub(crate) launch_screen: Option<LaunchScreen>,
    /// `"schemes"`: URL schemes that open the app (`myapp://...`).
    pub(crate) schemes: Vec<String>,
    /// `"links"`: verified HTTPS domains and paths that open the app (`https://...`).
    pub(crate) links: Vec<nsh_core::url_scheme::WebLink>,
    /// `"fileTypes"`: file types the app declares for system Open With / share delivery.
    pub(crate) file_types: Vec<nsh_core::file_type::FileType>,
    /// `"features"`: native backend features explicitly retained by `nsh.json`.
    pub(crate) features: Vec<String>,
    /// `"capabilities"`: explicit sandbox grants from `nsh.json` (or unrestricted if omitted).
    pub(crate) capabilities: DeclaredCapabilities,
    /// Standalone apps declaring WebView can initialize ArkWeb before accepting input.
    webview: bool,
    /// Web pages may use the microphone (`capabilities.webview.media`).
    web_microphone: bool,
    /// Web pages may use the camera (`capabilities.webview.media`).
    web_camera: bool,
    /// `"appearance"`: `"light"`, `"dark"`, or `"system"`.
    appearance: Option<String>,
    /// Validated `assets/nsh-updater.json` payload when `nsh.json` configures `"updater"`.
    pub(crate) updater_json: Option<Vec<u8>>,
    /// HarmonyOS packaging declarations from `nsh.json` `"harmonyos"` merged
    /// with crates' `[package.metadata.nsh.harmonyos]`.
    pub(crate) harmonyos: HarmonyMeta,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdaterPackagesInput {
    roots: Vec<String>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdaterInput {
    github: Option<String>,
    url: Option<String>,
    #[serde(default)]
    channels: BTreeMap<String, String>,
    public_key: Option<String>,
    packages: Option<UpdaterPackagesInput>,
}

fn sanitize_bundle_segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if matches!(ch, '-' | '_' | '.') {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_');
    if trimmed.is_empty() {
        "app".to_owned()
    } else if trimmed.as_bytes()[0].is_ascii_alphabetic() {
        trimmed.to_owned()
    } else {
        format!("app_{trimmed}")
    }
}

fn build_updater_config_bytes(
    json: &Value,
    id: &str,
    name: &str,
    version: &str,
    build: u64,
) -> anyhow::Result<Option<Vec<u8>>> {
    let Some(raw) = json.get("updater").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let parsed: UpdaterInput = serde_json::from_value(raw.clone()).context("nsh.json updater")?;
    let mut runtime = nsh_updater::Config::default();
    runtime.id = id.to_owned();
    runtime.version = version.to_owned();
    runtime.name = Some(name.to_owned());
    runtime.github = parsed.github;
    runtime.url = parsed.url;
    runtime.channels = parsed.channels;
    runtime.public_key = parsed.public_key;
    runtime.build = Some(build);
    runtime.packages = parsed.packages.map(|pkgs| {
        let mut out = nsh_updater::Packages::default();
        out.roots = pkgs.roots.iter().map(|r| r.trim().to_owned()).collect();
        out
    });
    runtime.validate().context("nsh.json")?;
    Ok(Some(serde_json::to_vec(&runtime)?))
}

/// Whether `capabilities.webview.media` grants `kind` (`"microphone"`, `"camera"`).
fn web_media(json: &Value, kind: &str) -> bool {
    json.pointer("/capabilities/webview/media")
        .and_then(Value::as_array)
        .is_some_and(|m| m.iter().any(|k| k.as_str() == Some(kind)))
}

fn png_icon_path(app: &Path, raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = join_relative(app, trimmed);
    path.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("png"))
        .then_some(path)
}

fn parse_hex_rgba(raw: &str) -> Option<[u8; 4]> {
    let hex = raw.trim().strip_prefix('#')?;
    if !hex.is_ascii() {
        return None;
    }
    match hex.len() {
        6 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            Some([r, g, b, 255])
        }
        8 => {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            let a = u8::from_str_radix(&hex[6..8], 16).ok()?;
            Some([r, g, b, a])
        }
        _ => None,
    }
}

fn format_harmony_color(rgba: [u8; 4]) -> String {
    let [r, g, b, a] = rgba;
    if a == 255 {
        format!("#{r:02x}{g:02x}{b:02x}")
    } else {
        // HarmonyOS color.json uses `#AARRGGBB` for 8-digit hex colors, whereas CSS / nsh.json uses `#RRGGBBAA`.
        format!("#{a:02x}{r:02x}{g:02x}{b:02x}")
    }
}

fn parse_themed_value<T>(
    value: &Value,
    field: &str,
    nsh_json: &Path,
    mut parse_one: impl FnMut(&str, &str) -> anyhow::Result<T>,
) -> anyhow::Result<Themed<T>> {
    if let Some(s) = value.as_str() {
        return Ok(Themed::Both(parse_one(s, field)?));
    }
    let obj = value.as_object().with_context(|| {
        format!(
            "{}: `{field}` must be a string or `{{ light, dark }}` object",
            nsh_json.display()
        )
    })?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "light" | "dark") {
            bail!(
                "{}: `{field}` only accepts `light` and `dark`, got `{key}`",
                nsh_json.display()
            );
        }
    }
    let light_raw = obj
        .get("light")
        .and_then(Value::as_str)
        .with_context(|| format!("{}: `{field}.light` must be a string", nsh_json.display()))?;
    let dark_raw = obj
        .get("dark")
        .and_then(Value::as_str)
        .with_context(|| format!("{}: `{field}.dark` must be a string", nsh_json.display()))?;
    Ok(Themed::Each {
        light: parse_one(light_raw, &format!("{field}.light"))?,
        dark: parse_one(dark_raw, &format!("{field}.dark"))?,
    })
}

fn parse_launch_screen(app: &Path, json: &Value) -> anyhow::Result<Option<LaunchScreen>> {
    let Some(raw) = json
        .pointer("/harmonyos/launchScreen")
        .filter(|v| !v.is_null())
    else {
        return Ok(None);
    };
    let nsh_json = app.join("nsh.json");
    let obj = raw.as_object().with_context(|| {
        format!(
            "{}: `harmonyos.launchScreen` must be an object",
            nsh_json.display()
        )
    })?;
    for key in obj.keys() {
        if !matches!(key.as_str(), "background" | "image") {
            bail!(
                "{}: unknown key `harmonyos.launchScreen.{key}` (expected `background` or `image`)",
                nsh_json.display()
            );
        }
    }
    let background = match obj.get("background").filter(|v| !v.is_null()) {
        Some(val) => Some(parse_themed_value(
            val,
            "harmonyos.launchScreen.background",
            &nsh_json,
            |raw_hex, field| {
                parse_hex_rgba(raw_hex).with_context(|| {
                    format!(
                        "{}: `{field}` (`{raw_hex}`) must be `#RRGGBB` or `#RRGGBBAA`",
                        nsh_json.display()
                    )
                })
            },
        )?),
        None => None,
    };
    let image = match obj.get("image").filter(|v| !v.is_null()) {
        Some(val) => Some(parse_themed_value(
            val,
            "harmonyos.launchScreen.image",
            &nsh_json,
            |raw_path, field| {
                png_icon_path(app, raw_path).with_context(|| {
                    format!(
                        "{}: `{field}` (`{raw_path}`) must be a `.png` file",
                        nsh_json.display()
                    )
                })
            },
        )?),
        None => None,
    };
    if background.is_none() && image.is_none() {
        return Ok(None);
    }
    Ok(Some(LaunchScreen { background, image }))
}

fn parse_app_icon(app: &Path, raw: Option<&Value>) -> anyhow::Result<Option<AppIcon>> {
    let Some(raw) = raw.filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    if let Some(path_str) = raw.as_str() {
        return Ok(png_icon_path(app, path_str).map(AppIcon::Single));
    }
    let Some(map) = raw.as_object() else {
        return Ok(None);
    };
    let Some(entry) = map
        .get("harmonyos")
        .or_else(|| map.get("default"))
        .filter(|v| !v.is_null())
    else {
        return Ok(None);
    };
    if let Some(path_str) = entry.as_str() {
        return Ok(png_icon_path(app, path_str).map(AppIcon::Single));
    }
    let nsh_json = app.join("nsh.json");
    let obj = entry.as_object().with_context(|| {
        format!(
            "{}: `icon.harmonyos` must be a PNG path or `{{ foreground, background }}` object",
            nsh_json.display()
        )
    })?;
    let fg_raw = obj
        .get("foreground")
        .and_then(Value::as_str)
        .with_context(|| {
            format!(
                "{}: `icon.harmonyos.foreground` must be a `.png` path string",
                nsh_json.display()
            )
        })?;
    let foreground = png_icon_path(app, fg_raw).with_context(|| {
        format!(
            "{}: `icon.harmonyos.foreground` (`{fg_raw}`) must be a `.png` file",
            nsh_json.display()
        )
    })?;
    let bg_raw = obj
        .get("background")
        .and_then(Value::as_str)
        .with_context(|| {
            format!(
                "{}: `icon.harmonyos.background` must be a `.png` path or `#RRGGBB` color",
                nsh_json.display()
            )
        })?;
    let background = if bg_raw.trim_start().starts_with('#') {
        let rgba = parse_hex_rgba(bg_raw).with_context(|| {
            format!(
                "{}: `icon.harmonyos.background` (`{bg_raw}`) must be `#RRGGBB` or `#RRGGBBAA`",
                nsh_json.display()
            )
        })?;
        IconBackground::Color(rgba)
    } else {
        let bg_path = png_icon_path(app, bg_raw).with_context(|| {
            format!(
                "{}: `icon.harmonyos.background` (`{bg_raw}`) must be a `.png` file or `#RRGGBB` color",
                nsh_json.display()
            )
        })?;
        IconBackground::Image(bg_path)
    };
    Ok(Some(AppIcon::Layered {
        foreground,
        background,
    }))
}

impl AppConfig {
    pub(crate) fn read(app: &Path) -> anyhow::Result<AppConfig> {
        let path = app.join("nsh.json");
        let text =
            fs::read_to_string(&path).with_context(|| format!("reading {}", path.display()))?;
        let json: Value = serde_json::from_str(&text)
            .with_context(|| format!("{} is not JSON", path.display()))?;
        Self::from_json(app, &json)
    }

    fn from_json(app: &Path, json: &Value) -> anyhow::Result<AppConfig> {
        let dir_name = app
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| "app".into());
        let build = match &json["build"] {
            Value::Number(n) => n.as_u64(),
            Value::String(s) => s.parse().ok(),
            _ => None,
        };
        let app_links = nsh_core::url_scheme::AppLinks::from_json(json);
        let schemes = app_links.schemes().to_vec();
        let links = app_links.web().to_vec();
        let file_types = match json.get("fileTypes") {
            Some(raw) => {
                let (parsed, ignored) = nsh_core::file_type::parse_file_types(raw);
                for warning in ignored {
                    eprintln!("warning: {warning}");
                }
                parsed
            }
            None => Vec::new(),
        };
        let features = match json.get("features") {
            Some(Value::Array(items)) => items
                .iter()
                .enumerate()
                .map(|(idx, item)| {
                    item.as_str().map(str::to_owned).with_context(|| {
                        format!(
                            "{}: `features[{idx}]` must be a string",
                            app.join("nsh.json").display()
                        )
                    })
                })
                .collect::<anyhow::Result<Vec<String>>>()?,
            Some(Value::Null) | None => Vec::new(),
            Some(_) => bail!(
                "{}: `features` must be an array of strings",
                app.join("nsh.json").display()
            ),
        };
        let icon = parse_app_icon(app, json.get("icon"))?;
        let launch_screen = parse_launch_screen(app, json)?;
        let harmonyos = HarmonyMeta::from_app_json(app, json)?;
        let name = json["name"]
            .as_str()
            .map_or_else(|| dir_name.clone(), str::to_owned);
        let id = json["id"].as_str().map_or_else(
            || format!("com.example.{}", sanitize_bundle_segment(&dir_name)),
            str::to_owned,
        );
        let version = json["version"].as_str().unwrap_or("1.0.0").to_owned();
        let build = build.unwrap_or(1);
        let appearance = match json["appearance"].as_str() {
            Some(mode @ ("light" | "dark" | "system")) => Some(mode.to_owned()),
            _ => None,
        };
        let updater_json = build_updater_config_bytes(json, &id, &name, &version, build)?;
        let capabilities = DeclaredCapabilities::from_json(json);
        Ok(AppConfig {
            name,
            id,
            version,
            build,
            icon,
            launch_screen,
            schemes,
            links,
            file_types,
            features,
            capabilities,
            webview: json["capabilities"]["webview"].is_object(),
            web_microphone: web_media(json, "microphone"),
            web_camera: web_media(json, "camera"),
            appearance,
            updater_json,
            harmonyos,
        })
    }
}

/// The OS the HAP targets: HarmonyOS (Huawei's devices, AppGallery) or
/// OpenHarmony.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum RuntimeOs {
    #[default]
    HarmonyOs,
    OpenHarmony,
}

impl RuntimeOs {
    pub(crate) fn parse(value: &str) -> anyhow::Result<RuntimeOs> {
        match value.to_ascii_lowercase().as_str() {
            "harmonyos" => Ok(RuntimeOs::HarmonyOs),
            "openharmony" => Ok(RuntimeOs::OpenHarmony),
            other => bail!("--runtime-os is harmonyos or openharmony, not {other}"),
        }
    }

    /// `runtimeOS` and the SDK versions of `build-profile.json5`. Both
    /// need at least `min_api` (API 20 by default, or 23/26 when `--api` enables
    /// API-gated features). HarmonyOS names API 20..=25 by release and API 26+
    /// as `"<api>.0.0"`; OpenHarmony uses numeric API versions for 10..=25 and
    /// `"<api>.0.0"` strings from API 26 on.
    fn profile(self, compile_api: u32, min_api: ApiLevel) -> (&'static str, String) {
        match self {
            RuntimeOs::HarmonyOs => {
                let version = min_api.harmonyos_version();
                (
                    "HarmonyOS",
                    format!(
                        "\"compatibleSdkVersion\": \"{version}\",\n        \"targetSdkVersion\": \"{version}\","
                    ),
                )
            }
            RuntimeOs::OpenHarmony => {
                let min = min_api.number();
                let api = compile_api.max(min);
                let format_version = |level: u32| {
                    if level >= 26 {
                        format!("\"{level}.0.0\"")
                    } else {
                        level.to_string()
                    }
                };
                let compile = format_version(api);
                let compatible = format_version(min);
                (
                    "OpenHarmony",
                    format!(
                        "\"compileSdkVersion\": {compile},\n        \"compatibleSdkVersion\": \
                         {compatible},\n        \"targetSdkVersion\": {compile},"
                    ),
                )
            }
        }
    }
}

/// The oldest API the backend runs on (HarmonyOS 6.0).
pub(crate) const MIN_API: u32 = ApiLevel::Api20.number();

/// What goes into the project besides the template.
pub(crate) struct Contents<'a> {
    /// Target architecture (`entry/libs/<abi>`).
    pub(crate) arch: Arch,
    /// The native library (`libnsh_platform_harmonyos.so`).
    pub(crate) library: &'a Path,
    /// `nsh build`'s output: a TSX app's `bundle.js`, `app.json`,
    /// `capabilities.json`, and the app's `assets/`.
    pub(crate) build: &'a Path,
    /// Whether this is a release package (omits `.map` source maps from rawfile).
    pub(crate) release: bool,
    /// The OS the HAP targets.
    pub(crate) runtime_os: RuntimeOs,
    /// The minimum API level the native library and HAP target.
    pub(crate) min_api: ApiLevel,
    /// The API of the OpenHarmony SDK hvigor builds with ([`MIN_API`]
    /// when unknown).
    pub(crate) compile_api: u32,
    /// ArkTS host capabilities to materialize in `nsh/src/main/ets/` and `Index.ets`.
    pub(crate) host_features: HostFeatures,
}

/// Signing settings resolved from an existing `.sign/sign-config.json5` and
/// `build-profile.json5`.
#[derive(Debug, Clone, Default, PartialEq)]
struct PreservedSigning {
    signing_configs: Vec<Value>,
    product_signing_config: Option<String>,
    signed: bool,
    uses_sign_config_file: bool,
    /// The `type` of the `.sign/sign-config.json5` entry the product uses
    /// (`HarmonyOS` or `OpenHarmony`).
    sign_file_type: Option<String>,
    /// The product's signing config that [`PreservedSigning::for_runtime`]
    /// left out, for the next build of the other runtime.
    skipped_signing_config: Option<String>,
}

impl PreservedSigning {
    /// Leaves out the product's `signingConfig` when `.sign/sign-config.json5`
    /// has it for the other runtime: both runtimes share a project directory,
    /// and their devices don't install each other's signatures.
    fn for_runtime(mut self, runtime_os: RuntimeOs) -> Self {
        let other = match runtime_os {
            RuntimeOs::HarmonyOs => "OpenHarmony",
            RuntimeOs::OpenHarmony => "HarmonyOS",
        };
        if self.sign_file_type.as_deref() == Some(other) {
            self.skipped_signing_config = self.product_signing_config.take();
            self.signed = false;
            self.uses_sign_config_file = false;
        }
        self
    }
}

/// Reads signing config names and their `type` from
/// `<project_dir>/.sign/sign-config.json5` (DevEco Studio 26.0.1+) without
/// copying credentials into `build-profile.json5`.
fn read_sign_config_file(
    project_dir: &Path,
    target_product: &str,
) -> anyhow::Result<BTreeMap<String, Option<String>>> {
    let sign_config_path = join_all(project_dir, [".sign", "sign-config.json5"]);
    let text = match fs::read_to_string(&sign_config_path) {
        Ok(text) => text,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(err) => {
            return Err(err).with_context(|| format!("reading {}", sign_config_path.display()));
        }
    };
    let root = json5::from_str::<Value>(&text)
        .map_err(|err| anyhow::anyhow!("invalid JSON5 in {}: {err}", sign_config_path.display()))?;
    let root_obj = root.as_object().with_context(|| {
        format!(
            "{}: root value must be an object (preserving signing config for product `{target_product}`)",
            sign_config_path.display()
        )
    })?;

    let mut configs = BTreeMap::new();
    if let Some(raw_configs) = root_obj.get("signingConfigs") {
        let list = raw_configs.as_array().with_context(|| {
            format!(
                "{}: key `signingConfigs` must be an array (product `{target_product}`)",
                sign_config_path.display()
            )
        })?;
        for (idx, item) in list.iter().enumerate() {
            let obj = item.as_object().with_context(|| {
                format!(
                    "{}: key `signingConfigs[{idx}]` must be an object (product `{target_product}`)",
                    sign_config_path.display()
                )
            })?;
            let name = obj
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && s.trim() == *s)
                .with_context(|| {
                    format!(
                        "{}: key `signingConfigs[{idx}].name` must be a non-empty string without leading or trailing whitespace (product `{target_product}`)",
                        sign_config_path.display()
                    )
                })?;
            let kind = obj.get("type").and_then(Value::as_str).map(str::to_owned);
            if configs.insert(name.to_owned(), kind).is_some() {
                bail!(
                    "{}: duplicate signing config `{name}` in `signingConfigs` (product `{target_product}`)",
                    sign_config_path.display()
                );
            }
        }
    }

    Ok(configs)
}

/// Reads `.sign/sign-config.json5` (DevEco Studio 26.0.1+) and
/// `build-profile.json5` to resolve `app.signingConfigs`, the target product's
/// `signingConfig` reference, and whether the target product is signed:
/// 1. First-time generation (`build-profile.json5` missing) or single-product
///    upgrade (`products.len() <= 1`) -> defaults product `signingConfig` to
///    `"default"` (matching DevEco Studio's template) unless only non-default
///    configs are defined.
/// 2. Valid existing profile -> preserves `app.signingConfigs` from
///    `build-profile.json5` only (never copying `.sign/sign-config.json5`
///    entries), preserves an intentionally omitted `signingConfig` on
///    `target_product` in multi-product profiles (`products.len() > 1`), and
///    resolves `target_product`'s `signingConfig` across both sources, or the
///    one a build for the other runtime left out
///    ([`PreservedSigning::for_runtime`]).
/// 3. Unparseable files, schema violations, duplicate names, or dangling
///    signing references -> returns an error naming the file, key, and product
///    so existing files stay intact.
fn read_preserved_signing(
    project_dir: &Path,
    target_product: &str,
) -> anyhow::Result<PreservedSigning> {
    let sign_file = read_sign_config_file(project_dir, target_product)?;
    let profile_path = project_dir.join("build-profile.json5");

    let mut signing_configs = Vec::new();
    let mut profile_names = BTreeSet::new();
    let mut product_signing_config = None;
    let mut preserve_omitted_product_signing = false;

    let profile_text = match fs::read_to_string(&profile_path) {
        Ok(text) => Some(text),
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(err).with_context(|| format!("reading {}", profile_path.display()));
        }
    };

    if let Some(text) = profile_text {
        let root = json5::from_str::<Value>(&text)
            .map_err(|err| anyhow::anyhow!("invalid JSON5 in {}: {err}", profile_path.display()))?;
        let root_obj = root.as_object().with_context(|| {
            format!(
                "{}: root value must be an object (preserving signing config for product `{target_product}`)",
                profile_path.display()
            )
        })?;
        if let Some(app_val) = root_obj.get("app") {
            let app = app_val.as_object().with_context(|| {
                format!(
                    "{}: key `app` must be an object (product `{target_product}`)",
                    profile_path.display()
                )
            })?;

            if let Some(raw_configs) = app.get("signingConfigs") {
                let list = raw_configs.as_array().with_context(|| {
                    format!(
                        "{}: key `app.signingConfigs` must be an array (product `{target_product}`)",
                        profile_path.display()
                    )
                })?;
                for (idx, item) in list.iter().enumerate() {
                    let obj = item.as_object().with_context(|| {
                        format!(
                            "{}: key `app.signingConfigs[{idx}]` must be an object (product `{target_product}`)",
                            profile_path.display()
                        )
                    })?;
                    let name = obj
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && s.trim() == *s)
                        .with_context(|| {
                            format!(
                                "{}: key `app.signingConfigs[{idx}].name` must be a non-empty string without leading or trailing whitespace (product `{target_product}`)",
                                profile_path.display()
                            )
                        })?;
                    if !profile_names.insert(name.to_owned()) {
                        bail!(
                            "{}: duplicate signing config `{name}` in `app.signingConfigs` (product `{target_product}`)",
                            profile_path.display()
                        );
                    }
                    signing_configs.push(item.clone());
                }
            }

            let has_config =
                |name: &str| sign_file.contains_key(name) || profile_names.contains(name);
            let any_configs = !sign_file.is_empty() || !profile_names.is_empty();

            if let Some(raw_products) = app.get("products") {
                let products = raw_products.as_array().with_context(|| {
                    format!(
                        "{}: key `app.products` must be an array (product `{target_product}`)",
                        profile_path.display()
                    )
                })?;
                for (idx, item) in products.iter().enumerate() {
                    let obj = item.as_object().with_context(|| {
                        format!(
                            "{}: key `app.products[{idx}]` must be an object (product `{target_product}`)",
                            profile_path.display()
                        )
                    })?;
                    if obj.get("name").and_then(Value::as_str) != Some(target_product) {
                        continue;
                    }
                    if let Some(raw_ref) = obj.get("signingConfig") {
                        let name = raw_ref
                            .as_str()
                            .filter(|s| !s.is_empty() && s.trim() == *s)
                            .with_context(|| {
                                format!(
                                    "{}: key `app.products[name=\"{target_product}\"].signingConfig` must be a non-empty string without leading or trailing whitespace",
                                    profile_path.display()
                                )
                            })?;
                        if has_config(name) || (name == "default" && !any_configs) {
                            product_signing_config = Some(name.to_owned());
                        } else {
                            bail!(
                                "{}: product `{target_product}` references `app.products[name=\"{target_product}\"].signingConfig` = `{name}`, which is not defined in `app.signingConfigs` or `.sign/sign-config.json5`",
                                profile_path.display()
                            );
                        }
                    } else if products.len() > 1 {
                        preserve_omitted_product_signing = true;
                    }
                    break;
                }
            }
        }
    }

    if product_signing_config.is_none() && !preserve_omitted_product_signing {
        product_signing_config = read_managed_manifest(project_dir)
            .skipped_signing_config
            .filter(|name| sign_file.contains_key(name) || profile_names.contains(name));
    }
    let any_configs = !sign_file.is_empty() || !profile_names.is_empty();
    if product_signing_config.is_none()
        && !preserve_omitted_product_signing
        && (sign_file.contains_key("default") || !any_configs)
    {
        product_signing_config = Some("default".to_owned());
    }

    let signed = product_signing_config
        .as_deref()
        .is_some_and(|name| sign_file.contains_key(name) || profile_names.contains(name));
    let uses_sign_config_file = product_signing_config
        .as_deref()
        .is_some_and(|name| sign_file.contains_key(name));
    let sign_file_type = product_signing_config
        .as_deref()
        .and_then(|name| sign_file.get(name).cloned().flatten());

    Ok(PreservedSigning {
        signing_configs,
        product_signing_config,
        signed,
        uses_sign_config_file,
        sign_file_type,
        skipped_signing_config: None,
    })
}

/// Verifies the rendered `build-profile.json5` in memory before touching the
/// existing file on disk.
fn validate_build_profile(
    rendered: &str,
    expected: &PreservedSigning,
    target_product: &str,
) -> anyhow::Result<()> {
    let parsed: Value = serde_json::from_str(rendered)
        .context("generated build-profile.json5 is not valid JSON")?;
    let actual_configs = parsed
        .pointer("/app/signingConfigs")
        .and_then(Value::as_array)
        .context("generated build-profile.json5 is missing `app.signingConfigs`")?;
    if actual_configs != &expected.signing_configs {
        bail!(
            "generated build-profile.json5 `app.signingConfigs` does not match preserved signing configs"
        );
    }
    let product = parsed
        .pointer("/app/products")
        .and_then(Value::as_array)
        .and_then(|products| {
            products
                .iter()
                .find(|p| p.get("name").and_then(Value::as_str) == Some(target_product))
        })
        .with_context(|| {
            format!("generated build-profile.json5 is missing product `{target_product}`")
        })?;
    let actual_ref = product.get("signingConfig").and_then(Value::as_str);
    if actual_ref != expected.product_signing_config.as_deref() {
        bail!("generated build-profile.json5 product `{target_product}` signingConfig mismatch");
    }
    Ok(())
}

/// Escapes `value` for a JSON string's contents.
fn json_text(value: &str) -> String {
    let quoted = serde_json::to_string(value).unwrap_or_default();
    quoted[1..quoted.len() - 1].to_owned()
}

fn indent_json(value: &Value, indent: usize) -> String {
    let pretty = serde_json::to_string_pretty(value).expect("serializing valid JSON");
    let pad = " ".repeat(indent);
    let mut out = String::with_capacity(pretty.len() + 64);
    for (i, line) in pretty.lines().enumerate() {
        if i > 0 {
            out.push('\n');
            out.push_str(&pad);
        }
        out.push_str(line);
    }
    out
}

fn build_permissions_and_strings(
    harmonyos: &HarmonyMeta,
    web_microphone: bool,
    web_camera: bool,
    system_quit: bool,
) -> (String, Option<String>, BTreeMap<String, String>) {
    // Haptics has no nsh capability; VIBRATE is a normal permission for every app.
    let mut permissions = vec![
        Permission {
            name: "ohos.permission.INTERNET".to_owned(),
            reason: None,
            localized_reasons: BTreeMap::new(),
            used_scene: None,
        },
        Permission {
            name: "ohos.permission.GET_NETWORK_INFO".to_owned(),
            reason: None,
            localized_reasons: BTreeMap::new(),
            used_scene: None,
        },
        Permission {
            name: "ohos.permission.VIBRATE".to_owned(),
            reason: None,
            localized_reasons: BTreeMap::new(),
            used_scene: None,
        },
        Permission {
            name: "ohos.permission.PRIVACY_WINDOW".to_owned(),
            reason: None,
            localized_reasons: BTreeMap::new(),
            used_scene: None,
        },
    ];
    if system_quit {
        permissions.push(Permission {
            name: "ohos.permission.PREPARE_APP_TERMINATE".to_owned(),
            reason: None,
            localized_reasons: BTreeMap::new(),
            used_scene: None,
        });
    }
    for extra in &harmonyos.permissions {
        match permissions.iter_mut().find(|p| p.name == extra.name) {
            None => permissions.push(extra.clone()),
            Some(existing) => {
                if extra.reason.is_some() {
                    existing.reason = extra.reason.clone();
                    existing.localized_reasons = extra.localized_reasons.clone();
                }
                if extra.used_scene.is_some() {
                    existing.used_scene = extra.used_scene.clone();
                }
            }
        }
    }
    crate::module_meta::apply_read_imagevideo_defaults(&mut permissions);
    for (declared, name, default_reason) in [
        (
            web_microphone,
            "ohos.permission.MICROPHONE",
            "The app's web pages use the microphone.",
        ),
        (
            web_camera,
            "ohos.permission.CAMERA",
            "The app's web pages use the camera.",
        ),
    ] {
        if !declared {
            continue;
        }
        let default_scene = || UsedScene {
            abilities: vec!["EntryAbility".to_owned()],
            when: "inuse".to_owned(),
        };
        match permissions.iter_mut().find(|p| p.name == name) {
            None => permissions.push(Permission {
                name: name.to_owned(),
                reason: Some(default_reason.to_owned()),
                localized_reasons: BTreeMap::new(),
                used_scene: Some(default_scene()),
            }),
            Some(existing) => {
                if existing.reason.is_none() {
                    existing.reason = Some(default_reason.to_owned());
                }
                if existing.used_scene.is_none() {
                    existing.used_scene = Some(default_scene());
                }
            }
        }
    }

    let mut strings: BTreeMap<String, String> = BTreeMap::new();
    let mut localized_maps: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut perm_values = Vec::with_capacity(permissions.len());
    for perm in permissions {
        let mut obj = Map::new();
        obj.insert("name".to_owned(), Value::String(perm.name.clone()));
        if let Some(reason) = perm.reason {
            let reason_ref = if reason.starts_with("$string:") {
                if reason == "$string:nsh_microphone_reason" {
                    strings
                        .entry("nsh_microphone_reason".to_owned())
                        .or_insert_with(|| "Recognize speech in the Native Shell app.".to_owned());
                } else if reason == "$string:nsh_location_reason" {
                    strings
                        .entry("nsh_location_reason".to_owned())
                        .or_insert_with(|| "The app shows where you are.".to_owned());
                }
                reason
            } else {
                let key = permission_reason_key(&perm.name);
                strings.entry(key.clone()).or_insert(reason);
                for (locale, text) in perm.localized_reasons {
                    localized_maps
                        .entry(locale)
                        .or_default()
                        .entry(key.clone())
                        .or_insert(text);
                }
                format!("$string:{key}")
            };
            obj.insert("reason".to_owned(), Value::String(reason_ref));
        }
        if let Some(scene) = perm.used_scene {
            obj.insert(
                "usedScene".to_owned(),
                json!({
                    "abilities": scene.abilities,
                    "when": scene.when,
                }),
            );
        }
        perm_values.push(Value::Object(obj));
    }

    // App/crate explicit `harmonyos.strings` override auto-generated defaults.
    for (k, v) in &harmonyos.strings {
        strings.insert(k.clone(), v.clone());
    }
    for (locale, entries) in &harmonyos.localized_strings {
        let target = localized_maps.entry(locale.clone()).or_default();
        for (k, v) in entries {
            target.insert(k.clone(), v.clone());
        }
    }

    let render_entries = |map: BTreeMap<String, String>| -> String {
        let string_values: Vec<Value> = map
            .into_iter()
            .map(|(name, value)| json!({ "name": name, "value": value }))
            .collect();
        indent_json(&Value::Array(string_values), 2)
    };

    let entry_strings = if strings.is_empty() {
        None
    } else {
        Some(render_entries(strings))
    };

    let localized_strings = localized_maps
        .into_iter()
        .filter(|(_, entries)| !entries.is_empty())
        .map(|(locale, entries)| {
            let rendered = format!("{{\n  \"string\": {}\n}}\n", render_entries(entries));
            (locale, rendered)
        })
        .collect();

    (
        indent_json(&Value::Array(perm_values), 4),
        entry_strings,
        localized_strings,
    )
}

/// Characters percent-encoded in RFC 3986 URI path segments (along with all
/// non-ASCII UTF-8 bytes) for OpenHarmony `skill.cpp` raw byte matching.
const LINK_PATH_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}')
    .add(b'^')
    .add(b'|')
    .add(b'\\')
    .add(b'[')
    .add(b']');

/// Maximum number of `linkFeature` declarations allowed per OpenHarmony bundle.
const MAX_LINK_FEATURES: usize = 150;

fn push_unique_value(list: &mut Vec<Value>, value: Value) {
    if !list.contains(&value) {
        list.push(value);
    }
}

fn push_unique_string(list: &mut Vec<String>, value: String) {
    if !list.contains(&value) {
        list.push(value);
    }
}

/// Translates one NSH [`WebLink`](nsh_core::url_scheme::WebLink) into
/// OpenHarmony `module.json5` skill URI entries.
///
/// OpenHarmony's `Skill::MatchUri` concatenates `scheme://host` + `/` +
/// `path|pathStartWith|pathRegex` verbatim and compares `host` literally without
/// subdomain wildcard matching:
/// - Wildcard hosts (`*.example.com`) cannot be faithfully expressed and fail
///   packaging with a clear diagnostic naming the host.
/// - `paths: []` or `/*` emits a host-only URI matching every path on the host.
/// - Exact root `"/"` uses `"pathRegex": "$"` (never empty `"path": ""`, which
///   OpenHarmony treats as matching every path).
/// - Prefix and exact paths strip only the single leading `/` inserted by the
///   system matcher while preserving meaningful trailing `/` (so `/items/*`
///   becomes `pathStartWith: "items/"` and rejects `/items2/a`).
fn web_link_uris(link: &nsh_core::url_scheme::WebLink) -> anyhow::Result<Vec<Value>> {
    let host = link.host();
    if host.starts_with("*.") {
        bail!(
            "nsh.json links: HarmonyOS App Linking does not support wildcard subdomain host `{host}`; list each explicit subdomain host instead"
        );
    }
    if link.paths().is_empty() || link.paths().iter().any(|p| p == "/*") {
        return Ok(vec![json!({
            "scheme": "https",
            "host": host,
        })]);
    }
    let mut uris = Vec::new();
    for path in link.paths() {
        if path == "/" {
            push_unique_value(
                &mut uris,
                json!({
                    "scheme": "https",
                    "host": host,
                    "pathRegex": "$",
                }),
            );
            continue;
        }
        let (field, raw_rel) = if let Some(prefix) = path.strip_suffix('*') {
            ("pathStartWith", prefix.strip_prefix('/').unwrap_or(prefix))
        } else {
            ("path", path.strip_prefix('/').unwrap_or(path))
        };
        let encoded = utf8_percent_encode(raw_rel, LINK_PATH_ENCODE_SET).to_string();
        push_unique_value(
            &mut uris,
            json!({
                "scheme": "https",
                "host": host,
                field: encoded,
            }),
        );
        if encoded != raw_rel {
            push_unique_value(
                &mut uris,
                json!({
                    "scheme": "https",
                    "host": host,
                    field: raw_rel,
                }),
            );
        }
    }
    Ok(uris)
}

/// Maps a lowercase file extension (without leading dot) to an OpenHarmony
/// preset Uniform Type Descriptor (UTD) when one exists.
fn preset_utd_for_extension(ext: &str) -> Option<&'static str> {
    match ext {
        "txt" | "log" | "ini" | "cfg" | "conf" => Some("general.plain-text"),
        "md" | "markdown" => Some("general.markdown"),
        "html" | "htm" => Some("general.html"),
        "xml" => Some("general.xml"),
        "json" => Some("general.json"),
        "yaml" | "yml" => Some("general.yaml"),
        "csv" => Some("general.comma-separated-values-text"),
        "tsv" => Some("general.tab-separated-values-text"),
        "css" => Some("general.css"),
        "js" | "mjs" | "cjs" => Some("general.java-script"),
        "ts" | "mts" | "cts" => Some("general.type-script"),
        "rtf" => Some("general.rtf"),
        "pdf" => Some("com.adobe.pdf"),
        "doc" => Some("com.microsoft.word.doc"),
        "docx" => Some("org.openxmlformats.wordprocessingml.document"),
        "xls" => Some("com.microsoft.excel.xls"),
        "xlsx" => Some("org.openxmlformats.spreadsheetml.sheet"),
        "ppt" => Some("com.microsoft.powerpoint.ppt"),
        "pptx" => Some("org.openxmlformats.presentationml.presentation"),
        "epub" => Some("org.idpf.epub-container"),
        "png" => Some("general.png"),
        "jpg" | "jpeg" | "jpe" => Some("general.jpeg"),
        "gif" => Some("general.gif"),
        "webp" => Some("org.webmproject.webp"),
        "bmp" => Some("com.microsoft.bmp"),
        "svg" => Some("general.svg"),
        "ico" => Some("com.microsoft.ico"),
        "tif" | "tiff" => Some("general.tiff"),
        "heic" => Some("general.heic"),
        "heif" => Some("general.heif"),
        "avif" => Some("general.avif"),
        "mp4" | "m4v" => Some("general.mpeg-4"),
        "mov" => Some("com.apple.quicktime-movie"),
        "avi" => Some("general.avi"),
        "mkv" => Some("org.matroska.mkv"),
        "webm" => Some("org.webmproject.webm"),
        "3gp" => Some("general.3gpp"),
        "mp3" => Some("general.mp3"),
        "wav" => Some("com.microsoft.waveform-audio"),
        "aac" => Some("general.aac"),
        "m4a" => Some("general.mpeg-4-audio"),
        "flac" => Some("general.flac"),
        "ogg" | "oga" => Some("general.ogg"),
        "opus" => Some("general.opus"),
        "zip" => Some("general.zip-archive"),
        "tar" => Some("general.tar-archive"),
        "gz" | "gzip" => Some("org.gnu.gnu-zip-archive"),
        "bz2" => Some("general.bz2-archive"),
        "7z" => Some("general.7z-archive"),
        "rar" => Some("general.rar-archive"),
        _ => None,
    }
}

/// Maps a MIME type (including wildcards like `video/*`, which OpenHarmony's
/// `Skill::MatchUtd` rejects if passed literally) to a preset OpenHarmony UTD.
fn preset_utd_for_mime(mime: &str) -> Option<&'static str> {
    match mime.to_ascii_lowercase().as_str() {
        "image/*" => Some("general.image"),
        "video/*" => Some("general.video"),
        "audio/*" => Some("general.audio"),
        "text/*" => Some("general.text"),
        "*/*" | "application/octet-stream" => Some("general.file"),
        "text/plain" => Some("general.plain-text"),
        "text/markdown" => Some("general.markdown"),
        "text/html" => Some("general.html"),
        "text/xml" | "application/xml" => Some("general.xml"),
        "application/json" | "text/json" => Some("general.json"),
        "text/csv" => Some("general.comma-separated-values-text"),
        "text/css" => Some("general.css"),
        "text/javascript" | "application/javascript" => Some("general.java-script"),
        "application/pdf" => Some("com.adobe.pdf"),
        "image/png" => Some("general.png"),
        "image/jpeg" => Some("general.jpeg"),
        "image/gif" => Some("general.gif"),
        "image/webp" => Some("org.webmproject.webp"),
        "image/bmp" => Some("com.microsoft.bmp"),
        "image/svg+xml" => Some("general.svg"),
        "image/tiff" => Some("general.tiff"),
        "image/heic" => Some("general.heic"),
        "image/heif" => Some("general.heif"),
        "video/mp4" => Some("general.mpeg-4"),
        "video/quicktime" => Some("com.apple.quicktime-movie"),
        "video/x-msvideo" => Some("general.avi"),
        "video/x-matroska" => Some("org.matroska.mkv"),
        "video/webm" => Some("org.webmproject.webm"),
        "audio/mpeg" => Some("general.mp3"),
        "audio/wav" | "audio/x-wav" => Some("com.microsoft.waveform-audio"),
        "audio/aac" => Some("general.aac"),
        "audio/mp4" => Some("general.mpeg-4-audio"),
        "audio/flac" => Some("general.flac"),
        "audio/ogg" => Some("general.ogg"),
        "application/zip" => Some("general.zip-archive"),
        "application/gzip" => Some("org.gnu.gnu-zip-archive"),
        "application/epub+zip" => Some("org.idpf.epub-container"),
        _ => None,
    }
}

/// Maps common Apple UTIs (`contentTypes`) to OpenHarmony preset UTDs, and
/// passes through OpenHarmony `general.*` UTDs directly.
fn resolve_utd_for_content_type(uti: &str) -> Option<String> {
    let lowered = uti.trim().to_ascii_lowercase();
    let mapped = match lowered.as_str() {
        "public.plain-text" => Some("general.plain-text"),
        "public.text" | "public.utf8-plain-text" => Some("general.text"),
        "public.html" => Some("general.html"),
        "public.xml" => Some("general.xml"),
        "public.json" => Some("general.json"),
        "public.comma-separated-values-text" => Some("general.comma-separated-values-text"),
        "com.adobe.pdf" => Some("com.adobe.pdf"),
        "public.image" => Some("general.image"),
        "public.png" => Some("general.png"),
        "public.jpeg" => Some("general.jpeg"),
        "com.compuserve.gif" => Some("general.gif"),
        "public.svg-image" => Some("general.svg"),
        "public.heic" => Some("general.heic"),
        "public.heif" => Some("general.heif"),
        "public.movie" | "public.video" => Some("general.video"),
        "public.mpeg-4" => Some("general.mpeg-4"),
        "com.apple.quicktime-movie" => Some("com.apple.quicktime-movie"),
        "public.audio" => Some("general.audio"),
        "public.mp3" => Some("general.mp3"),
        "public.mpeg-4-audio" => Some("general.mpeg-4-audio"),
        "com.microsoft.waveform-audio" => Some("com.microsoft.waveform-audio"),
        "public.zip-archive" => Some("general.zip-archive"),
        "public.data" | "public.content" | "public.item" => Some("general.file"),
        _ => None,
    };
    if let Some(utd) = mapped {
        return Some(utd.to_owned());
    }
    if lowered.starts_with("general.") && lowered.len() > "general.".len() {
        return Some(lowered);
    }
    None
}

struct FileTypeArtifacts {
    skills: Vec<Value>,
    custom_utd_json: Option<String>,
    runtime_file_types_json: Option<String>,
}

fn sanitize_utd_prefix(bundle_id: &str) -> String {
    let sanitized: String = bundle_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "com.example.app".to_owned()
    } else {
        sanitized
    }
}

/// Builds OpenHarmony `viewData` / `sendData` skills, optional custom
/// `arkdata/utd/utd.json5` declarations, and the runtime `nsh-file-types.json`
/// manifest from `nsh.json` `"fileTypes"` so packaging and runtime launch
/// filtering share one exact UTD mapping.
fn build_file_type_skills(
    bundle_id: &str,
    file_types: &[nsh_core::file_type::FileType],
) -> anyhow::Result<FileTypeArtifacts> {
    if file_types.is_empty() {
        return Ok(FileTypeArtifacts {
            skills: Vec::new(),
            custom_utd_json: None,
            runtime_file_types_json: None,
        });
    }
    let utd_prefix = sanitize_utd_prefix(bundle_id);
    let mut view_types: Vec<String> = Vec::new();
    let mut send_utds: Vec<String> = Vec::new();
    let mut runtime_extensions: Vec<String> = Vec::new();
    let mut runtime_mime_types: Vec<String> = Vec::new();
    let mut custom_utds: Vec<Value> = Vec::new();

    for (index, ft) in file_types.iter().enumerate() {
        let mut custom_exts: Vec<String> = Vec::new();
        for ext in &ft.extensions {
            let cleaned = ext.trim().trim_start_matches('.').to_ascii_lowercase();
            if !cleaned.is_empty() {
                push_unique_string(&mut runtime_extensions, cleaned.clone());
            }
            if let Some(utd) = preset_utd_for_extension(&cleaned) {
                push_unique_string(&mut view_types, utd.to_owned());
                push_unique_string(&mut send_utds, utd.to_owned());
            } else if !cleaned.is_empty() {
                custom_exts.push(format!(".{cleaned}"));
            }
        }
        let mut exact_mimes: Vec<String> = Vec::new();
        for mime in &ft.mime_types {
            let lowered = mime.trim().to_ascii_lowercase();
            if !lowered.is_empty() {
                push_unique_string(&mut runtime_mime_types, lowered.clone());
            }
            if let Some(utd) = preset_utd_for_mime(&lowered) {
                push_unique_string(&mut view_types, utd.to_owned());
                push_unique_string(&mut send_utds, utd.to_owned());
            } else if !lowered.is_empty() && !lowered.contains('*') {
                push_unique_string(&mut exact_mimes, lowered.clone());
                if custom_exts.is_empty() {
                    push_unique_string(&mut view_types, lowered);
                }
            }
        }
        for uti in &ft.content_types {
            if let Some(utd) = resolve_utd_for_content_type(uti) {
                push_unique_string(&mut view_types, utd.clone());
                push_unique_string(&mut send_utds, utd);
            }
        }
        if !custom_exts.is_empty() {
            let type_id = format!("{utd_prefix}.nsh_filetype_{index}");
            let mut decl = Map::new();
            decl.insert("TypeId".to_owned(), Value::String(type_id.clone()));
            decl.insert("BelongingToTypes".to_owned(), json!(["general.file"]));
            decl.insert(
                "FilenameExtensions".to_owned(),
                Value::Array(custom_exts.into_iter().map(Value::String).collect()),
            );
            if !exact_mimes.is_empty() {
                decl.insert(
                    "MIMETypes".to_owned(),
                    Value::Array(exact_mimes.into_iter().map(Value::String).collect()),
                );
            }
            decl.insert("Description".to_owned(), Value::String(ft.name.clone()));
            decl.insert("ReferenceURL".to_owned(), Value::String(String::new()));
            custom_utds.push(Value::Object(decl));
            push_unique_string(&mut view_types, type_id.clone());
            push_unique_string(&mut send_utds, type_id);
        }
    }

    if view_types.len() > MAX_LINK_FEATURES {
        bail!(
            "nsh.json fileTypes expands to {} HarmonyOS FileOpen entries (limit is {MAX_LINK_FEATURES})",
            view_types.len()
        );
    }

    let mut skills = Vec::new();
    if !view_types.is_empty() {
        let uris: Vec<Value> = view_types
            .iter()
            .map(|ty| {
                json!({
                    "scheme": "file",
                    "type": ty,
                    "linkFeature": "FileOpen",
                })
            })
            .collect();
        skills.push(json!({
            "actions": ["ohos.want.action.viewData"],
            "uris": uris,
        }));
    }
    if !send_utds.is_empty() {
        let uris: Vec<Value> = send_utds
            .iter()
            .map(|utd| {
                json!({
                    "scheme": "file",
                    "utd": utd,
                    "maxFileSupported": 16,
                })
            })
            .collect();
        skills.push(json!({
            "actions": ["ohos.want.action.sendData"],
            "uris": uris,
        }));
    }
    let custom_utd_json = if custom_utds.is_empty() {
        None
    } else {
        Some(
            serde_json::to_string_pretty(&json!({
                "UniformDataTypeDeclarations": custom_utds,
            }))
            .expect("serializing custom utd.json5"),
        )
    };
    let runtime_file_types_json =
        if send_utds.is_empty() && runtime_extensions.is_empty() && runtime_mime_types.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string_pretty(&json!({
                    "utds": send_utds,
                    "extensions": runtime_extensions,
                    "mimeTypes": runtime_mime_types,
                }))
                .expect("serializing runtime nsh-file-types.json"),
            )
        };
    Ok(FileTypeArtifacts {
        skills,
        custom_utd_json,
        runtime_file_types_json,
    })
}

fn ability_skills_value(
    bundle_id: &str,
    schemes: &[String],
    links: &[nsh_core::url_scheme::WebLink],
    file_types: &[nsh_core::file_type::FileType],
    push: bool,
) -> anyhow::Result<(Value, FileTypeArtifacts)> {
    let mut skills = vec![json!({
        "entities": ["entity.system.home"],
        "actions": ["action.system.home"],
    })];
    if push {
        skills.push(json!({
            "actions": ["action.ohos.push.listener"],
        }));
    }
    if !schemes.is_empty() {
        let uris: Vec<Value> = schemes.iter().map(|s| json!({ "scheme": s })).collect();
        skills.push(json!({
            "entities": ["entity.system.browsable"],
            "actions": ["ohos.want.action.viewData"],
            "uris": uris,
        }));
    }
    if !links.is_empty() {
        let mut uris = Vec::new();
        for link in links {
            for uri in web_link_uris(link)? {
                push_unique_value(&mut uris, uri);
            }
        }
        skills.push(json!({
            "entities": ["entity.system.browsable"],
            "actions": ["ohos.want.action.viewData"],
            "domainVerify": true,
            "uris": uris,
        }));
    }
    let mut file_artifacts = build_file_type_skills(bundle_id, file_types)?;
    skills.extend(std::mem::take(&mut file_artifacts.skills));
    Ok((Value::Array(skills), file_artifacts))
}

const LAYERED_IMAGE_JSON: &str = "{\n  \"layered-image\": {\n    \"background\": \"$media:app_icon_background\",\n    \"foreground\": \"$media:app_icon_foreground\"\n  }\n}\n";

struct StagedIcon {
    app_icon_ref: &'static str,
    files: Vec<(&'static str, Vec<u8>)>,
}

fn encode_png(img: &image::RgbaImage) -> anyhow::Result<Vec<u8>> {
    let mut buf = std::io::Cursor::new(Vec::new());
    img.write_to(&mut buf, image::ImageFormat::Png)
        .context("encoding generated HarmonyOS icon PNG")?;
    Ok(buf.into_inner())
}

fn opaque_corner_dimensions(png_bytes: &[u8]) -> Option<(u32, u32)> {
    let img = image::load_from_memory_with_format(png_bytes, image::ImageFormat::Png)
        .ok()?
        .into_rgba8();
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return None;
    }
    [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]
        .into_iter()
        .all(|(x, y)| img.get_pixel(x, y).0[3] == 255)
        .then_some((w, h))
}

fn stage_app_icon(icon: Option<&AppIcon>) -> anyhow::Result<StagedIcon> {
    let Some(icon) = icon else {
        return Ok(StagedIcon {
            app_icon_ref: "$media:app_icon",
            files: Vec::new(),
        });
    };
    match icon {
        AppIcon::Single(path) => {
            let bytes =
                fs::read(path).with_context(|| format!("reading the icon {}", path.display()))?;
            if let Some((w, h)) = opaque_corner_dimensions(&bytes) {
                // Full-bleed opaque icons are staged as a HarmonyOS layered-image
                // (`background` + transparent `foreground`) so HarmonyOS NEXT and
                // HarmonyOS PC (`2in1`) mask them edge-to-edge instead of shrinking
                // a single-layer icon onto a white legacy backing plate.
                let transparent_fg = encode_png(&image::RgbaImage::new(w, h))?;
                Ok(StagedIcon {
                    app_icon_ref: "$media:layered_image",
                    files: vec![
                        ("app_icon.png", bytes.clone()),
                        ("app_icon_background.png", bytes),
                        ("app_icon_foreground.png", transparent_fg),
                        ("layered_image.json", LAYERED_IMAGE_JSON.as_bytes().to_vec()),
                    ],
                })
            } else {
                Ok(StagedIcon {
                    app_icon_ref: "$media:app_icon",
                    files: vec![("app_icon.png", bytes)],
                })
            }
        }
        AppIcon::Layered {
            foreground,
            background,
        } => {
            let fg_bytes = fs::read(foreground)
                .with_context(|| format!("reading foreground icon {}", foreground.display()))?;
            let fg_img = image::load_from_memory_with_format(&fg_bytes, image::ImageFormat::Png)
                .with_context(|| format!("decoding foreground icon {}", foreground.display()))?
                .into_rgba8();
            let (fw, fh) = fg_img.dimensions();
            if fw == 0 || fh == 0 {
                bail!(
                    "foreground icon {} has zero dimensions",
                    foreground.display()
                );
            }
            let (bg_bytes, mut flat) = match background {
                IconBackground::Image(bg_path) => {
                    let bytes = fs::read(bg_path).with_context(|| {
                        format!("reading background icon {}", bg_path.display())
                    })?;
                    let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
                        .with_context(|| format!("decoding background icon {}", bg_path.display()))?
                        .into_rgba8();
                    if img.width() == 0 || img.height() == 0 {
                        bail!("background icon {} has zero dimensions", bg_path.display());
                    }
                    (bytes, img)
                }
                IconBackground::Color(rgba) => {
                    let img = image::RgbaImage::from_pixel(fw, fh, image::Rgba(*rgba));
                    let bytes = encode_png(&img)?;
                    (bytes, img)
                }
            };
            if flat.dimensions() == (fw, fh) {
                image::imageops::overlay(&mut flat, &fg_img, 0, 0);
            } else {
                let resized = resize_premultiplied(&fg_img, flat.width(), flat.height());
                image::imageops::overlay(&mut flat, &resized, 0, 0);
            }
            let start_bytes = encode_png(&flat)?;
            Ok(StagedIcon {
                app_icon_ref: "$media:layered_image",
                files: vec![
                    ("app_icon.png", start_bytes),
                    ("app_icon_background.png", bg_bytes),
                    ("app_icon_foreground.png", fg_bytes),
                    ("layered_image.json", LAYERED_IMAGE_JSON.as_bytes().to_vec()),
                ],
            })
        }
    }
}

fn resize_premultiplied(source: &image::RgbaImage, width: u32, height: u32) -> image::RgbaImage {
    let mut premultiplied = image::DynamicImage::ImageRgba8(source.clone()).into_rgba32f();
    for pixel in premultiplied.pixels_mut() {
        let a = pixel[3];
        pixel[0] *= a;
        pixel[1] *= a;
        pixel[2] *= a;
    }
    let resized = image::imageops::resize(
        &premultiplied,
        width,
        height,
        image::imageops::FilterType::Lanczos3,
    );
    let mut out = image::RgbaImage::new(width, height);
    for (src, dst) in resized.pixels().zip(out.pixels_mut()) {
        let a = src[3].clamp(0.0, 1.0);
        let channel = |c: f32| {
            let v = if a > 0.0 { c / a } else { 0.0 };
            (v.clamp(0.0, 1.0) * 255.0).round() as u8
        };
        *dst = image::Rgba([
            channel(src[0]),
            channel(src[1]),
            channel(src[2]),
            (a * 255.0).round() as u8,
        ]);
    }
    out
}

struct StagedLaunchScreen {
    start_window_icon_ref: &'static str,
    base_background: String,
    dark_background: Option<String>,
    base_icon: Option<Vec<u8>>,
    dark_icon: Option<Vec<u8>>,
}

fn read_validated_png(path: &Path, label: &str) -> anyhow::Result<Vec<u8>> {
    let bytes = fs::read(path).with_context(|| format!("reading {label} {}", path.display()))?;
    let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .with_context(|| format!("decoding {label} {} as PNG", path.display()))?;
    if img.width() == 0 || img.height() == 0 {
        bail!("{label} {} has zero dimensions", path.display());
    }
    Ok(bytes)
}

fn stage_launch_screen(
    screen: Option<&LaunchScreen>,
    appearance: Option<&str>,
) -> anyhow::Result<StagedLaunchScreen> {
    let (light_bg, dark_bg) = match screen.and_then(|s| s.background.as_ref()) {
        Some(bg) => (
            format_harmony_color(*bg.light()),
            format_harmony_color(*bg.dark()),
        ),
        None => ("#ffffff".to_owned(), "#000000".to_owned()),
    };
    let (base_background, dark_background) = match appearance {
        Some("dark") => (dark_bg.clone(), Some(dark_bg)),
        Some("light") => (light_bg, None),
        _ => (light_bg, Some(dark_bg)),
    };

    let Some(img) = screen.and_then(|s| s.image.as_ref()) else {
        return Ok(StagedLaunchScreen {
            start_window_icon_ref: "$media:app_icon",
            base_background,
            dark_background,
            base_icon: None,
            dark_icon: None,
        });
    };

    let (base_icon, dark_icon) = match appearance {
        Some("dark") => (
            Some(read_validated_png(
                img.dark(),
                "harmonyos.launchScreen.image",
            )?),
            None,
        ),
        Some("light") => (
            Some(read_validated_png(
                img.light(),
                "harmonyos.launchScreen.image",
            )?),
            None,
        ),
        _ => {
            let light_bytes =
                read_validated_png(img.light(), "harmonyos.launchScreen.image.light")?;
            let dark_bytes = match img.dark_if_separate() {
                Some(dark_path) if dark_path != img.light() => Some(read_validated_png(
                    dark_path,
                    "harmonyos.launchScreen.image.dark",
                )?),
                _ => None,
            };
            (Some(light_bytes), dark_bytes)
        }
    };

    Ok(StagedLaunchScreen {
        start_window_icon_ref: "$media:start_window_icon",
        base_background,
        dark_background,
        base_icon,
        dark_icon,
    })
}

fn ability_declares_action(ability: &Map<String, Value>, target_action: &str) -> bool {
    ability
        .get("skills")
        .and_then(Value::as_array)
        .is_some_and(|skills| {
            skills.iter().any(|skill| {
                skill
                    .get("actions")
                    .and_then(Value::as_array)
                    .is_some_and(|actions| {
                        actions
                            .iter()
                            .any(|action| action.as_str() == Some(target_action))
                    })
            })
        })
}

#[allow(clippy::too_many_arguments)]
fn build_abilities(
    bundle_id: &str,
    schemes: &[String],
    links: &[nsh_core::url_scheme::WebLink],
    file_types: &[nsh_core::file_type::FileType],
    harmonyos: &HarmonyMeta,
    app_icon_ref: &str,
    start_window_icon_ref: &str,
    push: bool,
) -> anyhow::Result<(String, FileTypeArtifacts, bool)> {
    let custom_push_listener = harmonyos
        .abilities
        .iter()
        .any(|ability| ability_declares_action(ability, "action.ohos.push.listener"));
    let (skills, file_artifacts) = ability_skills_value(
        bundle_id,
        schemes,
        links,
        file_types,
        push && !custom_push_listener,
    )?;
    let mut entry = json!({
        "name": "EntryAbility",
        "srcEntry": "./ets/entryability/EntryAbility.ets",
        "icon": app_icon_ref,
        "label": "$string:app_name",
        "startWindowIcon": start_window_icon_ref,
        "startWindowBackground": "$color:start_window_background",
        "exported": true,
        "skills": skills,
    });
    if !harmonyos.background_modes.is_empty() {
        entry["backgroundModes"] = json!(harmonyos.background_modes);
    }
    let mut abilities = vec![entry];
    for ability in &harmonyos.abilities {
        let mut obj = ability.clone();
        obj.entry("icon".to_owned())
            .or_insert_with(|| Value::String(app_icon_ref.to_owned()));
        obj.entry("label".to_owned())
            .or_insert_with(|| Value::String("$string:app_name".to_owned()));
        obj.entry("startWindowIcon".to_owned())
            .or_insert_with(|| Value::String(start_window_icon_ref.to_owned()));
        obj.entry("startWindowBackground".to_owned())
            .or_insert_with(|| Value::String("$color:start_window_background".to_owned()));
        abilities.push(Value::Object(obj));
    }
    Ok((
        indent_json(&Value::Array(abilities), 4),
        file_artifacts,
        custom_push_listener,
    ))
}

fn build_module_extras(
    harmonyos: &HarmonyMeta,
    effective_providers: &PlatformProviders,
    system_quit: bool,
) -> String {
    let mut out = String::new();
    if !effective_providers.is_empty() || system_quit {
        out.push_str(",\n    \"srcEntry\": \"./ets/entryabilitystage/EntryAbilityStage.ets\"");
    }
    if !harmonyos.query_schemes.is_empty() {
        let schemes = Value::Array(
            harmonyos
                .query_schemes
                .iter()
                .cloned()
                .map(Value::String)
                .collect(),
        );
        out.push_str(",\n    \"querySchemes\": ");
        out.push_str(&indent_json(&schemes, 4));
    }
    if !harmonyos.metadata.is_empty() {
        let items: Vec<Value> = harmonyos
            .metadata
            .iter()
            .map(|item| {
                let mut obj = Map::new();
                obj.insert("name".to_owned(), Value::String(item.name.clone()));
                if let Some(v) = &item.value {
                    obj.insert("value".to_owned(), Value::String(v.clone()));
                }
                if let Some(r) = &item.resource {
                    obj.insert("resource".to_owned(), Value::String(r.clone()));
                }
                Value::Object(obj)
            })
            .collect();
        out.push_str(",\n    \"metadata\": ");
        out.push_str(&indent_json(&Value::Array(items), 4));
    }
    if !harmonyos.extension_abilities.is_empty() {
        let exts: Vec<Value> = harmonyos
            .extension_abilities
            .iter()
            .cloned()
            .map(Value::Object)
            .collect();
        out.push_str(",\n    \"extensionAbilities\": ");
        out.push_str(&indent_json(&Value::Array(exts), 4));
    }
    out
}

fn sanitize_dep_dir(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn fnv1a_32(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for b in input.bytes() {
        hash ^= u32::from(b);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn copy_ohpm_dir(from: &Path, to: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let name = entry.file_name();
        if matches!(
            name.to_str(),
            Some("oh_modules" | "node_modules" | "build" | ".hvigor" | ".git" | ".nsh" | "target")
        ) {
            continue;
        }
        let path = entry.path();
        let target = to.join(&name);
        if path.is_dir() {
            copy_ohpm_dir(&path, &target)?;
        } else {
            fs::copy(&path, target)?;
        }
    }
    Ok(())
}

fn read_existing_har_module_name(
    manifest: &Path,
    display_path: &Path,
    pkg: &str,
) -> anyhow::Result<Option<String>> {
    match fs::read_to_string(manifest) {
        Ok(text) => {
            let value = json5::from_str::<Value>(&text).map_err(|err| {
                anyhow::anyhow!(
                    "harmonyos.dependencies.{pkg}: invalid JSON5 in {}: {err}",
                    display_path.display()
                )
            })?;
            let module = value
                .get("module")
                .and_then(Value::as_object)
                .with_context(|| {
                    format!(
                        "harmonyos.dependencies.{pkg}: {} is missing object `module`",
                        display_path.display()
                    )
                })?;
            let name = module
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .with_context(|| {
                    format!(
                        "harmonyos.dependencies.{pkg}: {} has missing or empty `module.name`",
                        display_path.display()
                    )
                })?;
            Ok(Some(name.to_owned()))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err).with_context(|| {
            format!(
                "harmonyos.dependencies.{pkg}: reading {}",
                display_path.display()
            )
        }),
    }
}

/// Pre-validates local ohpm dependencies (existence, HAR JSON5 `module.json5`
/// syntax/name, and module name collisions) before removing any generated files.
fn validate_ohpm_dependencies(harmonyos: &HarmonyMeta) -> anyhow::Result<()> {
    let mut seen_module_names: BTreeMap<String, String> = BTreeMap::from([
        ("entry".to_owned(), "built-in module `entry`".to_owned()),
        (
            "nsh_harmonyos".to_owned(),
            "built-in module `nsh_harmonyos`".to_owned(),
        ),
    ]);
    for (pkg, dep) in &harmonyos.dependencies {
        let OhpmDep::LocalPath(src) = dep else {
            continue;
        };
        if !src.exists() {
            bail!(
                "harmonyos.dependencies.{pkg}: local package not found at {}",
                src.display()
            );
        }
        if src.is_file() {
            continue;
        }
        if !src.is_dir() {
            bail!(
                "harmonyos.dependencies.{pkg}: {} is neither a file nor a directory",
                src.display()
            );
        }
        let hash = fnv1a_32(pkg);
        let default_mod_name = format!("nshm_{hash:08x}");
        let src_manifest = join_all(src, ["src", "main", "module.json5"]);
        let mod_name = read_existing_har_module_name(&src_manifest, &src_manifest, pkg)?
            .unwrap_or(default_mod_name);
        if let Some(other) = seen_module_names.get(&mod_name) {
            bail!(
                "harmonyos.dependencies.{pkg}: HAR module name `{mod_name}` collides with {other} in build-profile.json5"
            );
        }
        seen_module_names.insert(mod_name, format!("harmonyos.dependencies.{pkg}"));
    }
    Ok(())
}

/// Keeps only custom provider slots whose host capability is active in `host`.
///
/// The unified `provider` (`all`) registration is retained whenever at least
/// one pluggable provider slot (`share`, `trash`, `speech`, `tray`, `push`) is active.
fn effective_platform_providers(
    providers: &PlatformProviders,
    host: HostFeatures,
) -> PlatformProviders {
    let any_slot = host.share || host.trash || host.speech || host.tray || host.push;
    let mut filtered = PlatformProviders {
        all: any_slot.then(|| providers.all.clone()).flatten(),
        share: host.share.then(|| providers.share.clone()).flatten(),
        trash: host.trash.then(|| providers.trash.clone()).flatten(),
        speech: host.speech.then(|| providers.speech.clone()).flatten(),
        tray: host.tray.then(|| providers.tray.clone()).flatten(),
        push: host.push.then(|| providers.push.clone()).flatten(),
        crate_slots: BTreeSet::new(),
    };
    filtered.crate_slots = providers
        .crate_slots
        .iter()
        .filter(|slot| filtered.get(slot).is_some())
        .cloned()
        .collect();
    filtered
}

/// Ensures ohpm packages referenced in `harmonyos.provider` / `harmonyos.providers`
/// are declared in `harmonyos.dependencies` (SDK/ROM kits such as `@ohos.*`,
/// `@kit.*`, `@hms.*`, or `@vendor.*` do not require an `oh-package.json5` entry),
/// and rejects `@hms.*` provider specifiers when targeting OpenHarmony.
fn validate_platform_providers(
    harmonyos: &HarmonyMeta,
    runtime_os: RuntimeOs,
) -> anyhow::Result<()> {
    for slot in ["all", "share", "trash", "speech", "tray", "push"] {
        let Some(spec) = harmonyos.providers.get(slot) else {
            continue;
        };
        let key_path = if slot == "all" {
            "harmonyos.provider".to_owned()
        } else {
            format!("harmonyos.providers.{slot}")
        };
        let (module_path, _) = split_provider_specifier(spec);
        if runtime_os == RuntimeOs::OpenHarmony && module_path.starts_with("@hms.") {
            bail!(
                "{key_path}: HMS kit specifier `{spec}` cannot be used with `--runtime-os openharmony`"
            );
        }
        if let Some(pkg) = provider_ohpm_package(module_path)
            && !harmonyos.dependencies.contains_key(&pkg)
        {
            bail!(
                "{key_path}: package `{pkg}` (from `{spec}`) is not declared in `harmonyos.dependencies`"
            );
        }
    }
    Ok(())
}

fn ensure_har_module_files(
    dest_root: &Path,
    src_root: &Path,
    pkg: &str,
    default_name: &str,
) -> anyhow::Result<String> {
    let build_profile = dest_root.join("build-profile.json5");
    if !build_profile.exists() {
        write_file(
            &build_profile,
            b"{ \"apiType\": \"stageMode\", \"buildOption\": {}, \"targets\": [{ \"name\": \"default\" }] }\n",
        )?;
    }
    let hvigorfile = dest_root.join("hvigorfile.ts");
    if !hvigorfile.exists() {
        write_file(
            &hvigorfile,
            b"import { harTasks } from \"@ohos/hvigor-ohos-plugin\";\nexport default { system: harTasks, plugins: [] };\n",
        )?;
    }
    let module_json = join_all(dest_root, ["src", "main", "module.json5"]);
    let display_manifest = join_all(src_root, ["src", "main", "module.json5"]);
    if let Some(existing) = read_existing_har_module_name(&module_json, &display_manifest, pkg)? {
        return Ok(existing);
    }
    let content = format!(
        "{{ \"module\": {{ \"name\": \"{}\", \"type\": \"har\", \"deviceTypes\": [\"default\", \"tablet\", \"2in1\"] }} }}\n",
        json_text(default_name),
    );
    write_file(&module_json, content.as_bytes())?;
    Ok(default_name.to_owned())
}

fn stage_ohpm_dependencies(
    out: &Path,
    harmonyos: &HarmonyMeta,
) -> anyhow::Result<(String, String)> {
    let mut deps = Map::new();
    deps.insert(
        "libnsh_platform_harmonyos.so".to_owned(),
        Value::String("file:../nsh/src/main/cpp/types/libnsh_platform_harmonyos".to_owned()),
    );
    deps.insert(
        "@nsh/harmonyos".to_owned(),
        Value::String("file:../nsh".to_owned()),
    );
    let mut extra_modules = String::new();
    let mut seen_module_names: BTreeMap<String, String> = BTreeMap::from([
        ("entry".to_owned(), "built-in module `entry`".to_owned()),
        (
            "nsh_harmonyos".to_owned(),
            "built-in module `nsh_harmonyos`".to_owned(),
        ),
    ]);
    for (pkg, dep) in &harmonyos.dependencies {
        let spec = match dep {
            OhpmDep::Version(version) => version.clone(),
            OhpmDep::LocalPath(src) => {
                if !src.exists() {
                    bail!(
                        "harmonyos.dependencies.{pkg}: local package not found at {}",
                        src.display()
                    );
                }
                // Stage outside `entry/` (at project root `nshm-deps/`, parallel to `nsh/`)
                // and register directory HARs as project modules in root `build-profile.json5`
                // so Hvigor compiles them under their declared package name with
                // `useNormalizedOHMUrl: true`.
                let hash = fnv1a_32(pkg);
                let folder = format!("{}-{hash:08x}", sanitize_dep_dir(pkg));
                let dest_root = join_all(out, ["nshm-deps", &folder]);
                if src.is_file() {
                    let file_name = src
                        .file_name()
                        .context("local ohpm package has no file name")?
                        .to_string_lossy()
                        .into_owned();
                    fs::create_dir_all(&dest_root)?;
                    fs::copy(src, dest_root.join(&file_name)).with_context(|| {
                        format!(
                            "copying harmonyos.dependencies.{pkg} from {}",
                            src.display()
                        )
                    })?;
                    format!("file:../nshm-deps/{folder}/{file_name}")
                } else if src.is_dir() {
                    copy_ohpm_dir(src, &dest_root).with_context(|| {
                        format!(
                            "copying harmonyos.dependencies.{pkg} from {}",
                            src.display()
                        )
                    })?;
                    let default_mod_name = format!("nshm_{hash:08x}");
                    let mod_name =
                        ensure_har_module_files(&dest_root, src, pkg, &default_mod_name)?;
                    if let Some(other) = seen_module_names.get(&mod_name) {
                        bail!(
                            "harmonyos.dependencies.{pkg}: HAR module name `{mod_name}` collides with {other} in build-profile.json5"
                        );
                    }
                    seen_module_names
                        .insert(mod_name.clone(), format!("harmonyos.dependencies.{pkg}"));
                    extra_modules.push_str(&format!(
                        "\n    {{\n      \"name\": \"{}\",\n      \"srcPath\": \"./nshm-deps/{}\"\n    }},",
                        json_text(&mod_name),
                        json_text(&folder),
                    ));
                    format!("file:../nshm-deps/{folder}")
                } else {
                    bail!(
                        "harmonyos.dependencies.{pkg}: {} is neither a file nor a directory",
                        src.display()
                    );
                }
            }
        };
        deps.insert(pkg.clone(), Value::String(spec));
    }
    Ok((indent_json(&Value::Object(deps), 2), extra_modules))
}

fn build_entry_build_option(harmonyos: &HarmonyMeta) -> String {
    if harmonyos.dependencies.is_empty() {
        return "{}".to_owned();
    }
    let packages: Vec<Value> = harmonyos
        .dependencies
        .keys()
        .cloned()
        .map(Value::String)
        .collect();
    indent_json(
        &json!({
            "arkOptions": {
                "runtimeOnly": {
                    "packages": packages,
                }
            }
        }),
        2,
    )
}

/// Writes the project to `out`.
pub(crate) fn write(
    out: &Path,
    config: &AppConfig,
    contents: &Contents<'_>,
) -> anyhow::Result<ProjectOutput> {
    if config.id.split('.').count() < 3 {
        println!(
            "! nsh.json \"id\" {:?} is the bundle name: HarmonyOS asks for a reverse domain of at \
             least three parts (com.example.app)",
            config.id
        );
    }
    // Validate existing signing config, links/fileTypes, ability sources, and local
    // HAR manifests BEFORE removing any previously generated directories or files.
    let preserved_signing =
        read_preserved_signing(out, "default")?.for_runtime(contents.runtime_os);
    let staged_icon = stage_app_icon(config.icon.as_ref())?;
    let staged_launch =
        stage_launch_screen(config.launch_screen.as_ref(), config.appearance.as_deref())?;
    let (abilities, file_artifacts, custom_push_listener) = build_abilities(
        &config.id,
        &config.schemes,
        &config.links,
        &config.file_types,
        &config.harmonyos,
        staged_icon.app_icon_ref,
        staged_launch.start_window_icon_ref,
        contents.host_features.push,
    )?;
    validate_ohpm_dependencies(&config.harmonyos)?;
    validate_platform_providers(&config.harmonyos, contents.runtime_os)?;
    let staged_ability_sources: Vec<(&str, Vec<u8>)> = config
        .harmonyos
        .ability_sources
        .iter()
        .map(|(dest_rel, src_file)| {
            let bytes = fs::read(src_file)
                .with_context(|| format!("reading ability source {}", src_file.display()))?;
            Ok((dest_rel.as_str(), bytes))
        })
        .collect::<anyhow::Result<_>>()?;
    let uses_webview = config.webview && contents.host_features.webview;
    let system_quit = contents.host_features.system_quit;
    let (request_permissions, entry_strings, localized_entry_strings) =
        build_permissions_and_strings(
            &config.harmonyos,
            config.web_microphone && contents.host_features.webview,
            config.web_camera && contents.host_features.webview,
            system_quit,
        );
    let prev_managed = read_managed_manifest(out);
    let current_managed = ManagedManifest {
        version: MANAGED_MANIFEST_VERSION,
        ability_sources: config.harmonyos.ability_sources.keys().cloned().collect(),
        ohpm_dependencies: config.harmonyos.dependencies.keys().cloned().collect(),
        localized_strings: localized_entry_strings.keys().cloned().collect(),
        skipped_signing_config: preserved_signing.skipped_signing_config.clone(),
    };

    let signing = indent_json(&Value::Array(preserved_signing.signing_configs.clone()), 4);
    let product_signing = match &preserved_signing.product_signing_config {
        Some(name) => format!("\n        \"signingConfig\": \"{}\",", json_text(name)),
        None => String::new(),
    };
    let (runtime_os, sdk_versions) = contents
        .runtime_os
        .profile(contents.compile_api, contents.min_api);

    // What a previous package wrote and this one replaces as a whole.
    for stale in [
        &["nsh"][..],
        &["nshm-deps"],
        &["entry", "libs"],
        &["entry", "nshm-deps"],
        &["entry", "src", "main", "ets", "entryabilitystage"],
        &["entry", "src", "main", "resources", "dark"],
        &["entry", "src", "main", "resources", "rawfile"],
        &["AppScope", "resources", "base", "media"],
    ] {
        let path = join_all(out, stale.iter().copied());
        if path.exists() {
            fs::remove_dir_all(&path).with_context(|| format!("removing {}", path.display()))?;
        }
    }

    let stale_entry_strings = join_all(
        out,
        [
            "entry",
            "src",
            "main",
            "resources",
            "base",
            "element",
            "string.json",
        ],
    );
    if stale_entry_strings.exists() {
        fs::remove_file(&stale_entry_strings)
            .with_context(|| format!("removing {}", stale_entry_strings.display()))?;
    }
    let stale_launch_icon = join_all(
        out,
        [
            "entry",
            "src",
            "main",
            "resources",
            "base",
            "media",
            "start_window_icon.png",
        ],
    );
    if stale_launch_icon.exists() {
        fs::remove_file(&stale_launch_icon)
            .with_context(|| format!("removing {}", stale_launch_icon.display()))?;
    }
    cleanup_stale_ability_sources(
        out,
        &prev_managed.ability_sources,
        &current_managed.ability_sources,
    )?;
    cleanup_stale_localized_strings(
        out,
        &prev_managed.localized_strings,
        &current_managed.localized_strings,
    )?;

    let effective_providers =
        effective_platform_providers(&config.harmonyos.providers, contents.host_features);
    let module_extras = build_module_extras(&config.harmonyos, &effective_providers, system_quit);
    let (entry_dependencies, extra_modules) = stage_ohpm_dependencies(out, &config.harmonyos)?;
    reconcile_ohpm_state(
        out,
        &prev_managed.ohpm_dependencies,
        &current_managed.ohpm_dependencies,
    )?;
    let entry_build_option = build_entry_build_option(&config.harmonyos);
    let ability_stage_source = render_entry_ability_stage(&effective_providers, system_quit);
    let has_bytecode = contents.build.join("bundle.nshc").is_file();
    let bundle_resource = if has_bytecode {
        "bundle.nshc"
    } else {
        "bundle.js"
    };

    let start_window_background = &staged_launch.base_background;
    let web_view_import = if uses_webview {
        ", prepareWebEngine"
    } else {
        ""
    };
    let prepare_web_engine = if uses_webview {
        "\n    prepareWebEngine();"
    } else {
        ""
    };
    let entry_handles_push = contents.host_features.push && !custom_push_listener;
    let push_ability_import = if entry_handles_push {
        "\n  onPushAbilityCreate,"
    } else {
        ""
    };
    let on_push_ability_create = if entry_handles_push {
        "\n    onPushAbilityCreate(this);"
    } else {
        ""
    };

    let substitutions = [
        ("{{bundleName}}", json_text(&config.id)),
        ("{{vendor}}", json_text(&config.name)),
        ("{{appName}}", json_text(&config.name)),
        ("{{appIcon}}", staged_icon.app_icon_ref.to_owned()),
        ("{{versionName}}", json_text(&config.version)),
        ("{{versionCode}}", config.build.to_string()),
        ("{{sdkVersions}}", sdk_versions),
        ("{{runtimeOS}}", runtime_os.to_owned()),
        ("{{signingConfigs}}", signing),
        ("{{productSigning}}", product_signing),
        ("{{extraModules}}", extra_modules),
        ("{{requestPermissions}}", request_permissions),
        ("{{webViewImport}}", web_view_import.to_owned()),
        ("{{prepareWebEngine}}", prepare_web_engine.to_owned()),
        ("{{pushAbilityImport}}", push_ability_import.to_owned()),
        ("{{onPushAbilityCreate}}", on_push_ability_create.to_owned()),
        ("{{bundleResource}}", bundle_resource.to_owned()),
        ("{{abilities}}", abilities),
        ("{{moduleExtras}}", module_extras),
        (
            "{{entryStrings}}",
            entry_strings.clone().unwrap_or_default(),
        ),
        ("{{entryDependencies}}", entry_dependencies),
        ("{{entryBuildOption}}", entry_build_option),
        (
            "{{startWindowBackground}}",
            start_window_background.to_owned(),
        ),
    ];

    for (path, bytes) in crate::embedded::TEMPLATE {
        if *path == "AppScope/resources/base/media/app_icon.svg" && config.icon.is_some() {
            continue;
        }
        if *path == "entry/src/main/resources/base/element/string.json" && entry_strings.is_none() {
            continue;
        }
        let target = join_relative(out, path);
        let rendered = match std::str::from_utf8(bytes) {
            Ok(text) if text.contains("{{") => Some(render_template(text, &substitutions)),
            _ => None,
        };
        if *path == "build-profile.json5" {
            let text = rendered
                .as_deref()
                .context("build-profile.json5 template was not rendered")?;
            validate_build_profile(text, &preserved_signing, "default")?;
            write_file_atomic(&target, text.as_bytes())?;
            continue;
        }
        let out_bytes = match rendered {
            Some(text) => text.into_bytes(),
            None => bytes.to_vec(),
        };
        write_file(&target, &out_bytes)?;
    }
    for (locale, content) in &localized_entry_strings {
        let target = join_all(
            out,
            [
                "entry",
                "src",
                "main",
                "resources",
                locale.as_str(),
                "element",
                "string.json",
            ],
        );
        write_file(&target, content.as_bytes())?;
    }
    if let Some(dark_bg) = &staged_launch.dark_background {
        let dark_color = join_all(
            out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "dark",
                "element",
                "color.json",
            ],
        );
        let dark_json = format!(
            "{{\n  \"color\": [\n    {{\n      \"name\": \"start_window_background\",\n      \"value\": \"{}\"\n    }}\n  ]\n}}\n",
            json_text(dark_bg)
        );
        write_file(&dark_color, dark_json.as_bytes())?;
    }
    if let Some(base_icon) = &staged_launch.base_icon {
        let target = join_all(
            out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "base",
                "media",
                "start_window_icon.png",
            ],
        );
        write_file(&target, base_icon)?;
    }
    if let Some(dark_icon) = &staged_launch.dark_icon {
        let target = join_all(
            out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "dark",
                "media",
                "start_window_icon.png",
            ],
        );
        write_file(&target, dark_icon)?;
    }
    if let Some(stage_ets) = ability_stage_source {
        let stage_path = join_all(
            out,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryabilitystage",
                "EntryAbilityStage.ets",
            ],
        );
        write_file(&stage_path, stage_ets.as_bytes())?;
    }
    for (dest_rel, bytes) in &staged_ability_sources {
        let dest = join_relative(join_all(out, ["entry", "src", "main"]), dest_rel);
        write_file(&dest, bytes)?;
    }
    for (name, bytes) in &staged_icon.files {
        let target = join_all(out, ["AppScope", "resources", "base", "media", name]);
        write_file(&target, bytes)?;
    }
    let nsh_dir = out.join("nsh");
    write_arkts_package(&nsh_dir, contents.runtime_os, contents.host_features)?;

    let libs = join_all(out, ["entry", "libs", contents.arch.abi()]);
    fs::create_dir_all(&libs)?;
    fs::copy(contents.library, libs.join(crate::runner::LIBRARY))
        .with_context(|| format!("copying {}", contents.library.display()))?;

    let rawfile = join_all(out, ["entry", "src", "main", "resources", "rawfile"]);
    fs::create_dir_all(&rawfile)?;
    if let Some(utd_json) = file_artifacts.custom_utd_json {
        let utd_path = join_all(&rawfile, ["arkdata", "utd", "utd.json5"]);
        write_file(&utd_path, utd_json.as_bytes())?;
    }
    if let Some(runtime_file_types_json) = file_artifacts.runtime_file_types_json {
        write_file(
            &rawfile.join("nsh-file-types.json"),
            runtime_file_types_json.as_bytes(),
        )?;
    }
    for name in ["app.json", "capabilities.json"] {
        let source = contents.build.join(name);
        if source.is_file() {
            fs::copy(&source, rawfile.join(name))?;
        }
    }
    if contents.build.is_dir() {
        for entry in fs::read_dir(contents.build)? {
            let entry = entry?;
            if entry.file_type()?.is_file() {
                let path = entry.path();
                let file_name = entry.file_name();
                let name_str = file_name.to_str().unwrap_or_default();
                let keep = match path.extension().and_then(|e| e.to_str()) {
                    Some("nshc") => true,
                    Some("js") => !(has_bytecode && name_str == "bundle.js"),
                    Some("map") => !contents.release,
                    _ => false,
                };
                if keep {
                    fs::copy(&path, rawfile.join(file_name))?;
                }
            }
        }
    }
    let assets = contents.build.join("assets");
    if assets.is_dir() {
        copy_dir(&assets, &rawfile.join("assets"))?;
    }
    if let Some(updater_bytes) = &config.updater_json {
        write_file(
            &join_all(&rawfile, ["assets", nsh_updater::CONFIG_ASSET]),
            updater_bytes,
        )?;
    }
    write_managed_manifest(out, &current_managed)?;
    Ok(ProjectOutput {
        signed: preserved_signing.signed,
        uses_sign_config_file: preserved_signing.uses_sign_config_file,
    })
}

const MANAGED_MANIFEST: &str = ".nsh-managed.json";
const MANAGED_MANIFEST_VERSION: u32 = 1;

#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(default)]
struct ManagedManifest {
    version: u32,
    ability_sources: BTreeSet<String>,
    ohpm_dependencies: BTreeSet<String>,
    localized_strings: BTreeSet<String>,
    /// [`PreservedSigning::skipped_signing_config`].
    #[serde(skip_serializing_if = "Option::is_none")]
    skipped_signing_config: Option<String>,
}

fn read_managed_manifest(out: &Path) -> ManagedManifest {
    let path = out.join(MANAGED_MANIFEST);
    fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<ManagedManifest>(&text).ok())
        .unwrap_or_default()
}

fn write_managed_manifest(out: &Path, manifest: &ManagedManifest) -> anyhow::Result<()> {
    let path = out.join(MANAGED_MANIFEST);
    if manifest.ability_sources.is_empty()
        && manifest.ohpm_dependencies.is_empty()
        && manifest.localized_strings.is_empty()
        && manifest.skipped_signing_config.is_none()
    {
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err).with_context(|| format!("removing {}", path.display())),
        }
        return Ok(());
    }
    let mut json =
        serde_json::to_string_pretty(manifest).context("serializing .nsh-managed.json")?;
    json.push('\n');
    write_file_atomic(&path, json.as_bytes())
}

fn is_safe_managed_ability_path(rel: &str) -> bool {
    if rel.is_empty() || rel.contains('\0') || rel.contains('\\') {
        return false;
    }
    if !rel.starts_with("ets/") || !rel.ends_with(".ets") {
        return false;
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
        return false;
    }
    !matches!(
        rel,
        "ets/entryability/EntryAbility.ets"
            | "ets/entryabilitystage/EntryAbilityStage.ets"
            | "ets/pages/Index.ets"
    )
}

fn cleanup_stale_ability_sources(
    out: &Path,
    previous: &BTreeSet<String>,
    current: &BTreeSet<String>,
) -> anyhow::Result<()> {
    let entry_main = join_all(out, ["entry", "src", "main"]);
    let ets_root = entry_main.join("ets");
    for stale_rel in previous.difference(current) {
        if !is_safe_managed_ability_path(stale_rel) {
            continue;
        }
        let path = join_relative(&entry_main, stale_rel);
        match fs::symlink_metadata(&path) {
            Ok(meta) if !meta.is_dir() => {
                fs::remove_file(&path).with_context(|| format!("removing {}", path.display()))?;
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err).with_context(|| format!("inspecting {}", path.display()));
            }
        }
        let mut dir = path.parent();
        while let Some(parent) = dir {
            if parent == ets_root || !parent.starts_with(&ets_root) {
                break;
            }
            if fs::remove_dir(parent).is_err() {
                break;
            }
            dir = parent.parent();
        }
    }
    Ok(())
}

fn cleanup_stale_localized_strings(
    out: &Path,
    previous: &BTreeSet<String>,
    current: &BTreeSet<String>,
) -> anyhow::Result<()> {
    let resources_root = join_all(out, ["entry", "src", "main", "resources"]);
    for stale_locale in previous.difference(current) {
        if !is_safe_locale_qualifier(stale_locale) {
            continue;
        }
        let path = join_all(
            &resources_root,
            [stale_locale.as_str(), "element", "string.json"],
        );
        match fs::symlink_metadata(&path) {
            Ok(meta) if !meta.is_dir() => {
                fs::remove_file(&path).with_context(|| format!("removing {}", path.display()))?;
            }
            Ok(_) => {}
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err).with_context(|| format!("inspecting {}", path.display()));
            }
        }
        let mut dir = path.parent();
        while let Some(parent) = dir {
            if parent == resources_root || !parent.starts_with(&resources_root) {
                break;
            }
            if fs::remove_dir(parent).is_err() {
                break;
            }
            dir = parent.parent();
        }
    }
    Ok(())
}

fn is_safe_managed_ohpm_package(name: &str) -> bool {
    if name.is_empty()
        || matches!(name, "@nsh/harmonyos" | "libnsh_platform_harmonyos.so")
        || name.contains('\0')
        || name.contains('\\')
    {
        return false;
    }
    let valid_seg = |seg: &str| {
        !seg.is_empty()
            && seg != "."
            && seg != ".."
            && !seg.starts_with('.')
            && seg
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    if let Some(rest) = name.strip_prefix('@') {
        let Some((scope, pkg)) = rest.split_once('/') else {
            return false;
        };
        !pkg.contains('/') && valid_seg(scope) && valid_seg(pkg)
    } else {
        !name.contains('/') && valid_seg(name)
    }
}

fn remove_path_entry(path: &Path) -> anyhow::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            fs::remove_file(path).with_context(|| format!("removing {}", path.display()))?;
        }
        Ok(_) => {
            fs::remove_dir_all(path).with_context(|| format!("removing {}", path.display()))?;
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(err).with_context(|| format!("inspecting {}", path.display()));
        }
    }
    Ok(())
}

fn target_points_to_nshm_deps(target: &Path) -> bool {
    target
        .components()
        .any(|c| matches!(c, std::path::Component::Normal(seg) if seg == "nshm-deps"))
}

fn cleanup_stale_entry_oh_modules(out: &Path, removed_deps: &BTreeSet<&str>) -> anyhow::Result<()> {
    let oh_modules = join_all(out, ["entry", "oh_modules"]);
    if !oh_modules.is_dir() {
        return Ok(());
    }
    for pkg in removed_deps {
        let mut path = oh_modules.clone();
        for seg in pkg.split('/') {
            path.push(seg);
        }
        remove_path_entry(&path)?;
        if pkg.starts_with('@')
            && let Some(scope_dir) = path.parent()
            && scope_dir != oh_modules
        {
            let _ = fs::remove_dir(scope_dir);
        }
    }
    // Also prune any dangling symlink in `entry/oh_modules` pointing into a
    // removed `nshm-deps/` directory (e.g. when upgrading from an older CLI
    // before `.nsh-managed.json` existed).
    let prune_if_dangling_nshm = |entry_path: &Path| -> anyhow::Result<bool> {
        let Ok(meta) = fs::symlink_metadata(entry_path) else {
            return Ok(false);
        };
        if !meta.file_type().is_symlink() || entry_path.exists() {
            return Ok(false);
        }
        let Ok(target) = fs::read_link(entry_path) else {
            return Ok(false);
        };
        if target_points_to_nshm_deps(&target) {
            fs::remove_file(entry_path)
                .with_context(|| format!("removing dangling link {}", entry_path.display()))?;
            return Ok(true);
        }
        Ok(false)
    };
    for entry in fs::read_dir(&oh_modules)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if name_str.starts_with('@') && !entry.file_type()?.is_symlink() && path.is_dir() {
            let mut pruned_any = false;
            for child in fs::read_dir(&path)? {
                let child = child?;
                if prune_if_dangling_nshm(&child.path())? {
                    pruned_any = true;
                }
            }
            if pruned_any {
                let _ = fs::remove_dir(&path);
            }
        } else {
            prune_if_dangling_nshm(&path)?;
        }
    }
    Ok(())
}

fn split_ohpm_lock_key(key: &str) -> Option<(&str, &str)> {
    let sep = if key.starts_with('@') {
        let slash = key.find('/')?;
        slash + 1 + key[slash + 1..].find('@')?
    } else {
        key.find('@')?
    };
    let name = &key[..sep];
    let spec = &key[sep + 1..];
    (!name.is_empty() && !spec.is_empty()).then_some((name, spec))
}

fn is_missing_nshm_deps_path(lock_dir: &Path, raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains("://") {
        return false;
    }
    let rel = trimmed.strip_prefix("file:").unwrap_or(trimmed);
    let normalized = rel.replace('\\', "/");
    let without_dot = normalized.strip_prefix("./").unwrap_or(&normalized);
    let is_nshm_dep = without_dot.starts_with("../nshm-deps/")
        || without_dot.starts_with("nshm-deps/")
        || without_dot.starts_with("entry/nshm-deps/");
    is_nshm_dep && !join_relative(lock_dir, rel).exists()
}

fn reconcile_ohpm_lockfile(lock_path: &Path, removed_deps: &BTreeSet<&str>) -> anyhow::Result<()> {
    if !lock_path.is_file() {
        return Ok(());
    }
    let text = match fs::read_to_string(lock_path) {
        Ok(text) => text,
        Err(_) => return Ok(()),
    };
    let Ok(mut root) = json5::from_str::<Value>(&text) else {
        return Ok(());
    };
    let Some(obj) = root.as_object_mut() else {
        return Ok(());
    };
    let lock_dir = lock_path.parent().unwrap_or_else(|| Path::new("."));
    let mut stale_packages = BTreeSet::new();
    if let Some(packages) = obj.get("packages").and_then(Value::as_object) {
        for (key, entry) in packages {
            let by_name = entry
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| removed_deps.contains(name));
            let by_key = split_ohpm_lock_key(key).is_some_and(|(name, spec)| {
                removed_deps.contains(name) || is_missing_nshm_deps_path(lock_dir, spec)
            });
            let by_resolved = entry
                .get("resolved")
                .and_then(Value::as_str)
                .is_some_and(|resolved| is_missing_nshm_deps_path(lock_dir, resolved));
            if by_name || by_key || by_resolved {
                stale_packages.insert(key.clone());
            }
        }
    }
    let mut stale_specifiers = BTreeSet::new();
    if let Some(specifiers) = obj.get("specifiers").and_then(Value::as_object) {
        for (key, value) in specifiers {
            let points_to_stale = value
                .as_str()
                .is_some_and(|target| stale_packages.contains(target));
            let by_key = split_ohpm_lock_key(key).is_some_and(|(name, spec)| {
                removed_deps.contains(name) || is_missing_nshm_deps_path(lock_dir, spec)
            });
            if points_to_stale || by_key {
                stale_specifiers.insert(key.clone());
            }
        }
    }
    if stale_packages.is_empty() && stale_specifiers.is_empty() {
        return Ok(());
    }
    if let Some(packages) = obj.get_mut("packages").and_then(Value::as_object_mut) {
        for key in &stale_packages {
            packages.remove(key);
        }
    }
    if let Some(specifiers) = obj.get_mut("specifiers").and_then(Value::as_object_mut) {
        for key in &stale_specifiers {
            specifiers.remove(key);
        }
    }
    let mut updated = serde_json::to_string_pretty(&root)
        .with_context(|| format!("serializing {}", lock_path.display()))?;
    updated.push('\n');
    write_file_atomic(lock_path, updated.as_bytes())
}

fn reconcile_ohpm_state(
    out: &Path,
    previous: &BTreeSet<String>,
    current: &BTreeSet<String>,
) -> anyhow::Result<()> {
    let removed_deps: BTreeSet<&str> = previous
        .difference(current)
        .map(String::as_str)
        .filter(|pkg| is_safe_managed_ohpm_package(pkg))
        .collect();
    cleanup_stale_entry_oh_modules(out, &removed_deps)?;
    reconcile_ohpm_lockfile(
        &join_all(out, ["entry", "oh-package-lock.json5"]),
        &removed_deps,
    )?;
    reconcile_ohpm_lockfile(&out.join("oh-package-lock.json5"), &removed_deps)?;
    Ok(())
}

fn write_arkts_package(
    nsh_dir: &Path,
    runtime_os: RuntimeOs,
    host: HostFeatures,
) -> anyhow::Result<()> {
    let is_harmonyos = runtime_os == RuntimeOs::HarmonyOs;
    let clipboard = host.clipboard || host.editors;
    for (path, bytes) in crate::embedded::ARKTS {
        let skip = match *path {
            "src/main/ets/features/NativeClipboard.ets" => !clipboard,
            "src/main/ets/features/NativeEditors.ets" => !host.editors,
            "src/main/ets/features/NativeWebViews.ets" => !host.webview,
            "src/main/ets/features/NativeSpeech.ets" => !host.speech,
            "src/main/ets/features/NativeLocation.ets" => !host.location,
            "src/main/ets/features/NativeCamera.ets" => !host.camera,
            "src/main/ets/features/NativePhotos.ets" => !host.photos,
            "src/main/ets/features/NativePush.ets" => !host.push,
            "src/main/ets/features/NativeNotifications.ets" => !host.notifications,
            "src/main/ets/features/NativePicker.ets" => !host.picker,
            "src/main/ets/features/NativeShare.ets" => !host.share,
            "src/main/ets/features/NativeTray.ets" => !host.tray,
            "src/main/ets/providers/HmsPushProvider.ets" => !is_harmonyos || !host.push,
            "src/main/ets/providers/HmsShareProvider.ets" => !is_harmonyos || !host.share,
            "src/main/ets/providers/HmsTrashProvider.ets" => !is_harmonyos || !host.trash,
            "src/main/ets/providers/HmsSpeechProvider.ets" => !is_harmonyos || !host.speech,
            "src/main/ets/providers/HmsTrayProvider.ets" => !is_harmonyos || !host.tray,
            "src/main/ets/providers/PlatformProviders.ets"
            | "src/main/ets/core/NshFeatures.ets" => true,
            _ => false,
        };
        if skip {
            continue;
        }
        write_file(&join_relative(nsh_dir, path), bytes)?;
    }
    let providers_source = render_platform_providers(runtime_os, host);
    write_file(
        &join_relative(nsh_dir, "src/main/ets/providers/PlatformProviders.ets"),
        providers_source.as_bytes(),
    )?;
    let features_source = render_nsh_features(host);
    write_file(
        &join_relative(nsh_dir, "src/main/ets/core/NshFeatures.ets"),
        features_source.as_bytes(),
    )?;
    Ok(())
}

fn render_platform_providers(runtime_os: RuntimeOs, host: HostFeatures) -> String {
    let is_harmonyos = runtime_os == RuntimeOs::HarmonyOs;
    let use_share = is_harmonyos && host.share;
    let use_trash = is_harmonyos && host.trash;
    let use_speech = is_harmonyos && host.speech;
    let use_tray = is_harmonyos && host.tray;
    let use_push = is_harmonyos && host.push;

    let mut hms_imports = String::new();
    if use_push {
        hms_imports.push_str("import { HmsPushProvider } from \"./HmsPushProvider\";\n");
    }
    if use_share {
        hms_imports.push_str("import { HmsShareProvider } from \"./HmsShareProvider\";\n");
    }
    if use_speech {
        hms_imports.push_str("import { HmsSpeechProvider } from \"./HmsSpeechProvider\";\n");
    }
    if use_trash {
        hms_imports.push_str("import { HmsTrashProvider } from \"./HmsTrashProvider\";\n");
    }
    if use_tray {
        hms_imports.push_str("import { HmsTrayProvider } from \"./HmsTrayProvider\";\n");
    }

    let share_ctor = if use_share {
        "new HmsShareProvider()"
    } else {
        "new UnsupportedShareProvider()"
    };
    let trash_ctor = if use_trash {
        "new HmsTrashProvider()"
    } else {
        "new UnsupportedTrashProvider()"
    };
    let speech_ctor = if use_speech {
        "new HmsSpeechProvider()"
    } else {
        "new UnsupportedSpeechProvider()"
    };
    let tray_ctor = if use_tray {
        "new HmsTrayProvider()"
    } else {
        "new UnsupportedTrayProvider()"
    };
    let push_ctor = if use_push {
        "new HmsPushProvider()"
    } else {
        "new UnsupportedPushProvider()"
    };

    format!(
        "{hms_imports}{}",
        concat!(
            "import {\n",
            "  NshPlatformProviders,\n",
            "  NshPushForegroundPresentation,\n",
            "  NshPushListener,\n",
            "  NshPushMessage,\n",
            "  NshPushProvider,\n",
            "  NshShareAnchor,\n",
            "  NshShareProvider,\n",
            "  NshShareRequest,\n",
            "  NshShareResult,\n",
            "  NshSpeechAudioInfo,\n",
            "  NshSpeechCreateParams,\n",
            "  NshSpeechEngine,\n",
            "  NshSpeechLanguageQuery,\n",
            "  NshSpeechListener,\n",
            "  NshSpeechProvider,\n",
            "  NshSpeechProviderError,\n",
            "  NshSpeechRecognitionResult,\n",
            "  NshSpeechStartParams,\n",
            "  NshTrashProvider,\n",
            "  NshTrayGroupMenu,\n",
            "  NshTrayIcon,\n",
            "  NshTrayItem,\n",
            "  NshTrayMenuAction,\n",
            "  NshTrayMenuItem,\n",
            "  NshTrayMenuItemOptions,\n",
            "  NshTrayProvider,\n",
            "  NshTrayQuickOperation,\n",
            "  NshTraySubMenuItem,\n",
            "  ResolvedPlatformProviders,\n",
            "  UnsupportedPushProvider,\n",
            "  UnsupportedShareProvider,\n",
            "  UnsupportedSpeechProvider,\n",
            "  UnsupportedTrashProvider,\n",
            "  UnsupportedTrayProvider,\n",
            "  defaultMapSpeechError,\n",
            "} from \"./PlatformProviderTypes\";\n",
            "\n",
            "export {\n",
            "  NshPlatformProviders,\n",
            "  NshPushForegroundPresentation,\n",
            "  NshPushListener,\n",
            "  NshPushMessage,\n",
            "  NshPushProvider,\n",
            "  NshShareAnchor,\n",
            "  NshShareProvider,\n",
            "  NshShareRequest,\n",
            "  NshShareResult,\n",
            "  NshSpeechAudioInfo,\n",
            "  NshSpeechCreateParams,\n",
            "  NshSpeechEngine,\n",
            "  NshSpeechLanguageQuery,\n",
            "  NshSpeechListener,\n",
            "  NshSpeechProvider,\n",
            "  NshSpeechProviderError,\n",
            "  NshSpeechRecognitionResult,\n",
            "  NshSpeechStartParams,\n",
            "  NshTrashProvider,\n",
            "  NshTrayGroupMenu,\n",
            "  NshTrayIcon,\n",
            "  NshTrayItem,\n",
            "  NshTrayMenuAction,\n",
            "  NshTrayMenuItem,\n",
            "  NshTrayMenuItemOptions,\n",
            "  NshTrayProvider,\n",
            "  NshTrayQuickOperation,\n",
            "  NshTraySubMenuItem,\n",
            "  ResolvedPlatformProviders,\n",
            "  UnsupportedPushProvider,\n",
            "  UnsupportedShareProvider,\n",
            "  UnsupportedSpeechProvider,\n",
            "  UnsupportedTrashProvider,\n",
            "  UnsupportedTrayProvider,\n",
            "  defaultMapSpeechError,\n",
            "};\n",
            "\n",
        ),
    ) + &format!(
        "const defaultProviders: ResolvedPlatformProviders = {{\n  share: {share_ctor},\n  trash: {trash_ctor},\n  speech: {speech_ctor},\n  tray: {tray_ctor},\n  push: {push_ctor},\n}};\n\n",
    ) + concat!(
        "const customProviders: NshPlatformProviders = {};\n",
        "\n",
        "export function registerPlatformProviders(providers: NshPlatformProviders): void {\n",
        "  if (providers.share !== undefined) {\n",
        "    customProviders.share = providers.share;\n",
        "  }\n",
        "  if (providers.trash !== undefined) {\n",
        "    customProviders.trash = providers.trash;\n",
        "  }\n",
        "  if (providers.speech !== undefined) {\n",
        "    customProviders.speech = providers.speech;\n",
        "  }\n",
        "  if (providers.tray !== undefined) {\n",
        "    customProviders.tray = providers.tray;\n",
        "  }\n",
        "  if (providers.push !== undefined) {\n",
        "    customProviders.push = providers.push;\n",
        "  }\n",
        "}\n",
        "\n",
        "export function getPlatformProviders(): ResolvedPlatformProviders {\n",
        "  return {\n",
        "    share: customProviders.share ?? defaultProviders.share,\n",
        "    trash: customProviders.trash ?? defaultProviders.trash,\n",
        "    speech: customProviders.speech ?? defaultProviders.speech,\n",
        "    tray: customProviders.tray ?? defaultProviders.tray,\n",
        "    push: customProviders.push ?? defaultProviders.push,\n",
        "  };\n",
        "}\n",
    )
}

fn render_nsh_features(host: HostFeatures) -> String {
    let clipboard = host.clipboard || host.editors;
    let mut imports = String::from(concat!(
        "import { common, UIAbility, Want } from \"@kit.AbilityKit\";\n",
        "import { UIContext } from \"@ohos.arkui.UIContext\";\n",
    ));
    if clipboard {
        imports.push_str("import { NativeClipboard } from \"../features/NativeClipboard\";\n");
    }
    if host.editors {
        imports.push_str(
            "import { NativeEditors, syncActiveEditorImeCursor } from \"../features/NativeEditors\";\n",
        );
    }
    if host.location {
        imports.push_str("import { NativeLocation } from \"../features/NativeLocation\";\n");
    }
    if host.notifications {
        imports.push_str(concat!(
            "import {\n",
            "  NativeNotifications,\n",
            "  onNotificationWant as handleNotificationWant,\n",
            "} from \"../features/NativeNotifications\";\n",
        ));
    }
    if host.picker {
        imports.push_str("import { NativePicker } from \"../features/NativePicker\";\n");
    }
    if host.push {
        imports.push_str(concat!(
            "import {\n",
            "  NativePush,\n",
            "  onPushAbilityCreate as handlePushAbilityCreate,\n",
            "} from \"../features/NativePush\";\n",
        ));
    }
    if host.share {
        imports.push_str("import { NativeShare } from \"../features/NativeShare\";\n");
    }
    if host.speech {
        imports.push_str("import { NativeSpeech } from \"../features/NativeSpeech\";\n");
    }
    if host.camera {
        imports.push_str(concat!(
            "import {\n",
            "  NativeCamera,\n",
            "  isCameraPickerAvailable as isNativeCameraPickerAvailable,\n",
            "} from \"../features/NativeCamera\";\n",
        ));
    }
    if host.photos {
        imports.push_str("import { NativePhotos } from \"../features/NativePhotos\";\n");
    }
    if host.tray {
        imports.push_str("import { NativeTray } from \"../features/NativeTray\";\n");
    }
    if host.webview {
        imports.push_str(concat!(
            "import {\n",
            "  NativeWebViews,\n",
            "  prepareWebEngine as prepareWebEngineImpl,\n",
            "} from \"../features/NativeWebViews\";\n",
        ));
    }
    imports.push_str(concat!(
        "import {\n",
        "  CameraDriver,\n",
        "  ClipboardDriver,\n",
        "  EditorsDriver,\n",
        "  LocationDriver,\n",
        "  NativeTrayHost,\n",
        "  NotificationsDriver,\n",
        "  PhotosDriver,\n",
        "  PickerDriver,\n",
        "  PushDriver,\n",
        "  ShareDriver,\n",
        "  SpeechDriver,\n",
        "  TrayDriver,\n",
        "  WebViewsDriver,\n",
        "} from \"./NshRuntimeTypes\";\n\n",
    ));

    let mut body = imports;
    if host.editors {
        body.push_str(concat!(
            "export function createEditors(): EditorsDriver | undefined {\n",
            "  return new NativeEditors();\n",
            "}\n\n",
            "export function syncEditorImeCursor(): void {\n",
            "  syncActiveEditorImeCursor();\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createEditors(): EditorsDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
            "export function syncEditorImeCursor(): void {}\n\n",
        ));
    }
    if host.webview {
        body.push_str(concat!(
            "export function createWebViews(): WebViewsDriver | undefined {\n",
            "  return new NativeWebViews();\n",
            "}\n\n",
            "export function prepareWebEngine(): void {\n",
            "  prepareWebEngineImpl();\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createWebViews(): WebViewsDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
            "export function prepareWebEngine(): void {}\n\n",
        ));
    }
    if clipboard {
        body.push_str(concat!(
            "export function createClipboard(ui: UIContext): ClipboardDriver | undefined {\n",
            "  return new NativeClipboard(ui);\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createClipboard(_ui: UIContext): ClipboardDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
        ));
    }
    if host.notifications {
        body.push_str(concat!(
            "export function createNotifications(\n",
            "  context: common.UIAbilityContext,\n",
            "): NotificationsDriver | undefined {\n",
            "  return new NativeNotifications(context);\n",
            "}\n\n",
            "export function onNotificationWant(want: Want, context?: common.UIAbilityContext): void {\n",
            "  handleNotificationWant(want, context);\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createNotifications(\n",
            "  _context: common.UIAbilityContext,\n",
            "): NotificationsDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
            "export function onNotificationWant(_want: Want, _context?: common.UIAbilityContext): void {}\n\n",
        ));
    }
    if host.push {
        body.push_str(concat!(
            "export function createPush(context: common.UIAbilityContext): PushDriver | undefined {\n",
            "  return new NativePush(context);\n",
            "}\n\n",
            "export function onPushAbilityCreate(ability: UIAbility): void {\n",
            "  handlePushAbilityCreate(ability);\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createPush(_context: common.UIAbilityContext): PushDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
            "export function onPushAbilityCreate(_ability: UIAbility): void {}\n\n",
        ));
    }
    if host.share {
        body.push_str(concat!(
            "export function createShare(): ShareDriver | undefined {\n",
            "  return new NativeShare();\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createShare(): ShareDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
        ));
    }
    if host.speech {
        body.push_str(concat!(
            "export function createSpeech(context: common.UIAbilityContext): SpeechDriver | undefined {\n",
            "  return new NativeSpeech(context);\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createSpeech(_context: common.UIAbilityContext): SpeechDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
        ));
    }
    if host.location {
        body.push_str(concat!(
            "export function createLocation(context: common.UIAbilityContext): LocationDriver | undefined {\n",
            "  return new NativeLocation(context);\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createLocation(_context: common.UIAbilityContext): LocationDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
        ));
    }
    if host.camera {
        body.push_str(concat!(
            "export function createCamera(context: common.UIAbilityContext): CameraDriver | undefined {\n",
            "  return new NativeCamera(context);\n",
            "}\n\n",
            "export function isCameraPickerAvailable(): boolean {\n",
            "  return isNativeCameraPickerAvailable();\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createCamera(_context: common.UIAbilityContext): CameraDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
            "export function isCameraPickerAvailable(): boolean {\n",
            "  return false;\n",
            "}\n\n",
        ));
    }
    if host.photos {
        body.push_str(concat!(
            "export function createPhotos(\n",
            "  context: common.UIAbilityContext,\n",
            "  onChange: () => void,\n",
            "  onStateSync: (asked?: boolean, observing?: boolean) => void,\n",
            "): PhotosDriver | undefined {\n",
            "  return new NativePhotos(context, onChange, onStateSync);\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createPhotos(\n",
            "  _context: common.UIAbilityContext,\n",
            "  _onChange: () => void,\n",
            "  _onStateSync: (asked?: boolean, observing?: boolean) => void,\n",
            "): PhotosDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
        ));
    }
    if host.picker {
        body.push_str(concat!(
            "export function createPicker(): PickerDriver | undefined {\n",
            "  return new NativePicker();\n",
            "}\n\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createPicker(): PickerDriver | undefined {\n",
            "  return undefined;\n",
            "}\n\n",
        ));
    }
    if host.tray {
        body.push_str(concat!(
            "export function createTray(\n",
            "  context: common.UIAbilityContext,\n",
            "  host: NativeTrayHost,\n",
            "): TrayDriver | undefined {\n",
            "  return new NativeTray(context, host);\n",
            "}\n",
        ));
    } else {
        body.push_str(concat!(
            "export function createTray(\n",
            "  _context: common.UIAbilityContext,\n",
            "  _host: NativeTrayHost,\n",
            "): TrayDriver | undefined {\n",
            "  return undefined;\n",
            "}\n",
        ));
    }
    body
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("json5.tmp.{}", std::process::id()));
    fs::write(&tmp, bytes).with_context(|| format!("writing {}", tmp.display()))?;
    fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
    Ok(())
}

fn render_template(template: &str, substitutions: &[(&str, String)]) -> String {
    let mut out = String::with_capacity(template.len() + 256);
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after_open = &rest[open..];
        if let Some(close) = after_open.find("}}") {
            let token = &after_open[..close + 2];
            if let Some((_, value)) = substitutions.iter().find(|(k, _)| *k == token) {
                out.push_str(value);
            } else {
                out.push_str(token);
            }
            rest = &after_open[close + 2..];
        } else {
            out.push_str(after_open);
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn write_file(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, bytes).with_context(|| format!("writing {}", path.display()))
}

fn copy_dir(from: &Path, to: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn format_provider_import(local_ident: &str, spec: &str) -> String {
    let (module_path, export_name) = split_provider_specifier(spec);
    let escaped = json_text(module_path);
    match export_name {
        Some(export) => format!("import {{ {export} as {local_ident} }} from \"{escaped}\";\n"),
        None => format!("import {local_ident} from \"{escaped}\";\n"),
    }
}

/// Renders `entry/src/main/ets/entryabilitystage/EntryAbilityStage.ets` when
/// any active (non-pruned) `harmonyos.provider` / `harmonyos.providers` slot is
/// configured or desktop system quit interception
/// (`AbilityStage.onPrepareTerminationAsync`) is enabled.
///
/// Running registration inside `AbilityStage.onCreate()` guarantees providers
/// are installed once per module load before `EntryAbility` or any custom
/// `harmonyos.abilities` / `extensionAbilities` run, while keeping external HAR
/// imports in `entry` (rather than `nsh`) so provider HARs can depend on
/// `@nsh/harmonyos` without creating an `ohpm` dependency cycle.
fn render_entry_ability_stage(providers: &PlatformProviders, system_quit: bool) -> Option<String> {
    let has_providers = !providers.is_empty();
    if !has_providers && !system_quit {
        return None;
    }
    let ability_kit_imports = if system_quit {
        "AbilityConstant, AbilityStage"
    } else {
        "AbilityStage"
    };
    let mut nsh_imports = Vec::new();
    if system_quit {
        nsh_imports.push("onPrepareTerminationAsync");
    }
    if has_providers {
        nsh_imports.push("registerPlatformProviders");
    }
    let mut imports = format!(
        "import {{ {ability_kit_imports} }} from \"@kit.AbilityKit\";\n\
         import {{ {} }} from \"@nsh/harmonyos\";\n",
        nsh_imports.join(", ")
    );
    let mut methods = Vec::new();
    if has_providers {
        let mut calls = String::new();
        let all_from_crate = providers.crate_slots.contains("all");
        let mut crate_slot_fields = String::new();
        let mut app_slot_fields = String::new();
        for slot in ["share", "trash", "speech", "tray", "push"] {
            if let Some(spec) = providers.get(slot) {
                let local_ident = format!("provider_{slot}");
                imports.push_str(&format_provider_import(&local_ident, spec));
                let line = format!("      {slot}: {local_ident},\n");
                if providers.crate_slots.contains(slot) {
                    crate_slot_fields.push_str(&line);
                } else {
                    app_slot_fields.push_str(&line);
                }
            }
        }
        if let Some(spec) = providers.all.as_deref() {
            imports.push_str(&format_provider_import("provider_all", spec));
            if all_from_crate {
                calls.push_str("    registerPlatformProviders(provider_all);\n");
            }
        }
        if !crate_slot_fields.is_empty() {
            calls.push_str(&format!(
                "    registerPlatformProviders({{\n{crate_slot_fields}    }});\n"
            ));
        }
        if providers.all.is_some() && !all_from_crate {
            calls.push_str("    registerPlatformProviders(provider_all);\n");
        }
        if !app_slot_fields.is_empty() {
            calls.push_str(&format!(
                "    registerPlatformProviders({{\n{app_slot_fields}    }});\n"
            ));
        }
        methods.push(format!("  onCreate(): void {{\n{calls}  }}"));
    }
    if system_quit {
        methods.push(
            "  onPrepareTerminationAsync(): Promise<AbilityConstant.PrepareTermination> {\n    return onPrepareTerminationAsync();\n  }"
                .to_owned(),
        );
    }
    Some(format!(
        "{imports}\nexport default class EntryAbilityStage extends AbilityStage {{\n{}\n}}\n",
        methods.join("\n\n")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_nsh_json() {
        let app_root = std::env::temp_dir().join("apps").join("counter");
        let json = serde_json::json!({
            "name": "Counter",
            "id": "com.example.counter",
            "version": "2.1.0",
            "build": 7,
            "icon": "assets/icon.png",
            "schemes": ["MyApp", "https", "my-app.2+x", "myapp"],
            "links": [
                { "host": "example.com" },
                { "host": "shop.example.com", "paths": ["/orders/*", "/checkout"] }
            ],
            "capabilities": { "speech": false }
        });
        let config = AppConfig::from_json(&app_root, &json).unwrap();
        assert_eq!(config.name, "Counter");
        assert_eq!(config.id, "com.example.counter");
        assert_eq!(config.version, "2.1.0");
        assert_eq!(config.build, 7);
        assert_eq!(
            config.icon,
            Some(AppIcon::Single(app_root.join("assets").join("icon.png")))
        );
        assert_eq!(config.schemes, vec!["myapp", "my-app.2+x"]);
        assert_eq!(config.links.len(), 2);
        assert_eq!(config.links[0].host(), "example.com");
        assert_eq!(config.links[1].paths(), ["/orders/*", "/checkout"]);
        assert!(config.file_types.is_empty());
        let bare = AppConfig::from_json(&app_root, &serde_json::json!({})).unwrap();
        assert_eq!(
            (bare.name.as_str(), bare.id.as_str(), bare.build),
            ("counter", "com.example.counter", 1)
        );
        assert!(bare.schemes.is_empty());
        assert!(!bare.webview);
        let speech = AppConfig::from_json(
            &std::env::temp_dir().join("apps").join("speech"),
            &serde_json::json!({ "capabilities": { "speech": true, "webview": {} } }),
        )
        .unwrap();
        assert!(speech.webview);
    }

    #[test]
    fn names_sdk_versions_as_hvigor_reads_them() {
        let (os, versions) = RuntimeOs::OpenHarmony.profile(26, ApiLevel::Api20);
        assert_eq!(os, "OpenHarmony");
        assert!(
            versions.contains("\"compileSdkVersion\": \"26.0.0\","),
            "{versions}"
        );
        assert!(
            versions.contains("\"compatibleSdkVersion\": 20,"),
            "{versions}"
        );
        let (_, versions) = RuntimeOs::OpenHarmony.profile(26, ApiLevel::Api23);
        assert!(
            versions.contains("\"compileSdkVersion\": \"26.0.0\","),
            "{versions}"
        );
        assert!(
            versions.contains("\"compatibleSdkVersion\": 23,"),
            "{versions}"
        );
        let (_, versions) = RuntimeOs::OpenHarmony.profile(20, ApiLevel::Api26);
        assert!(
            versions.contains("\"compileSdkVersion\": \"26.0.0\","),
            "{versions}"
        );
        assert!(
            versions.contains("\"compatibleSdkVersion\": \"26.0.0\","),
            "{versions}"
        );
        let (_, versions) = RuntimeOs::OpenHarmony.profile(0, ApiLevel::Api20);
        assert!(
            versions.contains("\"compileSdkVersion\": 20,"),
            "{versions}"
        );

        let (os, versions) = RuntimeOs::HarmonyOs.profile(26, ApiLevel::Api20);
        assert_eq!(os, "HarmonyOS");
        assert!(
            versions.contains("\"compatibleSdkVersion\": \"6.0.0(20)\","),
            "{versions}"
        );
        let (_, versions) = RuntimeOs::HarmonyOs.profile(26, ApiLevel::Api23);
        assert!(
            versions.contains("\"compatibleSdkVersion\": \"6.1.0(23)\","),
            "{versions}"
        );
        assert!(
            versions.contains("\"targetSdkVersion\": \"6.1.0(23)\","),
            "{versions}"
        );
        let (_, versions) = RuntimeOs::HarmonyOs.profile(26, ApiLevel::Api26);
        assert!(
            versions.contains("\"compatibleSdkVersion\": \"26.0.0\","),
            "{versions}"
        );
        assert!(
            versions.contains("\"targetSdkVersion\": \"26.0.0\","),
            "{versions}"
        );
    }

    #[test]
    fn keeps_signing_set_up_in_deveco_including_json5_and_selected_product() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-signing-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let profile_path = dir.join("build-profile.json5");
        let sign_config_path = join_all(&dir, [".sign", "sign-config.json5"]);

        // Missing files -> first-time generation (unsigned default placeholder matching DevEco's template).
        let fresh = read_preserved_signing(&dir, "default").unwrap();
        assert!(fresh.signing_configs.is_empty());
        assert_eq!(fresh.product_signing_config.as_deref(), Some("default"));
        assert!(!fresh.signed);
        assert!(!fresh.uses_sign_config_file);

        // JSON5 bare keys, single quotes, comments, trailing commas, `]` in string,
        // two signing configs (`debug`, `release`) and two products (`staging -> debug`, `default -> release`).
        let profile = r#"{
  // Top-level comment
  app: {
    signingConfigs: [
      {
        name: 'debug',
        type: 'HarmonyOS',
        material: { storePassword: 'a]b', certpath: '/Users/me/.ohos/debug.cer', },
      },
      {
        name: "release",
        type: "HarmonyOS",
        /* block comment */
        material: { storePassword: "secret]pass", certpath: "/Users/me/.ohos/release.cer", },
      },
    ],
    products: [
      { name: 'staging', signingConfig: 'debug', },
      { name: 'default', signingConfig: 'release', },
    ],
  },
}"#;
        fs::write(&profile_path, profile).unwrap();
        let preserved = read_preserved_signing(&dir, "default").unwrap();
        assert_eq!(preserved.signing_configs.len(), 2);
        assert_eq!(preserved.product_signing_config.as_deref(), Some("release"));
        assert!(preserved.signed);
        assert!(!preserved.uses_sign_config_file);

        // Both `.sign/sign-config.json5` and `build-profile.json5` define `'release'`:
        // `.sign/sign-config.json5` takes precedence in hvigor 6.26.22+, so
        // `uses_sign_config_file` must be true to guard against an older hvigor
        // silently signing with the shadowed `build-profile.json5` config.
        fs::create_dir_all(sign_config_path.parent().unwrap()).unwrap();
        fs::write(
            &sign_config_path,
            r#"{
  // DevEco Studio 26.0.1+
  signingConfigs: [
    {
      name: 'release',
      type: 'HarmonyOS',
      material: { storePassword: 'SIGN_FILE_SECRET', keyPassword: 'SIGN_KEY_SECRET', },
    },
  ],
}"#,
        )
        .unwrap();
        let both = read_preserved_signing(&dir, "default").unwrap();
        assert_eq!(both.signing_configs.len(), 2);
        assert_eq!(both.product_signing_config.as_deref(), Some("release"));
        assert!(both.signed);
        assert!(both.uses_sign_config_file);

        // Custom config name exclusively in `.sign/sign-config.json5` referenced by `default`.
        fs::write(
            &profile_path,
            r#"{
  app: {
    signingConfigs: [],
    products: [{ name: 'default', signingConfig: 'release' }],
  }
}"#,
        )
        .unwrap();
        let custom_sign_file = read_preserved_signing(&dir, "default").unwrap();
        assert!(custom_sign_file.signing_configs.is_empty());
        assert_eq!(
            custom_sign_file.product_signing_config.as_deref(),
            Some("release")
        );
        assert!(custom_sign_file.signed);
        assert!(custom_sign_file.uses_sign_config_file);

        // Multi-product `build-profile.json5` where `app.signingConfigs` defines `'debug'` for
        // `'staging'` and product `'default'` intentionally omits `signingConfig` (with no
        // `'default'` in `.sign/sign-config.json5`) preserves `product_signing_config == None`.
        fs::write(
            &profile_path,
            r#"{
  app: {
    signingConfigs: [{ name: 'debug', material: { certpath: '/Users/me/.ohos/debug.cer' } }],
    products: [
      { name: 'staging', signingConfig: 'debug' },
      { name: 'default' },
    ],
  }
}"#,
        )
        .unwrap();
        let multi = read_preserved_signing(&dir, "default").unwrap();
        assert_eq!(multi.signing_configs.len(), 1);
        assert_eq!(multi.product_signing_config, None);
        assert!(!multi.signed);
        assert!(!multi.uses_sign_config_file);

        // Multi-product `build-profile.json5` where `'staging'` uses `'default'` from
        // `.sign/sign-config.json5` and `'default'` intentionally omits `signingConfig`
        // still preserves `product_signing_config == None` (`!signed`).
        fs::write(
            &sign_config_path,
            r#"{
  signingConfigs: [
    {
      name: 'default',
      type: 'HarmonyOS',
      material: { storePassword: 'SIGN_FILE_SECRET', keyPassword: 'SIGN_KEY_SECRET' },
    },
  ],
}"#,
        )
        .unwrap();
        fs::write(
            &profile_path,
            r#"{
  app: {
    signingConfigs: [],
    products: [
      { name: 'staging', signingConfig: 'default' },
      { name: 'default' },
    ],
  }
}"#,
        )
        .unwrap();
        let multi_with_default = read_preserved_signing(&dir, "default").unwrap();
        assert!(multi_with_default.signing_configs.is_empty());
        assert_eq!(multi_with_default.product_signing_config, None);
        assert!(!multi_with_default.signed);
        assert!(!multi_with_default.uses_sign_config_file);

        // Restore `'release'`-only `.sign/sign-config.json5` for the missing-profile test.
        fs::write(
            &sign_config_path,
            r#"{
  signingConfigs: [
    {
      name: 'release',
      type: 'HarmonyOS',
      material: { storePassword: 'SIGN_FILE_SECRET', keyPassword: 'SIGN_KEY_SECRET' },
    },
  ],
}"#,
        )
        .unwrap();

        // Missing `build-profile.json5` with only a non-default config in `.sign/sign-config.json5`
        // avoids emitting a dangling `"default"` reference.
        fs::remove_file(&profile_path).unwrap();
        let non_default_only = read_preserved_signing(&dir, "default").unwrap();
        assert!(non_default_only.signing_configs.is_empty());
        assert_eq!(non_default_only.product_signing_config, None);
        assert!(!non_default_only.signed);
        assert!(!non_default_only.uses_sign_config_file);
        fs::remove_file(&sign_config_path).unwrap();

        // Dangling signingConfig reference (not in either file) errors with file + product + key, never leaking secrets.
        let dangling = r#"{
  app: {
    signingConfigs: [{ name: 'debug', material: { storePassword: 'TOP_SECRET_VALUE', keyPassword: 'TOP_KEY_SECRET' } }],
    products: [{ name: 'default', signingConfig: 'release' }],
  }
}"#;
        fs::write(&profile_path, dangling).unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("build-profile.json5"), "{err}");
        assert!(err.contains("default"), "{err}");
        assert!(err.contains("release"), "{err}");
        assert!(err.contains(".sign/sign-config.json5"), "{err}");
        assert!(!err.contains("TOP_SECRET_VALUE"), "{err}");
        assert!(!err.contains("TOP_KEY_SECRET"), "{err}");

        // Malformed JSON5 in `build-profile.json5` errors without leaking secrets.
        fs::write(
            &profile_path,
            "{ app: { signingConfigs: [ { storePassword: 'TOP_SECRET_VALUE', broken } ] } }",
        )
        .unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("build-profile.json5"), "{err}");
        assert!(!err.contains("TOP_SECRET_VALUE"), "{err}");

        // Malformed JSON5 in `.sign/sign-config.json5` errors naming the file without leaking secrets.
        fs::write(
            &profile_path,
            "{ app: { signingConfigs: [], products: [] } }",
        )
        .unwrap();
        fs::write(
            &sign_config_path,
            "{ signingConfigs: [ { storePassword: 'SIGN_SECRET_PW', keyPassword: 'SIGN_KEY_PW', broken } ] }",
        )
        .unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("sign-config.json5"), "{err}");
        assert!(!err.contains("SIGN_SECRET_PW"), "{err}");
        assert!(!err.contains("SIGN_KEY_PW"), "{err}");

        // Invalid entry names (whitespace-only or leading/trailing whitespace) in
        // `.sign/sign-config.json5` error naming file and key without leaking secrets.
        for bad_name in ["   ", " default", "default "] {
            fs::write(
                &sign_config_path,
                format!(
                    "{{ signingConfigs: [{{ name: '{bad_name}', material: {{ storePassword: 'SIGN_SECRET_PW', keyPassword: 'SIGN_KEY_PW' }} }}] }}"
                ),
            )
            .unwrap();
            let err = read_preserved_signing(&dir, "default")
                .unwrap_err()
                .to_string();
            assert!(err.contains("sign-config.json5"), "{err}");
            assert!(err.contains("signingConfigs[0].name"), "{err}");
            assert!(!err.contains("SIGN_SECRET_PW"), "{err}");
            assert!(!err.contains("SIGN_KEY_PW"), "{err}");
        }

        // Duplicate names in `.sign/sign-config.json5` or `build-profile.json5` are rejected.
        fs::write(
            &sign_config_path,
            "{ signingConfigs: [{ name: 'default' }, { name: 'default' }] }",
        )
        .unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("sign-config.json5"), "{err}");
        assert!(err.contains("duplicate"), "{err}");
        assert!(err.contains("default"), "{err}");

        // `signingConfigs: null` in `.sign/sign-config.json5` violates hvigor's array schema.
        fs::write(&sign_config_path, "{ signingConfigs: null }").unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("sign-config.json5"), "{err}");
        assert!(err.contains("signingConfigs"), "{err}");
        fs::remove_file(&sign_config_path).unwrap();

        // Duplicate names, whitespace-padded names, and schema-invalid `null` values in `build-profile.json5`.
        fs::write(
            &profile_path,
            "{ app: { signingConfigs: [{ name: 'debug' }, { name: 'debug' }], products: [] } }",
        )
        .unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("build-profile.json5"), "{err}");
        assert!(err.contains("duplicate"), "{err}");
        assert!(err.contains("debug"), "{err}");

        fs::write(
            &profile_path,
            "{ app: { signingConfigs: [{ name: ' default' }], products: [] } }",
        )
        .unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("build-profile.json5"), "{err}");
        assert!(err.contains("app.signingConfigs[0].name"), "{err}");

        fs::write(
            &profile_path,
            "{ app: { signingConfigs: [{ name: 'default' }], products: [{ name: 'default', signingConfig: ' default ' }] } }",
        )
        .unwrap();
        let err = read_preserved_signing(&dir, "default")
            .unwrap_err()
            .to_string();
        assert!(err.contains("build-profile.json5"), "{err}");
        assert!(err.contains("signingConfig"), "{err}");

        for (profile_json, expected_key) in [
            ("{ app: { signingConfigs: null } }", "app.signingConfigs"),
            (
                "{ app: { signingConfigs: [], products: null } }",
                "app.products",
            ),
            (
                "{ app: { signingConfigs: [], products: [{ name: 'default', signingConfig: null }] } }",
                "signingConfig",
            ),
        ] {
            fs::write(&profile_path, profile_json).unwrap();
            let err = read_preserved_signing(&dir, "default")
                .unwrap_err()
                .to_string();
            assert!(err.contains("build-profile.json5"), "{err}");
            assert!(err.contains(expected_key), "{err}");
        }

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn signs_with_the_sign_config_file_only_for_the_runtime_it_was_made_for() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-sign-runtime-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "export default 1").unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let config = AppConfig::from_json(
            &dir.join("counter"),
            &json!({ "name": "Counter", "id": "com.example.counter" }),
        )
        .unwrap();

        // The runtime of each build in turn, and whether it uses the signature.
        let harmony = RuntimeOs::HarmonyOs;
        let open = RuntimeOs::OpenHarmony;
        let cases = [
            (
                "type: 'HarmonyOS',",
                [
                    (harmony, true),
                    (open, false),
                    (open, false),
                    (harmony, true),
                ],
            ),
            (
                "type: 'OpenHarmony',",
                [
                    (open, true),
                    (harmony, false),
                    (harmony, false),
                    (open, true),
                ],
            ),
            // Without a type there is nothing to tell the runtime from.
            (
                "",
                [(harmony, true), (open, true), (open, true), (harmony, true)],
            ),
        ];
        for name in ["default", "release"] {
            for (case, (kind, builds)) in cases.iter().enumerate() {
                let out = dir.join(format!("{name}-{case}"));
                fs::create_dir_all(out.join(".sign")).unwrap();
                fs::write(
                    out.join("build-profile.json5"),
                    format!(
                        "{{ app: {{ signingConfigs: [], products: [{{ name: 'default', signingConfig: '{name}' }}] }} }}"
                    ),
                )
                .unwrap();
                let sign_config_path = join_all(&out, [".sign", "sign-config.json5"]);
                let sign_config = format!(
                    "{{ signingConfigs: [{{ name: '{name}', {kind} material: {{ certpath: 'a.cer' }} }}] }}"
                );
                fs::write(&sign_config_path, &sign_config).unwrap();
                for (step, (runtime_os, used)) in builds.iter().enumerate() {
                    let at = format!("{name}, {kind:?}, build {step} for {runtime_os:?}");
                    let written = write(
                        &out,
                        &config,
                        &Contents {
                            arch: Arch::Arm64,
                            library: &library,
                            build: &build,
                            release: false,
                            runtime_os: *runtime_os,
                            min_api: ApiLevel::Api20,
                            compile_api: MIN_API,
                            host_features: HostFeatures::default(),
                        },
                    )
                    .unwrap();
                    assert_eq!(written.signed, *used, "{at}");
                    assert_eq!(written.uses_sign_config_file, *used, "{at}");
                    let profile: Value = serde_json::from_str(
                        &fs::read_to_string(out.join("build-profile.json5")).unwrap(),
                    )
                    .unwrap();
                    assert_eq!(
                        profile["app"]["products"][0]
                            .get("signingConfig")
                            .and_then(Value::as_str),
                        used.then_some(name),
                        "{at}"
                    );
                    assert_eq!(
                        fs::read_to_string(&sign_config_path).unwrap(),
                        sign_config,
                        "{at}"
                    );
                }
            }
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writes_the_project() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-project-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let build = dir.join("build");
        fs::create_dir_all(build.join("assets")).unwrap();
        fs::write(build.join("bundle.js"), "export default 1").unwrap();
        fs::write(build.join("assets").join("a.txt"), "a").unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let config = AppConfig::from_json(
            &dir.join("counter"),
            &serde_json::json!({
                "name": "Counter \"1\"",
                "id": "com.example.counter",
                "schemes": ["counterapp"],
                "links": [
                    { "host": "example.com" },
                    { "host": "shop.example.com", "paths": ["/items/*", "/exact", "/"] }
                ]
            }),
        )
        .unwrap();
        let out = dir.join("project");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        let written = write(&out, &config, &contents).unwrap();
        assert!(!written.signed);
        assert!(!written.uses_sign_config_file);
        let index = join_relative(&out, "entry/src/main/ets/pages/Index.ets");
        let index_source = fs::read_to_string(&index).unwrap();
        assert!(!index_source.contains("prepareWebEngine"), "{index_source}");
        assert!(index_source.contains("KeyboardAvoidMode.NONE"));
        let entry_ability = fs::read_to_string(join_relative(
            &out,
            "entry/src/main/ets/entryability/EntryAbility.ets",
        ))
        .unwrap();
        assert!(
            entry_ability.contains("const loadPage = (): void =>"),
            "EntryAbility.ets should sequence loadContent behind a one-shot loadPage helper:\n{entry_ability}"
        );
        assert!(
            entry_ability.contains("loadContent(\"pages/Index\")"),
            "EntryAbility.ets should load pages/Index:\n{entry_ability}"
        );
        let pre_load_section = entry_ability
            .split("if (isDesktop) {\n      loadPage();")
            .nth(1)
            .expect("EntryAbility.ets should branch desktop vs mobile before full-screen setup");
        let full_screen_pos = pre_load_section
            .find("setWindowLayoutFullScreen(true)")
            .expect("EntryAbility.ets should request full-screen layout before loadPage on mobile");
        let then_load_pos = pre_load_section[full_screen_pos..]
            .find("loadPage()")
            .expect("EntryAbility.ets should invoke loadPage() after setWindowLayoutFullScreen(true) settles");
        assert!(then_load_pos > 0);
        assert!(
            entry_ability.contains(".toLowerCase()"),
            "EntryAbility.ets should normalize deviceType:\n{entry_ability}"
        );
        assert!(
            entry_ability.contains("isLayoutFullScreen"),
            "EntryAbility.ets should keep an idempotent post-loadContent fallback:\n{entry_ability}"
        );
        let app = fs::read_to_string(join_all(&out, ["AppScope", "app.json5"])).unwrap();
        assert!(
            app.contains("\"bundleName\": \"com.example.counter\""),
            "{app}"
        );
        assert!(
            app.contains("\"configuration\": \"$profile:configuration\""),
            "{app}"
        );
        let configuration = fs::read_to_string(join_all(
            &out,
            [
                "AppScope",
                "resources",
                "base",
                "profile",
                "configuration.json",
            ],
        ))
        .unwrap();
        assert!(
            configuration.contains("\"fontSizeScale\": \"followSystem\""),
            "{configuration}"
        );
        let strings = fs::read_to_string(join_all(
            &out,
            ["AppScope", "resources", "base", "element", "string.json"],
        ))
        .unwrap();
        assert!(strings.contains(r#""value": "Counter \"1\"""#), "{strings}");
        let profile = fs::read_to_string(out.join("build-profile.json5")).unwrap();
        assert!(profile.contains("\"runtimeOS\": \"HarmonyOS\""));
        assert!(profile.contains("\"targetSdkVersion\": \"6.0.0(20)\","));
        let module =
            fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap();
        assert!(module.contains("\"default\","), "{module}");
        assert!(!module.contains("ohos.permission.MICROPHONE"), "{module}");
        assert!(module.contains("ohos.permission.VIBRATE"), "{module}");
        assert!(
            module.contains("ohos.permission.GET_NETWORK_INFO"),
            "{module}"
        );
        assert!(module.contains("ohos.want.action.viewData"), "{module}");
        assert!(module.contains("\"scheme\": \"counterapp\""), "{module}");
        assert!(module.contains("\"domainVerify\": true"), "{module}");
        assert!(module.contains("\"host\": \"example.com\""), "{module}");
        assert!(
            module.contains("\"host\": \"shop.example.com\""),
            "{module}"
        );
        assert!(module.contains("\"pathStartWith\": \"items/\""), "{module}");
        assert!(module.contains("\"path\": \"exact\""), "{module}");
        assert!(module.contains("\"pathRegex\": \"$\""), "{module}");
        assert!(!module.contains("\"pathStartWith\": \"/"), "{module}");
        assert!(!module.contains("\"path\": \"/"), "{module}");
        assert!(!module.contains("{{"), "{module}");
        assert!(profile.contains("\"signingConfigs\": []"));
        assert!(!profile.contains("{{"), "{profile}");
        let parsed_fresh: Value = serde_json::from_str(&profile).unwrap();
        assert_eq!(
            parsed_fresh["app"]["products"][0]["signingConfig"],
            "default"
        );
        assert_eq!(parsed_fresh["app"]["signingConfigs"], json!([]));
        let gitignore = fs::read_to_string(out.join(".gitignore")).unwrap();
        assert!(
            gitignore.lines().any(|line| line.trim() == ".sign/"),
            "{gitignore}"
        );
        // Packaging a second time without signing stays unsigned and keeps `"signingConfig": "default"`.
        let second_unsigned = write(&out, &config, &contents).unwrap();
        assert!(!second_unsigned.signed);
        assert!(!second_unsigned.uses_sign_config_file);
        let parsed_second: Value =
            serde_json::from_str(&fs::read_to_string(out.join("build-profile.json5")).unwrap())
                .unwrap();
        assert_eq!(
            parsed_second["app"]["products"][0]["signingConfig"],
            "default"
        );
        assert_eq!(parsed_second["app"]["signingConfigs"], json!([]));
        assert!(
            join_all(
                &out,
                ["entry", "libs", "arm64-v8a", "libnsh_platform_harmonyos.so"]
            )
            .is_file()
        );
        for (arch, abi) in [(Arch::Armv7a, "armeabi-v7a"), (Arch::X86_64, "x86_64")] {
            write(&out, &config, &Contents { arch, ..contents }).unwrap();
            assert!(
                join_all(&out, ["entry", "libs", abi, "libnsh_platform_harmonyos.so"]).is_file(),
                "missing {abi}"
            );
            assert!(
                !join_all(&out, ["entry", "libs", "arm64-v8a"]).exists(),
                "stale arm64-v8a should be removed when packaging {abi}"
            );
        }
        assert!(
            join_all(
                &out,
                ["entry", "src", "main", "resources", "rawfile", "bundle.js"]
            )
            .is_file()
        );
        assert!(
            join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "rawfile",
                    "assets",
                    "a.txt"
                ]
            )
            .is_file()
        );
        assert!(join_all(&out, ["nsh", "index.ets"]).is_file());
        assert!(
            join_all(
                &out,
                [
                    "nsh",
                    "src",
                    "main",
                    "cpp",
                    "types",
                    "libnsh_platform_harmonyos",
                    "Index.d.ts"
                ]
            )
            .is_file()
        );

        // Signing set up in DevEco (JSON5, two configs, default -> release) survives packaging twice.
        let signed = r#"{
  // DevEco signing
  app: {
    products: [
      { name: 'staging', signingConfig: 'debug' },
      { name: 'default', signingConfig: 'release', runtimeOS: 'HarmonyOS' },
    ],
    signingConfigs: [
      { name: 'debug', material: { cert: 'debug.cer' } },
      { name: 'release', material: { cert: 'release.cer' } },
    ],
  },
}"#;
        fs::write(out.join("build-profile.json5"), signed).unwrap();
        for _ in 0..2 {
            let result = write(&out, &config, &contents).unwrap();
            assert!(result.signed);
            assert!(!result.uses_sign_config_file);
            let parsed: Value =
                serde_json::from_str(&fs::read_to_string(out.join("build-profile.json5")).unwrap())
                    .unwrap();
            assert_eq!(parsed["app"]["products"][0]["signingConfig"], "release");
            assert_eq!(parsed["app"]["signingConfigs"].as_array().unwrap().len(), 2);
            assert_eq!(
                parsed["app"]["signingConfigs"][1]["material"]["cert"],
                "release.cer"
            );
        }

        // Issue #98: DevEco Studio 26.0.1+ stores signing in `.sign/sign-config.json5`
        // without editing `build-profile.json5` (which may lack `signingConfig` on `default`).
        let legacy_profile = r#"{
  "app": {
    "products": [
      {
        "name": "default",
        "compatibleSdkVersion": "6.0.0(20)",
        "targetSdkVersion": "6.0.0(20)",
        "runtimeOS": "HarmonyOS"
      }
    ],
    "signingConfigs": []
  }
}"#;
        fs::write(out.join("build-profile.json5"), legacy_profile).unwrap();
        let sign_config_path = join_all(&out, [".sign", "sign-config.json5"]);
        let sign_config_text = r#"{
  // Generated by DevEco Studio 26.0.1
  signingConfigs: [
    {
      name: 'default',
      type: 'HarmonyOS',
      material: {
        certpath: '/Users/me/.ohos/config/default.cer',
        keyAlias: 'debugKey',
        keyPassword: 'SIGN_FILE_KEY_SECRET',
        profile: '/Users/me/.ohos/config/default.p7b',
        signAlg: 'SHA256withECDSA',
        storeFile: '/Users/me/.ohos/config/default.p12',
        storePassword: 'SIGN_FILE_STORE_SECRET',
      },
    },
  ],
}
"#;
        fs::create_dir_all(sign_config_path.parent().unwrap()).unwrap();
        fs::write(&sign_config_path, sign_config_text).unwrap();
        for _ in 0..2 {
            let result = write(&out, &config, &contents).unwrap();
            assert!(result.signed);
            assert!(result.uses_sign_config_file);
            let raw_profile = fs::read_to_string(out.join("build-profile.json5")).unwrap();
            assert!(
                !raw_profile.contains("SIGN_FILE_STORE_SECRET"),
                "{raw_profile}"
            );
            assert!(
                !raw_profile.contains("SIGN_FILE_KEY_SECRET"),
                "{raw_profile}"
            );
            let parsed: Value = serde_json::from_str(&raw_profile).unwrap();
            assert_eq!(parsed["app"]["products"][0]["signingConfig"], "default");
            assert_eq!(parsed["app"]["signingConfigs"], json!([]));
            assert_eq!(
                fs::read_to_string(&sign_config_path).unwrap(),
                sign_config_text
            );
        }

        // Malformed `.sign/sign-config.json5` fails without overwriting `build-profile.json5` or leaking secrets.
        let valid_profile_before = fs::read_to_string(out.join("build-profile.json5")).unwrap();
        fs::write(
            &sign_config_path,
            "{ signingConfigs: [ { storePassword: 'SIGN_FILE_STORE_SECRET', broken } ] }",
        )
        .unwrap();
        let err = write(&out, &config, &contents).unwrap_err().to_string();
        assert!(err.contains("sign-config.json5"), "{err}");
        assert!(!err.contains("SIGN_FILE_STORE_SECRET"), "{err}");
        assert_eq!(
            fs::read_to_string(out.join("build-profile.json5")).unwrap(),
            valid_profile_before
        );

        // Removing `.sign/sign-config.json5` transitions cleanly back to unsigned.
        fs::remove_file(&sign_config_path).unwrap();
        let unsigned_again = write(&out, &config, &contents).unwrap();
        assert!(!unsigned_again.signed);
        assert!(!unsigned_again.uses_sign_config_file);
        let parsed_unsigned: Value =
            serde_json::from_str(&fs::read_to_string(out.join("build-profile.json5")).unwrap())
                .unwrap();
        assert_eq!(
            parsed_unsigned["app"]["products"][0]["signingConfig"],
            "default"
        );
        assert_eq!(parsed_unsigned["app"]["signingConfigs"], json!([]));

        // Corrupt existing build-profile.json5 fails without overwriting the original file.
        let broken = "{ app: { signingConfigs: [ broken } }";
        fs::write(out.join("build-profile.json5"), broken).unwrap();
        assert!(write(&out, &config, &contents).is_err());
        assert_eq!(
            fs::read_to_string(out.join("build-profile.json5")).unwrap(),
            broken
        );
        fs::remove_file(out.join("build-profile.json5")).unwrap();

        // `capabilities.speech: true` alone does NOT emit MICROPHONE in NSH 0.7
        // (MICROPHONE comes from `nsh-extra`'s `speech` feature or explicit `harmonyos.permissions`).
        let webview_only = AppConfig::from_json(
            &dir.join("speech"),
            &serde_json::json!({ "capabilities": { "speech": true, "webview": {} } }),
        )
        .unwrap();
        write(&out, &webview_only, &contents).unwrap();
        let webview_index = fs::read_to_string(index).unwrap();
        assert!(
            webview_index.contains("prepareWebEngine } from \"@nsh/harmonyos\";"),
            "{webview_index}"
        );
        assert!(
            webview_index.contains("    prepareWebEngine();\n  }"),
            "{webview_index}"
        );
        let module =
            fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap();
        let parsed: Value = serde_json::from_str(&module).unwrap();
        assert!(!module.contains("ohos.permission.MICROPHONE"), "{module}");
        assert!(module.contains("ohos.permission.VIBRATE"), "{module}");
        assert!(parsed["module"].get("querySchemes").is_none());
        assert!(parsed["module"].get("metadata").is_none());
        assert!(parsed["module"].get("extensionAbilities").is_none());
        assert!(!module.contains("{{"), "{module}");
        let entry_profile: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "build-profile.json5"])).unwrap(),
        )
        .unwrap();
        assert_eq!(entry_profile["buildOption"], json!({}));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn writes_harmonyos_metadata_and_stages_local_ohpm_dependencies() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-meta-project-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let har_file = app_dir.join("vendor").join("scanner.har");
        let local_pkg = app_dir.join("vendor").join("local_kit");
        fs::create_dir_all(har_file.parent().unwrap()).unwrap();
        fs::write(&har_file, b"fake-har").unwrap();
        fs::create_dir_all(&local_pkg).unwrap();
        fs::write(local_pkg.join("oh-package.json5"), "{}").unwrap();
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();

        let config = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "MetaApp",
                "id": "com.example.metaapp",
                "harmonyos": {
                    "permissions": [
                        "GET_NETWORK_INFO",
                        { "name": "CAMERA", "reason": "Scan QR codes.", "when": "inuse" }
                    ],
                    "querySchemes": ["Weixin", "alipays"],
                    "backgroundModes": ["audioPlayback", "dataTransfer"],
                    "metadata": [
                        { "name": "client_id", "value": "123456" }
                    ],
                    "abilities": [
                        { "name": "ShareAbility", "srcEntry": "./ets/share/ShareAbility.ets" }
                    ],
                    "extensionAbilities": [
                        { "name": "FormAbility", "srcEntry": "./ets/form/FormAbility.ets", "type": "form" }
                    ],
                    "dependencies": {
                        "@ohos/lottie": "^2.0.0",
                        "@acme/scanner": "file:vendor/scanner.har",
                        "@acme/local-kit": "file:vendor/local_kit"
                    },
                    "strings": {
                        "custom_label": "Custom"
                    }
                }
            }),
        )
        .unwrap();

        let out = dir.join("project");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        write(&out, &config, &contents).unwrap();

        let module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let perms = module["module"]["requestPermissions"].as_array().unwrap();
        assert!(
            perms
                .iter()
                .any(|p| p["name"] == "ohos.permission.GET_NETWORK_INFO")
        );
        let cam = perms
            .iter()
            .find(|p| p["name"] == "ohos.permission.CAMERA")
            .unwrap();
        assert_eq!(cam["reason"], "$string:nsh_perm_camera");
        assert_eq!(cam["usedScene"]["when"], "inuse");
        assert_eq!(
            module["module"]["querySchemes"],
            json!(["weixin", "alipays"])
        );
        assert_eq!(
            module["module"]["metadata"],
            json!([{ "name": "client_id", "value": "123456" }])
        );
        let abilities = module["module"]["abilities"].as_array().unwrap();
        assert_eq!(abilities.len(), 2);
        assert_eq!(abilities[0]["name"], "EntryAbility");
        assert_eq!(
            abilities[0]["backgroundModes"],
            json!(["audioPlayback", "dataTransfer"])
        );
        assert_eq!(abilities[1]["name"], "ShareAbility");
        let exts = module["module"]["extensionAbilities"].as_array().unwrap();
        assert_eq!(exts.len(), 1);
        assert_eq!(exts[0]["name"], "FormAbility");

        let strings: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "base",
                    "element",
                    "string.json",
                ],
            ))
            .unwrap(),
        )
        .unwrap();
        let string_list = strings["string"].as_array().unwrap();
        assert!(
            string_list
                .iter()
                .any(|s| s["name"] == "nsh_perm_camera" && s["value"] == "Scan QR codes.")
        );
        assert!(
            string_list
                .iter()
                .any(|s| s["name"] == "custom_label" && s["value"] == "Custom")
        );

        let oh_pkg: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "oh-package.json5"])).unwrap(),
        )
        .unwrap();
        let deps = oh_pkg["dependencies"].as_object().unwrap();
        assert_eq!(deps["@nsh/harmonyos"], "file:../nsh");
        assert_eq!(deps["@ohos/lottie"], "^2.0.0");
        let scanner_rel = deps["@acme/scanner"].as_str().unwrap();
        assert!(
            scanner_rel.starts_with("file:../nshm-deps/") && scanner_rel.ends_with("/scanner.har"),
            "{scanner_rel}"
        );
        assert!(
            join_relative(
                out.join("entry"),
                scanner_rel.strip_prefix("file:").unwrap()
            )
            .is_file()
        );
        let kit_rel = deps["@acme/local-kit"].as_str().unwrap();
        assert!(kit_rel.starts_with("file:../nshm-deps/"), "{kit_rel}");
        let kit_staged = join_relative(out.join("entry"), kit_rel.strip_prefix("file:").unwrap());
        assert!(kit_staged.join("oh-package.json5").is_file());
        assert!(kit_staged.join("build-profile.json5").is_file());
        assert!(kit_staged.join("hvigorfile.ts").is_file());
        assert!(join_all(&kit_staged, ["src", "main", "module.json5"]).is_file());
        let root_profile: Value =
            serde_json::from_str(&fs::read_to_string(out.join("build-profile.json5")).unwrap())
                .unwrap();
        let modules = root_profile["modules"].as_array().unwrap();
        assert!(
            modules.iter().any(|m| m["srcPath"]
                .as_str()
                .is_some_and(|p| p.starts_with("./nshm-deps/"))),
            "{root_profile}"
        );
        let entry_profile: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "build-profile.json5"])).unwrap(),
        )
        .unwrap();
        assert_eq!(
            entry_profile["buildOption"]["arkOptions"]["runtimeOnly"]["packages"],
            json!(["@acme/local-kit", "@acme/scanner", "@ohos/lottie"])
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn preserves_microphone_reason_injects_ability_defaults_and_avoids_template_injection() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-hardening-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let build = dir.join("build");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(
            app_dir.join("EchoAbility.ets"),
            "export default class EchoAbility {}",
        )
        .unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();

        let config = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Demo {{abilities}}",
                "id": "com.example.hardening",
                "capabilities": { "speech": true },
                "harmonyos": {
                    "permissions": [
                        { "name": "MICROPHONE", "reason": "Custom mic reason", "when": "always" }
                    ],
                    "abilities": [
                        {
                            "name": "EchoAbility",
                            "srcEntry": "./ets/echo/EchoAbility.ets",
                            "srcFile": "EchoAbility.ets"
                        }
                    ]
                }
            }),
        )
        .unwrap();

        let out = dir.join("project");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        write(&out, &config, &contents).unwrap();

        // Single-pass render_template must not expand {{abilities}} inside appName.
        let app_strings = fs::read_to_string(join_all(
            &out,
            ["AppScope", "resources", "base", "element", "string.json"],
        ))
        .unwrap();
        assert!(app_strings.contains("Demo {{abilities}}"), "{app_strings}");

        // Extra ability gets mandatory defaults and its .ets source is staged.
        let module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let echo = module["module"]["abilities"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["name"] == "EchoAbility")
            .unwrap();
        assert_eq!(echo["icon"], "$media:app_icon");
        assert_eq!(echo["label"], "$string:app_name");
        assert_eq!(echo["startWindowIcon"], "$media:app_icon");
        assert_eq!(
            echo["startWindowBackground"],
            "$color:start_window_background"
        );
        assert!(
            join_all(
                &out,
                ["entry", "src", "main", "ets", "echo", "EchoAbility.ets"]
            )
            .is_file()
        );

        // MICROPHONE merges cleanly and preserves custom reason + when="always".
        let mic = module["module"]["requestPermissions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "ohos.permission.MICROPHONE")
            .unwrap();
        assert_eq!(mic["reason"], "$string:nsh_perm_microphone");
        assert_eq!(mic["usedScene"]["when"], "always");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn template_prefers_bytecode_bundle_when_present() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-preboot-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "export default 1;").unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let config = AppConfig::from_json(
            &dir.join("app"),
            &json!({ "name": "Preboot", "id": "com.example.preboot" }),
        )
        .unwrap();
        let out = dir.join("project");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };

        // Without bundle.nshc, the template falls back to bundle.js.
        write(&out, &config, &contents).unwrap();
        let index =
            fs::read_to_string(join_relative(&out, "entry/src/main/ets/pages/Index.ets")).unwrap();
        assert!(index.contains("this.surface.loadResource(\"bundle.js\")"));
        assert!(!index.contains("{{"));

        // When bundle.nshc is present, release omits bundle.js and *.map while keeping chunks.
        fs::write(build.join("bundle.nshc"), b"\x02bytecode").unwrap();
        fs::write(build.join("bundle.js.map"), "{\"version\":3}").unwrap();
        fs::write(build.join("chunk-1.js"), "export const x = 1;").unwrap();
        fs::write(build.join("chunk-1.js.map"), "{\"version\":3}").unwrap();
        write(&out, &config, &contents).unwrap();
        let index =
            fs::read_to_string(join_relative(&out, "entry/src/main/ets/pages/Index.ets")).unwrap();
        assert!(index.contains("this.surface.loadResource(\"bundle.nshc\")"));
        let rawfile = join_all(&out, ["entry", "src", "main", "resources", "rawfile"]);
        assert!(rawfile.join("bundle.nshc").is_file());
        assert!(!rawfile.join("bundle.js").exists());
        assert!(!rawfile.join("bundle.js.map").exists());
        assert!(rawfile.join("chunk-1.js").is_file());
        assert!(!rawfile.join("chunk-1.js.map").exists());

        // Debug (`release: false`) keeps *.map files for stack symbolication.
        write(
            &out,
            &config,
            &Contents {
                release: false,
                ..contents
            },
        )
        .unwrap();
        assert!(rawfile.join("bundle.nshc").is_file());
        assert!(!rawfile.join("bundle.js").exists());
        assert!(rawfile.join("bundle.js.map").is_file());
        assert!(rawfile.join("chunk-1.js").is_file());
        assert!(rawfile.join("chunk-1.js.map").is_file());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn har_json5_module_name_errors_and_collisions() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-har-json5-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let har = app_dir.join("vendor").join("scanner_pkg");
        fs::create_dir_all(join_all(&har, ["src", "main"])).unwrap();
        fs::write(har.join("oh-package.json5"), "{ name: '@acme/scanner' }").unwrap();
        fs::write(
            join_all(&har, ["src", "main", "module.json5"]),
            r#"{
  // Comment and trailing comma in valid JSON5
  module: {
    name: 'scanner_har_mod',
    type: 'har',
  },
}"#,
        )
        .unwrap();
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let config = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "HarTest",
                "id": "com.example.hartest",
                "harmonyos": {
                    "dependencies": {
                        "@acme/scanner": "file:vendor/scanner_pkg"
                    }
                }
            }),
        )
        .unwrap();
        let out = dir.join("project");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        write(&out, &config, &contents).unwrap();
        let root_profile: Value =
            serde_json::from_str(&fs::read_to_string(out.join("build-profile.json5")).unwrap())
                .unwrap();
        let modules = root_profile["modules"].as_array().unwrap();
        assert!(
            modules.iter().any(|m| m["name"] == "scanner_har_mod"
                && m["srcPath"]
                    .as_str()
                    .is_some_and(|p| p.starts_with("./nshm-deps/"))),
            "{root_profile}"
        );

        // Two local HARs declaring the same module name fail naming both dependencies.
        let har2 = app_dir.join("vendor").join("dup_pkg");
        fs::create_dir_all(join_all(&har2, ["src", "main"])).unwrap();
        fs::write(
            join_all(&har2, ["src", "main", "module.json5"]),
            "{ module: { name: 'scanner_har_mod', type: 'har' } }",
        )
        .unwrap();
        let dup_config = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "DupHar",
                "id": "com.example.duphar",
                "harmonyos": {
                    "dependencies": {
                        "@acme/scanner": "file:vendor/scanner_pkg",
                        "@acme/dup": "file:vendor/dup_pkg"
                    }
                }
            }),
        )
        .unwrap();
        let err = write(&out, &dup_config, &contents).unwrap_err().to_string();
        assert!(err.contains("scanner_har_mod"), "{err}");
        assert!(
            err.contains("@acme/scanner") && err.contains("@acme/dup"),
            "{err}"
        );

        // Broken JSON5 in HAR manifest reports package and path.
        fs::write(
            join_all(&har, ["src", "main", "module.json5"]),
            "{ module: { name: } }",
        )
        .unwrap();
        let err = write(&out, &config, &contents).unwrap_err().to_string();
        assert!(err.contains("@acme/scanner"), "{err}");
        assert!(err.contains("module.json5"), "{err}");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn https_links_match_openharmony_skill_semantics_and_reject_wildcards() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-links-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };

        // Wildcard subdomain host fails with a diagnostic naming the host.
        let wildcard = AppConfig::from_json(
            &dir.join("app"),
            &json!({
                "name": "Wildcard",
                "id": "com.example.wildcard",
                "links": [{ "host": "*.sub.example.com", "paths": ["/items/*"] }]
            }),
        )
        .unwrap();
        let err = write(&dir.join("out-wild"), &wildcard, &contents)
            .unwrap_err()
            .to_string();
        assert!(err.contains("*.sub.example.com"), "{err}");

        // Exact, prefix (with and without trailing /), root-only, all-paths, and UTF-8 paths.
        let config = AppConfig::from_json(
            &dir.join("app"),
            &json!({
                "name": "Links",
                "id": "com.example.links",
                "links": [
                    { "host": "all.example.com", "paths": ["/*"] },
                    { "host": "root.example.com", "paths": ["/"] },
                    { "host": "shop.example.com", "paths": ["/items/*", "/items*", "/exact", "/文档/*"] }
                ]
            }),
        )
        .unwrap();
        let out = dir.join("out");
        write(&out, &config, &contents).unwrap();
        let module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let skills = module["module"]["abilities"][0]["skills"]
            .as_array()
            .unwrap();
        let link_skill = skills
            .iter()
            .find(|s| s.get("domainVerify") == Some(&Value::Bool(true)))
            .unwrap();
        let uris = link_skill["uris"].as_array().unwrap();
        assert!(uris.contains(&json!({ "scheme": "https", "host": "all.example.com" })));
        assert!(uris.contains(&json!({
            "scheme": "https",
            "host": "root.example.com",
            "pathRegex": "$"
        })));
        assert!(uris.contains(&json!({
            "scheme": "https",
            "host": "shop.example.com",
            "pathStartWith": "items/"
        })));
        assert!(uris.contains(&json!({
            "scheme": "https",
            "host": "shop.example.com",
            "pathStartWith": "items"
        })));
        assert!(uris.contains(&json!({
            "scheme": "https",
            "host": "shop.example.com",
            "path": "exact"
        })));
        assert!(uris.contains(&json!({
            "scheme": "https",
            "host": "shop.example.com",
            "pathStartWith": "%E6%96%87%E6%A1%A3/"
        })));

        // Simulate OpenHarmony 6.0 `Skill::MatchUri`: `scheme://host/` + pathStartWith.
        let items_prefix = format!("https://shop.example.com/{}", "items/");
        assert!("https://shop.example.com/items/a".starts_with(&items_prefix));
        assert!(!"https://shop.example.com/items2/a".starts_with(&items_prefix));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_file_types_skills_and_custom_utd_declarations() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-filetypes-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let config = AppConfig::from_json(
            &dir.join("app"),
            &json!({
                "name": "Reader",
                "id": "com.example.reader",
                "fileTypes": [
                    { "name": "Documents", "extensions": ["md", "pdf"], "mimeTypes": ["video/*"] },
                    { "name": "Custom Note", "extensions": ["nshnote"], "mimeTypes": ["application/x-nsh-note"] },
                    { "name": "Movie UTI", "contentTypes": ["public.movie"] }
                ]
            }),
        )
        .unwrap();
        let out = dir.join("out");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        write(&out, &config, &contents).unwrap();

        let module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let skills = module["module"]["abilities"][0]["skills"]
            .as_array()
            .unwrap();
        let view_skill = skills
            .iter()
            .find(|s| {
                s["actions"] == json!(["ohos.want.action.viewData"])
                    && s["uris"]
                        .as_array()
                        .is_some_and(|u| u.iter().any(|x| x["scheme"] == "file"))
            })
            .unwrap();
        let view_uris = view_skill["uris"].as_array().unwrap();
        assert!(view_uris.contains(&json!({
            "scheme": "file",
            "type": "general.markdown",
            "linkFeature": "FileOpen"
        })));
        assert!(view_uris.contains(&json!({
            "scheme": "file",
            "type": "com.adobe.pdf",
            "linkFeature": "FileOpen"
        })));
        // Wildcard MIME `video/*` maps to preset UTD `general.video`.
        assert!(view_uris.contains(&json!({
            "scheme": "file",
            "type": "general.video",
            "linkFeature": "FileOpen"
        })));
        assert!(view_uris.contains(&json!({
            "scheme": "file",
            "type": "com.example.reader.nsh_filetype_1",
            "linkFeature": "FileOpen"
        })));
        let send_skill = skills
            .iter()
            .find(|s| s["actions"] == json!(["ohos.want.action.sendData"]))
            .unwrap();
        let send_uris = send_skill["uris"].as_array().unwrap();
        assert!(send_uris.contains(&json!({
            "scheme": "file",
            "utd": "com.example.reader.nsh_filetype_1",
            "maxFileSupported": 16
        })));

        let utd_path = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "rawfile",
                "arkdata",
                "utd",
                "utd.json5",
            ],
        );
        let utd: Value = serde_json::from_str(&fs::read_to_string(&utd_path).unwrap()).unwrap();
        assert_eq!(
            utd["UniformDataTypeDeclarations"][0]["TypeId"],
            "com.example.reader.nsh_filetype_1"
        );
        assert_eq!(
            utd["UniformDataTypeDeclarations"][0]["FilenameExtensions"],
            json!([".nshnote"])
        );
        assert_eq!(
            utd["UniformDataTypeDeclarations"][0]["MIMETypes"],
            json!(["application/x-nsh-note"])
        );
        // HarmonyOS hvigor UTD schema rejects unknown keys such as `IconFile`.
        let allowed_utd_keys = [
            "TypeId",
            "BelongingToTypes",
            "FilenameExtensions",
            "MIMETypes",
            "Description",
            "ReferenceURL",
        ];
        for key in utd["UniformDataTypeDeclarations"][0]
            .as_object()
            .unwrap()
            .keys()
        {
            assert!(
                allowed_utd_keys.contains(&key.as_str()),
                "unexpected utd.json5 key: {key}"
            );
        }

        let runtime_types_path = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "rawfile",
                "nsh-file-types.json",
            ],
        );
        let runtime_types: Value =
            serde_json::from_str(&fs::read_to_string(&runtime_types_path).unwrap()).unwrap();
        let runtime_utds = runtime_types["utds"].as_array().unwrap();
        assert!(runtime_utds.contains(&json!("general.markdown")));
        assert!(runtime_utds.contains(&json!("com.adobe.pdf")));
        assert!(runtime_utds.contains(&json!("general.video")));
        assert!(runtime_utds.contains(&json!("com.example.reader.nsh_filetype_1")));
        assert_eq!(runtime_types["extensions"], json!(["md", "pdf", "nshnote"]));
        assert_eq!(
            runtime_types["mimeTypes"],
            json!(["video/*", "application/x-nsh-note"])
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_runtime_file_types_manifest_for_content_types_only() {
        let dir = std::env::temp_dir().join(format!(
            "nsh-hm-filetypes-content-types-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();
        let config = AppConfig::from_json(
            &dir.join("app"),
            &json!({
                "name": "PdfOnly",
                "id": "com.example.pdfonly",
                "fileTypes": [
                    { "name": "PDF", "contentTypes": ["com.adobe.pdf"] },
                    { "name": "Images", "contentTypes": ["public.image"] }
                ]
            }),
        )
        .unwrap();
        let out = dir.join("out");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        write(&out, &config, &contents).unwrap();

        let runtime_types_path = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "rawfile",
                "nsh-file-types.json",
            ],
        );
        let runtime_types: Value =
            serde_json::from_str(&fs::read_to_string(&runtime_types_path).unwrap()).unwrap();
        assert_eq!(
            runtime_types["utds"],
            json!(["com.adobe.pdf", "general.image"])
        );
        assert_eq!(runtime_types["extensions"], json!([]));
        assert_eq!(runtime_types["mimeTypes"], json!([]));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_an_app_whose_pages_capture_media_declares_its_permissions() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-web-media-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        fs::create_dir_all(&app_dir).unwrap();

        let render = |json: Value| -> (Value, Option<Value>) {
            let config = AppConfig::from_json(&app_dir, &json).unwrap();
            let (perms, strings, _) = build_permissions_and_strings(
                &config.harmonyos,
                config.web_microphone,
                config.web_camera,
                false,
            );
            (
                serde_json::from_str(&perms).unwrap(),
                strings.map(|s| serde_json::from_str(&s).unwrap()),
            )
        };

        // Not declared: neither MICROPHONE nor CAMERA nor any entry permission string is emitted.
        for json in [
            json!({}),
            json!({ "capabilities": { "webview": { "hosts": ["*"] } } }),
        ] {
            let (perms, strings) = render(json);
            let list = perms.as_array().unwrap();
            assert!(
                !list
                    .iter()
                    .any(|p| p["name"] == "ohos.permission.MICROPHONE")
            );
            assert!(!list.iter().any(|p| p["name"] == "ohos.permission.CAMERA"));
            assert!(strings.is_none(), "expected no entry strings: {strings:?}");
        }

        // Only microphone declared via webview media: emits only `nsh_perm_microphone`.
        let (perms, strings) = render(json!({
            "capabilities": { "webview": { "hosts": ["*"], "media": ["microphone"] } }
        }));
        let list = perms.as_array().unwrap();
        let mic = list
            .iter()
            .find(|p| p["name"] == "ohos.permission.MICROPHONE")
            .unwrap();
        assert_eq!(mic["reason"], "$string:nsh_perm_microphone");
        assert_eq!(mic["usedScene"]["when"], "inuse");
        assert_eq!(mic["usedScene"]["abilities"], json!(["EntryAbility"]));
        assert!(!list.iter().any(|p| p["name"] == "ohos.permission.CAMERA"));
        let mic_strings = strings.unwrap();
        assert_eq!(mic_strings.as_array().unwrap().len(), 1);
        assert!(mic_strings.as_array().unwrap().iter().any(|s| {
            s["name"] == "nsh_perm_microphone"
                && s["value"] == "The app's web pages use the microphone."
        }));

        // Speech crate referencing `$string:nsh_microphone_reason` emits it on demand.
        let mut speech_meta = HarmonyMeta::default();
        speech_meta.permissions.push(Permission {
            name: "ohos.permission.MICROPHONE".to_owned(),
            reason: Some("$string:nsh_microphone_reason".to_owned()),
            localized_reasons: BTreeMap::new(),
            used_scene: Some(UsedScene {
                abilities: vec!["EntryAbility".to_owned()],
                when: "inuse".to_owned(),
            }),
        });
        let (_, speech_strings_raw, _) =
            build_permissions_and_strings(&speech_meta, false, false, false);
        let speech_strings: Value = serde_json::from_str(&speech_strings_raw.unwrap()).unwrap();
        assert_eq!(
            speech_strings,
            json!([{
                "name": "nsh_microphone_reason",
                "value": "Recognize speech in the Native Shell app."
            }])
        );

        // Location crate referencing `$string:nsh_location_reason` emits it on demand.
        let mut location_meta = HarmonyMeta::default();
        for name in [
            "ohos.permission.APPROXIMATELY_LOCATION",
            "ohos.permission.LOCATION",
        ] {
            location_meta.permissions.push(Permission {
                name: name.to_owned(),
                reason: Some("$string:nsh_location_reason".to_owned()),
                localized_reasons: BTreeMap::new(),
                used_scene: Some(UsedScene {
                    abilities: vec!["EntryAbility".to_owned()],
                    when: "inuse".to_owned(),
                }),
            });
        }
        let (_, location_strings_raw, _) =
            build_permissions_and_strings(&location_meta, false, false, false);
        let location_strings: Value = serde_json::from_str(&location_strings_raw.unwrap()).unwrap();
        assert_eq!(
            location_strings,
            json!([{
                "name": "nsh_location_reason",
                "value": "The app shows where you are."
            }])
        );

        // Both microphone and camera declared, with custom camera reason in `harmonyos.permissions`.
        let (perms, strings) = render(json!({
            "capabilities": { "webview": { "hosts": ["*"], "media": ["microphone", "camera"] } },
            "harmonyos": {
                "permissions": [
                    { "name": "CAMERA", "reason": "Video call camera.", "when": "always" }
                ]
            }
        }));
        let list = perms.as_array().unwrap();
        let cam = list
            .iter()
            .find(|p| p["name"] == "ohos.permission.CAMERA")
            .unwrap();
        assert_eq!(cam["reason"], "$string:nsh_perm_camera");
        assert_eq!(cam["usedScene"]["when"], "always");
        let both_strings = strings.unwrap();
        assert!(
            both_strings
                .as_array()
                .unwrap()
                .iter()
                .any(|s| { s["name"] == "nsh_perm_camera" && s["value"] == "Video call camera." })
        );
        assert!(
            !both_strings
                .as_array()
                .unwrap()
                .iter()
                .any(|s| s["name"] == "nsh_microphone_reason")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn generates_hms_default_for_harmonyos_and_external_or_unsupported_providers_for_openharmony() {
        let dir =
            std::env::temp_dir().join(format!("nsh-hm-platform-providers-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_root = dir.join("app");
        let build = dir.join("build");
        let library = dir.join("libnsh_platform_harmonyos.so");
        let har_dir = app_root.join("ohos-provider");
        fs::create_dir_all(&har_dir).unwrap();
        fs::write(
            har_dir.join("oh-package.json5"),
            r#"{ "name": "@acme/ohos-provider", "version": "1.0.0", "main": "index.ets" }"#,
        )
        .unwrap();
        fs::write(har_dir.join("index.ets"), "export default {};\n").unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(&library, b"so").unwrap();

        let bare_config = AppConfig::from_json(
            &app_root,
            &json!({ "name": "ProviderTest", "id": "com.example.providertest" }),
        )
        .unwrap();

        // 1. OpenHarmony without external providers: no @hms.* imports anywhere,
        //    DefaultPlatformProviders leaves Unsupported*Provider active.
        let ohos_bare = dir.join("out-ohos-bare");
        write(
            &ohos_bare,
            &bare_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    system_quit: false,
                    ..HostFeatures::all()
                },
            },
        )
        .unwrap();
        let ohos_ets = join_all(&ohos_bare, ["nsh", "src", "main", "ets"]);
        for path in collect_ets_files(&ohos_ets) {
            let text = fs::read_to_string(&path).unwrap();
            assert!(
                !text.contains("@hms."),
                "{} should not reference @hms.* when targeting OpenHarmony",
                path.display()
            );
        }
        let ohos_providers_ets =
            fs::read_to_string(ohos_ets.join("providers/PlatformProviders.ets")).unwrap();
        assert!(ohos_providers_ets.contains("new UnsupportedShareProvider()"));
        assert!(ohos_providers_ets.contains("new UnsupportedTrashProvider()"));
        assert!(ohos_providers_ets.contains("new UnsupportedSpeechProvider()"));
        assert!(ohos_providers_ets.contains("new UnsupportedTrayProvider()"));
        assert!(ohos_providers_ets.contains("new UnsupportedPushProvider()"));
        assert!(!ohos_ets.join("providers/HmsPushProvider.ets").exists());
        assert!(
            fs::read_to_string(ohos_ets.join("providers/PlatformProviderTypes.ets"))
                .unwrap()
                .contains("is not supported on OpenHarmony")
        );
        let bare_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &ohos_bare,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(bare_module["module"].get("srcEntry").is_none());
        assert!(
            !join_all(
                &ohos_bare,
                [
                    "entry",
                    "src",
                    "main",
                    "ets",
                    "entryabilitystage",
                    "EntryAbilityStage.ets"
                ]
            )
            .exists()
        );

        // 2. Referencing an ohpm package in `providers` without `harmonyos.dependencies` fails early.
        let missing_dep_config = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "ProviderTest",
                "id": "com.example.providertest",
                "harmonyos": {
                    "providers": {
                        "speech": "@acme/missing-speech#speechProvider"
                    }
                }
            }),
        )
        .unwrap();
        let err = write(
            &dir.join("out-missing"),
            &missing_dep_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::all(),
            },
        )
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("harmonyos.providers.speech") && err.contains("@acme/missing-speech"),
            "{err}"
        );

        // 3. OpenHarmony with external HAR/SDK providers (both default and `#named` exports).
        let ext_config = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "ProviderTest",
                "id": "com.example.providertest",
                "harmonyos": {
                    "dependencies": {
                        "@acme/ohos-provider": "file:./ohos-provider"
                    },
                    "provider": "@acme/ohos-provider",
                    "providers": {
                        "trash": "@acme/ohos-provider#customTrash",
                        "speech": "@vendor.ai.speech",
                        "push": "@acme/ohos-provider#customPush"
                    }
                }
            }),
        )
        .unwrap();
        let ohos_ext = dir.join("out-ohos-ext");
        write(
            &ohos_ext,
            &ext_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::all(),
            },
        )
        .unwrap();
        let ext_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &ohos_ext,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            ext_module["module"]["srcEntry"],
            "./ets/entryabilitystage/EntryAbilityStage.ets"
        );
        let stage_path = join_all(
            &ohos_ext,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryabilitystage",
                "EntryAbilityStage.ets",
            ],
        );
        let stage_source = fs::read_to_string(&stage_path).unwrap();
        assert!(
            stage_source.contains("onPrepareTerminationAsync")
                && stage_source.contains("registerPlatformProviders")
        );
        assert!(stage_source.contains("import provider_all from \"@acme/ohos-provider\";"));
        assert!(
            stage_source
                .contains("import { customTrash as provider_trash } from \"@acme/ohos-provider\";")
        );
        assert!(stage_source.contains("import provider_speech from \"@vendor.ai.speech\";"));
        assert!(
            stage_source
                .contains("import { customPush as provider_push } from \"@acme/ohos-provider\";")
        );
        assert!(stage_source.contains("registerPlatformProviders(provider_all);"));
        assert!(stage_source.contains("trash: provider_trash,"));
        assert!(stage_source.contains("speech: provider_speech,"));
        assert!(stage_source.contains("push: provider_push,"));
        let entry_pkg: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&ohos_ext, ["entry", "oh-package.json5"])).unwrap(),
        )
        .unwrap();
        assert!(
            entry_pkg["dependencies"]["@acme/ohos-provider"]
                .as_str()
                .unwrap()
                .starts_with("file:../nshm-deps/")
        );

        // Re-packaging without providers or system_quit cleans up stale `EntryAbilityStage.ets` and `srcEntry`.
        write(
            &ohos_ext,
            &bare_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    system_quit: false,
                    ..HostFeatures::all()
                },
            },
        )
        .unwrap();
        assert!(!stage_path.exists());
        let cleaned_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &ohos_ext,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(cleaned_module["module"].get("srcEntry").is_none());

        // 3b. Custom provider slots are filtered by active HostFeatures (`!host.share` omits `providers.share`).
        let share_speech_config = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "ProviderFilterTest",
                "id": "com.example.providerfilter",
                "harmonyos": {
                    "dependencies": {
                        "@acme/ohos-provider": "file:./ohos-provider"
                    },
                    "providers": {
                        "share": "@acme/ohos-provider#customShare",
                        "speech": "@vendor.ai.speech"
                    }
                }
            }),
        )
        .unwrap();
        let filtered_out = dir.join("out-ohos-filtered");
        write(
            &filtered_out,
            &share_speech_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    share: false,
                    speech: true,
                    system_quit: false,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let filtered_stage = fs::read_to_string(join_all(
            &filtered_out,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryabilitystage",
                "EntryAbilityStage.ets",
            ],
        ))
        .unwrap();
        assert!(!filtered_stage.contains("customShare"), "{filtered_stage}");
        assert!(!filtered_stage.contains("share:"), "{filtered_stage}");
        assert!(
            filtered_stage.contains("speech: provider_speech,"),
            "{filtered_stage}"
        );

        // When all configured provider slots are pruned and system_quit is off,
        // neither EntryAbilityStage.ets nor module.json5 srcEntry is emitted.
        let pruned_all_out = dir.join("out-ohos-pruned-all");
        write(
            &pruned_all_out,
            &share_speech_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::none(),
            },
        )
        .unwrap();
        assert!(
            !join_all(
                &pruned_all_out,
                [
                    "entry",
                    "src",
                    "main",
                    "ets",
                    "entryabilitystage",
                    "EntryAbilityStage.ets",
                ],
            )
            .exists()
        );
        let pruned_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &pruned_all_out,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(pruned_module["module"].get("srcEntry").is_none());

        // 3c. `@hms.*` provider specifiers are rejected on OpenHarmony.
        let hms_spec_config = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "BadHmsProvider",
                "id": "com.example.badhmsprovider",
                "harmonyos": {
                    "providers": {
                        "share": "@hms.collaboration.systemShare"
                    }
                }
            }),
        )
        .unwrap();
        let hms_err = write(
            &dir.join("out-ohos-hms-err"),
            &hms_spec_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::all(),
            },
        )
        .unwrap_err()
        .to_string();
        assert!(
            hms_err.contains("harmonyos.providers.share")
                && hms_err.contains("@hms.collaboration.systemShare")
                && hms_err.contains("openharmony"),
            "{hms_err}"
        );

        // 3d. App unified `provider` registers after crate-provided slots and before app slots.
        let mut mixed = PlatformProviders {
            all: Some("@app/all".to_owned()),
            trash: Some("@crate/trash".to_owned()),
            speech: Some("@app/speech".to_owned()),
            ..Default::default()
        };
        mixed.crate_slots.insert("trash".to_owned());
        let stage = render_entry_ability_stage(&mixed, false).unwrap();
        let crate_idx = stage.find("trash: provider_trash").unwrap();
        let app_all_idx = stage
            .find("registerPlatformProviders(provider_all);")
            .unwrap();
        let app_slot_idx = stage.find("speech: provider_speech").unwrap();
        assert!(
            crate_idx < app_all_idx && app_all_idx < app_slot_idx,
            "unexpected provider registration order:\n{stage}"
        );

        // 4. HarmonyOS default: PlatformProviders.ets wires HMS implementations directly.
        let hmos_out = dir.join("out-hmos");
        write(
            &hmos_out,
            &bare_config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::all(),
            },
        )
        .unwrap();
        let hmos_ets = join_all(&hmos_out, ["nsh", "src", "main", "ets"]);
        let hmos_providers =
            fs::read_to_string(hmos_ets.join("providers/PlatformProviders.ets")).unwrap();
        assert!(hmos_providers.contains("new HmsShareProvider()"));
        assert!(hmos_providers.contains("new HmsTrashProvider()"));
        assert!(hmos_providers.contains("new HmsSpeechProvider()"));
        assert!(hmos_providers.contains("new HmsTrayProvider()"));
        assert!(hmos_providers.contains("new HmsPushProvider()"));
        assert!(!hmos_ets.join("DefaultPlatformProviders.ets").exists());
        assert!(
            fs::read_to_string(hmos_ets.join("providers/HmsShareProvider.ets"))
                .unwrap()
                .contains("@hms.collaboration.systemShare")
        );
        assert!(
            fs::read_to_string(hmos_ets.join("providers/HmsTrashProvider.ets"))
                .unwrap()
                .contains("@hms.filemanagement.fileManagerService")
        );
        assert!(
            fs::read_to_string(hmos_ets.join("providers/HmsSpeechProvider.ets"))
                .unwrap()
                .contains("@hms.ai.speechRecognizer")
        );
        assert!(
            fs::read_to_string(hmos_ets.join("providers/HmsTrayProvider.ets"))
                .unwrap()
                .contains("@hms.pcService.statusBarManager")
        );
        assert!(
            fs::read_to_string(hmos_ets.join("providers/HmsPushProvider.ets"))
                .unwrap()
                .contains("@hms.core.push.pushService")
        );
        assert!(hmos_ets.join("features/NativePush.ets").exists());
        let hmos_entry_ability = fs::read_to_string(join_all(
            &hmos_out,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryability",
                "EntryAbility.ets",
            ],
        ))
        .unwrap();
        assert!(
            hmos_entry_ability.contains("onPushAbilityCreate(this);"),
            "{hmos_entry_ability}"
        );
        assert!(
            !hmos_entry_ability.contains("onPushAbilityDestroy"),
            "{hmos_entry_ability}"
        );
        let hmos_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &hmos_out,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        let skills = hmos_module["module"]["abilities"][0]["skills"]
            .as_array()
            .unwrap();
        assert!(
            skills.iter().any(|skill| {
                skill["actions"]
                    .as_array()
                    .is_some_and(|actions| actions.iter().any(|a| a == "action.ohos.push.listener"))
            }),
            "{skills:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_updater_asset_platform_icon_sanitized_id_and_launch_colors() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-cli-parity-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("my-music-2");
        let assets_dir = app_dir.join("assets");
        fs::create_dir_all(&assets_dir).unwrap();
        fs::write(assets_dir.join("hm-icon.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(assets_dir.join("default-icon.png"), b"\x89PNG\r\n\x1a\ndef").unwrap();
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "export default 1;").unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();

        // Invalid custom updater URL without publicKey fails validation.
        let bad_updater = AppConfig::from_json(
            &app_dir,
            &json!({
                "updater": {
                    "url": "https://updates.example.com/latest.json"
                }
            }),
        );
        assert!(bad_updater.is_err());

        // Hyphenated dir fallback bundleName + platform icon object + GitHub updater + dark appearance.
        let dark_config = AppConfig::from_json(
            &app_dir,
            &json!({
                "version": "1.4.2",
                "build": 9,
                "appearance": "dark",
                "icon": {
                    "harmonyos": "assets/hm-icon.png",
                    "default": "assets/default-icon.png"
                },
                "updater": {
                    "github": "acme/my-music"
                }
            }),
        )
        .unwrap();
        assert_eq!(dark_config.id, "com.example.my_music_2");
        assert_eq!(
            dark_config.icon,
            Some(AppIcon::Single(assets_dir.join("hm-icon.png")))
        );

        let fallback_icon_cfg = AppConfig::from_json(
            &dir.join("2048-game"),
            &json!({
                "icon": {
                    "ios": "assets/ios.png",
                    "default": "assets/default-icon.png"
                }
            }),
        )
        .unwrap();
        assert_eq!(fallback_icon_cfg.id, "com.example.app_2048_game");
        assert_eq!(
            fallback_icon_cfg.icon,
            Some(AppIcon::Single(
                dir.join("2048-game")
                    .join("assets")
                    .join("default-icon.png")
            ))
        );

        let out = dir.join("out");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: false,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        write(&out, &dark_config, &contents).unwrap();

        let updater_bytes = fs::read(join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "rawfile",
                "assets",
                "nsh-updater.json",
            ],
        ))
        .unwrap();
        let parsed_updater = nsh_updater::Config::parse(&updater_bytes).unwrap();
        assert_eq!(parsed_updater.id, "com.example.my_music_2");
        assert_eq!(parsed_updater.version, "1.4.2");
        assert_eq!(parsed_updater.build, Some(9));
        assert_eq!(parsed_updater.github.as_deref(), Some("acme/my-music"));

        let base_color: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "base",
                    "element",
                    "color.json",
                ],
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(base_color["color"][0]["value"], "#000000");
        assert!(
            join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "dark",
                    "element",
                    "color.json"
                ]
            )
            .is_file()
        );

        // Switching to appearance: "light" sets base to #ffffff and removes stale dark/color.json.
        let light_config = AppConfig::from_json(
            &app_dir,
            &json!({
                "appearance": "light"
            }),
        )
        .unwrap();
        write(&out, &light_config, &contents).unwrap();
        let light_base: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "base",
                    "element",
                    "color.json",
                ],
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(light_base["color"][0]["value"], "#ffffff");
        assert!(
            !join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "dark",
                    "element",
                    "color.json"
                ]
            )
            .exists()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stages_harmonyos_layered_and_platform_icons_from_nsh_json() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-icons-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let assets = app_dir.join("assets");
        let build = dir.join("build");
        fs::create_dir_all(&assets).unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "export default 1;").unwrap();
        let library = dir.join("lib.so");
        fs::write(&library, b"\x7fELF").unwrap();

        // Write 3 test PNGs:
        // 1. opaque.png (32x32 full-bleed coral red, alpha=255 at all corners)
        let opaque_img = image::RgbaImage::from_pixel(32, 32, image::Rgba([242, 71, 65, 255]));
        opaque_img.save(assets.join("opaque.png")).unwrap();
        // 2. squircle.png (32x32 with transparent corners and opaque center)
        let mut squircle_img = image::RgbaImage::from_pixel(32, 32, image::Rgba([0, 0, 0, 0]));
        for y in 4..28 {
            for x in 4..28 {
                squircle_img.put_pixel(x, y, image::Rgba([242, 71, 65, 255]));
            }
        }
        squircle_img.save(assets.join("squircle.png")).unwrap();
        // 3. fg.png (32x32 transparent with white center glyph)
        let mut fg_img = image::RgbaImage::from_pixel(32, 32, image::Rgba([0, 0, 0, 0]));
        for y in 10..22 {
            for x in 10..22 {
                fg_img.put_pixel(x, y, image::Rgba([255, 255, 255, 255]));
            }
        }
        fg_img.save(assets.join("fg.png")).unwrap();

        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::all(),
        };
        let out = dir.join("project");
        let media = join_all(&out, ["AppScope", "resources", "base", "media"]);

        // Mode A: Per-platform object without `harmonyos` or `default` -> `icon: None` (`app_icon.svg`).
        let no_hmos = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Music",
                "id": "com.example.music",
                "icon": { "macos": "assets/squircle.png" }
            }),
        )
        .unwrap();
        assert_eq!(no_hmos.icon, None);
        write(&out, &no_hmos, &contents).unwrap();
        assert!(media.join("app_icon.svg").is_file());
        assert!(!media.join("layered_image.json").exists());

        // Mode B: Transparent-corner single PNG (`icon.harmonyos` string) -> flat `$media:app_icon`.
        let transparent_cfg = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Music",
                "id": "com.example.music",
                "icon": { "harmonyos": "assets/squircle.png" }
            }),
        )
        .unwrap();
        write(&out, &transparent_cfg, &contents).unwrap();
        assert!(media.join("app_icon.png").is_file());
        assert!(!media.join("app_icon.svg").exists());
        assert!(!media.join("layered_image.json").exists());
        let app_json: Value =
            serde_json::from_str(&fs::read_to_string(out.join("AppScope/app.json5")).unwrap())
                .unwrap();
        assert_eq!(app_json["app"]["icon"], "$media:app_icon");

        // Mode C: Full-bleed opaque single PNG (`icon.default` fallback) -> automatic `$media:layered_image`.
        let opaque_cfg = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Music",
                "id": "com.example.music",
                "icon": { "macos": "assets/squircle.png", "default": "assets/opaque.png" }
            }),
        )
        .unwrap();
        write(&out, &opaque_cfg, &contents).unwrap();
        assert!(media.join("app_icon.png").is_file());
        assert!(media.join("app_icon_background.png").is_file());
        assert!(media.join("app_icon_foreground.png").is_file());
        assert!(!media.join("app_icon.svg").exists());
        let layered: Value =
            serde_json::from_str(&fs::read_to_string(media.join("layered_image.json")).unwrap())
                .unwrap();
        assert_eq!(
            layered["layered-image"]["background"],
            "$media:app_icon_background"
        );
        assert_eq!(
            layered["layered-image"]["foreground"],
            "$media:app_icon_foreground"
        );
        let app_json: Value =
            serde_json::from_str(&fs::read_to_string(out.join("AppScope/app.json5")).unwrap())
                .unwrap();
        assert_eq!(app_json["app"]["icon"], "$media:layered_image");
        let mod_json: Value = serde_json::from_str(
            &fs::read_to_string(out.join("entry/src/main/module.json5")).unwrap(),
        )
        .unwrap();
        assert_eq!(
            mod_json["module"]["abilities"][0]["icon"],
            "$media:layered_image"
        );
        assert_eq!(
            mod_json["module"]["abilities"][0]["startWindowIcon"],
            "$media:app_icon"
        );

        // Mode D: Explicit `{ foreground, background }` layered icon with `#RRGGBB` hex background
        // and PNG background, compositing `app_icon.png` for `startWindowIcon`.
        for bg_val in [json!("#1a2b3c"), json!("assets/opaque.png")] {
            let layered_cfg = AppConfig::from_json(
                &app_dir,
                &json!({
                    "name": "Music",
                    "id": "com.example.music",
                    "icon": {
                        "harmonyos": {
                            "foreground": "assets/fg.png",
                            "background": bg_val,
                        }
                    }
                }),
            )
            .unwrap();
            write(&out, &layered_cfg, &contents).unwrap();
            let composited = image::open(media.join("app_icon.png"))
                .unwrap()
                .into_rgba8();
            // Center pixel has white foreground glyph; corner pixel has opaque background.
            assert_eq!(composited.get_pixel(16, 16).0, [255, 255, 255, 255]);
            assert_eq!(composited.get_pixel(0, 0).0[3], 255);
            assert_ne!(composited.get_pixel(0, 0).0, [255, 255, 255, 255]);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    fn collect_ets_files(root: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir(root) else {
            return out;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(collect_ets_files(&path));
            } else if path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| matches!(e, "ets" | "ts"))
            {
                out.push(path);
            }
        }
        out
    }

    #[test]
    fn prunes_unused_arkts_capabilities_and_refreshes_on_repackage() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-prune-ets-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let build = dir.join("build");
        let out = dir.join("out");
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(&library, b"so").unwrap();

        let config = AppConfig::from_json(
            &app_dir,
            &json!({ "name": "Counter", "id": "com.example.counter" }),
        )
        .unwrap();

        // 1. Package with editor + clipboard enabled first.
        let with_editor = HostFeatures {
            editors: true,
            clipboard: true,
            ..HostFeatures::none()
        };
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: with_editor,
            },
        )
        .unwrap();
        let nsh_ets = join_all(&out, ["nsh", "src", "main", "ets"]);
        assert!(
            fs::read_to_string(nsh_ets.join("features/NativeClipboard.ets"))
                .unwrap()
                .contains("@ohos.pasteboard")
        );
        let editors_src = fs::read_to_string(nsh_ets.join("features/NativeEditors.ets")).unwrap();
        assert!(editors_src.contains("PasteButton"));
        assert!(editors_src.contains("TextInput("));
        assert!(!nsh_ets.join("features/NativeWebViews.ets").exists());
        assert!(!nsh_ets.join("features/NativeSpeech.ets").exists());
        assert!(!nsh_ets.join("features/NativeLocation.ets").exists());
        assert!(!nsh_ets.join("features/NativeCamera.ets").exists());
        assert!(!nsh_ets.join("features/NativePhotos.ets").exists());
        assert!(!nsh_ets.join("features/NativePush.ets").exists());
        assert!(!nsh_ets.join("features/NativeNotifications.ets").exists());
        assert!(!nsh_ets.join("features/NativePicker.ets").exists());
        assert!(!nsh_ets.join("features/NativeShare.ets").exists());
        assert!(!nsh_ets.join("features/NativeTray.ets").exists());
        assert!(!nsh_ets.join("providers/HmsPushProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsShareProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsSpeechProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsTrashProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsTrayProvider.ets").exists());

        // 2. Re-package into the SAME output directory with all optional capabilities off.
        //    `nsh/` must be refreshed completely so unused optional `.ets` files are gone.
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::none(),
            },
        )
        .unwrap();

        assert!(!nsh_ets.join("features").exists());
        for omitted in [
            "providers/HmsPushProvider.ets",
            "providers/HmsShareProvider.ets",
            "providers/HmsSpeechProvider.ets",
            "providers/HmsTrashProvider.ets",
            "providers/HmsTrayProvider.ets",
            "DefaultPlatformProviders.ets",
        ] {
            assert!(
                !nsh_ets.join(omitted).exists(),
                "{omitted} should not be emitted when all optional capabilities are disabled"
            );
        }

        let forbidden = [
            "@ohos.pasteboard",
            "PasteButton",
            "@ohos.web.webview",
            "WebviewController",
            "initializeWebEngine",
            "ohos.permission.MICROPHONE",
            "ohos.permission.CAMERA",
            "ohos.permission.APPROXIMATELY_LOCATION",
            "ohos.permission.LOCATION",
            "SystemCapability.Location.Location.Core",
            "@ohos.geoLocationManager",
            "ohos.permission.READ_IMAGEVIDEO",
            "@ohos.multimedia.audio",
            "@ohos.multimedia.cameraPicker",
            "SystemCapability.Multimedia.Camera.Core",
            "@ohos.notificationManager",
            "@kit.MediaLibraryKit",
            "photoAccessHelper",
            "NativePhotos",
            "DocumentViewPicker",
            "@hms.",
            "initDefaultPlatformProviders",
        ];
        for dir_to_scan in [
            nsh_ets.clone(),
            join_all(&out, ["entry", "src", "main", "ets"]),
        ] {
            for path in collect_ets_files(&dir_to_scan) {
                let text = fs::read_to_string(&path).unwrap();
                for needle in forbidden {
                    assert!(
                        !text.contains(needle),
                        "{} must not contain `{needle}` when all optional host capabilities are pruned",
                        path.display()
                    );
                }
            }
        }
        let pruned_index = fs::read_to_string(join_all(
            &out,
            ["entry", "src", "main", "ets", "pages", "Index.ets"],
        ))
        .unwrap();
        assert!(!pruned_index.contains("prepareWebEngine"), "{pruned_index}");
        let pruned_entry_ability = fs::read_to_string(join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryability",
                "EntryAbility.ets",
            ],
        ))
        .unwrap();
        assert!(
            !pruned_entry_ability.contains("onPushAbilityCreate"),
            "{pruned_entry_ability}"
        );
        assert!(
            !pruned_entry_ability.contains("onPushAbilityDestroy"),
            "{pruned_entry_ability}"
        );
        let pruned_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let pruned_skills = pruned_module["module"]["abilities"][0]["skills"]
            .as_array()
            .unwrap();
        assert!(
            !pruned_skills.iter().any(|skill| {
                skill["actions"]
                    .as_array()
                    .is_some_and(|actions| actions.iter().any(|a| a == "action.ohos.push.listener"))
            }),
            "{pruned_skills:?}"
        );
        let pruned_providers =
            fs::read_to_string(nsh_ets.join("providers/PlatformProviders.ets")).unwrap();
        assert!(pruned_providers.contains("new UnsupportedShareProvider()"));
        assert!(pruned_providers.contains("new UnsupportedPushProvider()"));
        assert!(!pruned_providers.contains("HmsShareProvider"));
        assert!(!pruned_providers.contains("HmsPushProvider"));
        let entry_strings_path = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "base",
                "element",
                "string.json",
            ],
        );
        assert!(
            !entry_strings_path.exists(),
            "minimal app should not emit entry/src/main/resources/base/element/string.json"
        );

        // Packaging with a permission reason creates entry string.json, and re-packaging
        // without it removes the stale file.
        let with_cam = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Counter",
                "id": "com.example.counter",
                "harmonyos": {
                    "permissions": [{ "name": "CAMERA", "reason": "Take photos." }]
                }
            }),
        )
        .unwrap();
        write(
            &out,
            &with_cam,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::none(),
            },
        )
        .unwrap();
        let cam_strings = fs::read_to_string(&entry_strings_path).unwrap();
        assert!(cam_strings.contains("nsh_perm_camera"));
        assert!(!cam_strings.contains("nsh_microphone_reason"));
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::none(),
            },
        )
        .unwrap();
        assert!(!entry_strings_path.exists());

        // 3. Selective HMS provider: only `share` enabled emits only `HmsShareProvider.ets` + `NativeShare.ets`.
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    share: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        assert!(nsh_ets.join("features/NativeShare.ets").exists());
        assert!(nsh_ets.join("providers/HmsShareProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsTrashProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsSpeechProvider.ets").exists());
        assert!(!nsh_ets.join("providers/HmsTrayProvider.ets").exists());
        let providers =
            fs::read_to_string(nsh_ets.join("providers/PlatformProviders.ets")).unwrap();
        assert!(providers.contains("new HmsShareProvider()"));
        assert!(providers.contains("new UnsupportedTrashProvider()"));
        assert!(providers.contains("new UnsupportedSpeechProvider()"));
        assert!(providers.contains("new UnsupportedTrayProvider()"));
        assert!(providers.contains("new UnsupportedPushProvider()"));
        assert!(!nsh_ets.join("providers/HmsPushProvider.ets").exists());
        assert!(!nsh_ets.join("features/NativePush.ets").exists());

        // 4. Selective `location` capability emits `NativeLocation.ets` with zero HMS imports.
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    location: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let loc_ets = fs::read_to_string(nsh_ets.join("features/NativeLocation.ets")).unwrap();
        assert!(loc_ets.contains("ohos.permission.APPROXIMATELY_LOCATION"));
        assert!(loc_ets.contains("ohos.permission.LOCATION"));
        assert!(loc_ets.contains("SystemCapability.Location.Location.Core"));
        assert!(loc_ets.contains("@ohos.geoLocationManager"));
        assert!(!loc_ets.contains("@hms."));
        let features_ets = fs::read_to_string(nsh_ets.join("core/NshFeatures.ets")).unwrap();
        assert!(features_ets.contains("new NativeLocation(context)"));
        assert!(!nsh_ets.join("features/NativeSpeech.ets").exists());

        // 5. Camera capability emits `NativeCamera.ets` without any HMS provider.
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    camera: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let native_camera = fs::read_to_string(nsh_ets.join("features/NativeCamera.ets")).unwrap();
        assert!(native_camera.contains("@ohos.multimedia.cameraPicker"));
        assert!(!native_camera.contains("@hms."));
        let features_src = fs::read_to_string(nsh_ets.join("core/NshFeatures.ets")).unwrap();
        assert!(features_src.contains("return new NativeCamera(context);"));
        assert!(features_src.contains("return isNativeCameraPickerAvailable();"));

        let _ = fs::remove_dir_all(&dir);
    }

    fn test_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nsh-hm-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn minimal_test_config(app_dir: &Path) -> AppConfig {
        AppConfig::from_json(
            app_dir,
            &json!({ "name": "Counter", "id": "com.example.counter" }),
        )
        .unwrap()
    }

    #[test]
    fn repackaging_removes_dropped_ability_sources_while_preserving_user_ets() {
        let dir = test_temp_dir("managed-ability-sources");
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "console.log('hi');").unwrap();
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::write(&library, b"elf").unwrap();

        let src_dir = dir.join("src");
        fs::create_dir_all(&src_dir).unwrap();
        let echo_src = src_dir.join("EchoAbility.ets");
        let other_src = src_dir.join("OtherAbility.ets");
        fs::write(&echo_src, "export default class EchoAbility {}\n").unwrap();
        fs::write(&other_src, "export default class OtherAbility {}\n").unwrap();

        let out = dir.join("out");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::none(),
        };

        // 1. Stage two managed ability sources.
        let mut config = minimal_test_config(&dir);
        config.harmonyos.ability_sources = BTreeMap::from([
            ("ets/echo/EchoAbility.ets".to_owned(), echo_src),
            ("ets/other/OtherAbility.ets".to_owned(), other_src),
        ]);
        write(&out, &config, &contents).unwrap();
        let ets_dir = join_all(&out, ["entry", "src", "main", "ets"]);
        assert!(ets_dir.join("echo/EchoAbility.ets").is_file());
        assert!(ets_dir.join("other/OtherAbility.ets").is_file());
        assert!(out.join(MANAGED_MANIFEST).is_file());

        // Simulate user-authored ArkTS files inside both a shared dir and a custom dir.
        let shared_user_ets = ets_dir.join("echo/UserHelper.ets");
        let custom_user_ets = ets_dir.join("custom/UserPage.ets");
        write_file(&shared_user_ets, b"export const helper = 1;\n").unwrap();
        write_file(&custom_user_ets, b"export struct UserPage {}\n").unwrap();

        // 2. Remove EchoAbility while keeping OtherAbility.
        config
            .harmonyos
            .ability_sources
            .remove("ets/echo/EchoAbility.ets");
        write(&out, &config, &contents).unwrap();
        assert!(!ets_dir.join("echo/EchoAbility.ets").exists());
        assert!(shared_user_ets.is_file());
        assert!(custom_user_ets.is_file());
        assert!(ets_dir.join("other/OtherAbility.ets").is_file());

        // 3. Remove OtherAbility too: its now-empty directory and `.nsh-managed.json` are pruned.
        config.harmonyos.ability_sources.clear();
        write(&out, &config, &contents).unwrap();
        assert!(!ets_dir.join("other/OtherAbility.ets").exists());
        assert!(!ets_dir.join("other").exists());
        assert!(ets_dir.is_dir());
        assert!(shared_user_ets.is_file());
        assert!(custom_user_ets.is_file());
        assert!(!out.join(MANAGED_MANIFEST).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn repackaging_prunes_removed_ohpm_deps_while_preserving_user_lock_and_modules() {
        let dir = test_temp_dir("managed-ohpm-cleanup");
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "console.log('hi');").unwrap();
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::write(&library, b"elf").unwrap();

        let local_har = dir.join("local-kit");
        fs::create_dir_all(&local_har).unwrap();
        fs::write(
            local_har.join("oh-package.json5"),
            r#"{"name":"@acme/kit","version":"1.0.0","main":"index.ets"}"#,
        )
        .unwrap();
        fs::write(local_har.join("index.ets"), "export const kit = 1;\n").unwrap();

        let out = dir.join("out");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::none(),
        };

        // 1. Package with one local HAR dep and one registry dep.
        let mut config = minimal_test_config(&dir);
        config.harmonyos.dependencies = BTreeMap::from([
            ("@acme/kit".to_owned(), OhpmDep::LocalPath(local_har)),
            (
                "@acme/reg".to_owned(),
                OhpmDep::Version("^1.2.0".to_owned()),
            ),
        ]);
        write(&out, &config, &contents).unwrap();
        let entry_pkg = fs::read_to_string(join_all(&out, ["entry", "oh-package.json5"])).unwrap();
        let entry_json: Value = json5::from_str(&entry_pkg).unwrap();
        let staged_rel = entry_json["dependencies"]["@acme/kit"]
            .as_str()
            .unwrap()
            .strip_prefix("file:")
            .unwrap()
            .to_owned();

        // Simulate `ohpm install` state plus an unmanaged user dependency `@biz/custom`.
        let oh_modules = join_all(&out, ["entry", "oh_modules"]);
        write_file(
            &join_all(&oh_modules, ["@acme", "reg", "index.ets"]),
            b"export const reg = 1;\n",
        )
        .unwrap();
        write_file(
            &join_all(&oh_modules, ["@biz", "custom", "index.ets"]),
            b"export const custom = 1;\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            fs::create_dir_all(oh_modules.join("@acme")).unwrap();
            std::os::unix::fs::symlink(
                join_relative(out.join("entry"), &staged_rel),
                join_all(&oh_modules, ["@acme", "kit"]),
            )
            .unwrap();
        }
        #[cfg(not(unix))]
        write_file(
            &join_all(&oh_modules, ["@acme", "kit", "index.ets"]),
            b"export const kit = 1;\n",
        )
        .unwrap();

        let lock_path = join_all(&out, ["entry", "oh-package-lock.json5"]);
        let kit_key = format!("@acme/kit@{staged_rel}");
        let lock_json = json!({
            "lockfileVersion": 3,
            "specifiers": {
                "@nsh/harmonyos@../nsh": "@nsh/harmonyos@../nsh",
                &kit_key: &kit_key,
                "@acme/reg@^1.2.0": "@acme/reg@1.2.3",
                "@biz/custom@^2.0.0": "@biz/custom@2.0.1"
            },
            "packages": {
                "@nsh/harmonyos@../nsh": {
                    "name": "@nsh/harmonyos",
                    "version": "1.0.0",
                    "resolved": "../nsh",
                    "registryType": "local"
                },
                &kit_key: {
                    "name": "@acme/kit",
                    "version": "1.0.0",
                    "resolved": staged_rel,
                    "registryType": "local"
                },
                "@acme/reg@1.2.3": {
                    "name": "@acme/reg",
                    "version": "1.2.3",
                    "registryType": "ohpm"
                },
                "@biz/custom@2.0.1": {
                    "name": "@biz/custom",
                    "version": "2.0.1",
                    "registryType": "ohpm"
                }
            }
        });
        write_file(
            &lock_path,
            serde_json::to_string_pretty(&lock_json).unwrap().as_bytes(),
        )
        .unwrap();

        // 2. Remove both NSH-managed ohpm dependencies and repackage.
        config.harmonyos.dependencies.clear();
        write(&out, &config, &contents).unwrap();
        assert!(!out.join("nshm-deps").exists());
        assert!(fs::symlink_metadata(join_all(&oh_modules, ["@acme", "kit"])).is_err());
        assert!(!join_all(&oh_modules, ["@acme", "reg"]).exists());
        assert!(!oh_modules.join("@acme").exists());
        assert!(join_all(&oh_modules, ["@biz", "custom", "index.ets"]).is_file());
        assert!(!out.join(MANAGED_MANIFEST).exists());

        let updated_lock: Value =
            json5::from_str(&fs::read_to_string(&lock_path).unwrap()).unwrap();
        let specifiers = updated_lock["specifiers"].as_object().unwrap();
        let packages = updated_lock["packages"].as_object().unwrap();
        assert!(!specifiers.contains_key(&kit_key));
        assert!(!specifiers.contains_key("@acme/reg@^1.2.0"));
        assert!(specifiers.contains_key("@nsh/harmonyos@../nsh"));
        assert!(specifiers.contains_key("@biz/custom@^2.0.0"));
        assert!(!packages.contains_key(&kit_key));
        assert!(!packages.contains_key("@acme/reg@1.2.3"));
        assert!(packages.contains_key("@nsh/harmonyos@../nsh"));
        assert!(packages.contains_key("@biz/custom@2.0.1"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn repackaging_prunes_dangling_nshm_deps_without_prior_managed_manifest() {
        let dir = test_temp_dir("legacy-nshm-deps-cleanup");
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "console.log('hi');").unwrap();
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::write(&library, b"elf").unwrap();

        let out = dir.join("out");
        let legacy_dep = join_all(&out, ["nshm-deps", "legacy-deadbeef"]);
        write_file(&legacy_dep.join("index.ets"), b"export const old = 1;\n").unwrap();
        let oh_modules = join_all(&out, ["entry", "oh_modules"]);
        write_file(
            &join_all(&oh_modules, ["@biz", "custom", "index.ets"]),
            b"export const custom = 1;\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            fs::create_dir_all(oh_modules.join("@legacy")).unwrap();
            std::os::unix::fs::symlink(
                "../../../nshm-deps/legacy-deadbeef",
                join_all(&oh_modules, ["@legacy", "har"]),
            )
            .unwrap();
        }
        let lock_path = join_all(&out, ["entry", "oh-package-lock.json5"]);
        let lock_json = json!({
            "lockfileVersion": 3,
            "specifiers": {
                "@legacy/har@../nshm-deps/legacy-deadbeef": "@legacy/har@../nshm-deps/legacy-deadbeef",
                "@biz/custom@^1.0.0": "@biz/custom@1.0.0"
            },
            "packages": {
                "@legacy/har@../nshm-deps/legacy-deadbeef": {
                    "name": "@legacy/har",
                    "version": "1.0.0",
                    "resolved": "../nshm-deps/legacy-deadbeef",
                    "registryType": "local"
                },
                "@biz/custom@1.0.0": {
                    "name": "@biz/custom",
                    "version": "1.0.0",
                    "registryType": "ohpm"
                }
            }
        });
        write_file(
            &lock_path,
            serde_json::to_string_pretty(&lock_json).unwrap().as_bytes(),
        )
        .unwrap();

        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::none(),
        };
        write(&out, &minimal_test_config(&dir), &contents).unwrap();

        #[cfg(unix)]
        {
            assert!(fs::symlink_metadata(join_all(&oh_modules, ["@legacy", "har"])).is_err());
            assert!(!oh_modules.join("@legacy").exists());
        }
        assert!(join_all(&oh_modules, ["@biz", "custom", "index.ets"]).is_file());
        let updated_lock: Value =
            json5::from_str(&fs::read_to_string(&lock_path).unwrap()).unwrap();
        assert!(
            !updated_lock["specifiers"]
                .as_object()
                .unwrap()
                .contains_key("@legacy/har@../nshm-deps/legacy-deadbeef")
        );
        assert!(
            !updated_lock["packages"]
                .as_object()
                .unwrap()
                .contains_key("@legacy/har@../nshm-deps/legacy-deadbeef")
        );
        assert!(
            updated_lock["packages"]
                .as_object()
                .unwrap()
                .contains_key("@biz/custom@1.0.0")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_ability_source_fails_before_cleaning_previous_project() {
        let dir = test_temp_dir("missing-ability-source-atomic");
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "console.log('hi');").unwrap();
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::write(&library, b"elf").unwrap();

        let echo_src = dir.join("EchoAbility.ets");
        fs::write(&echo_src, "export default class EchoAbility {}\n").unwrap();
        let out = dir.join("out");
        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::none(),
        };
        let mut config = minimal_test_config(&dir);
        config.harmonyos.ability_sources =
            BTreeMap::from([("ets/echo/EchoAbility.ets".to_owned(), echo_src)]);
        write(&out, &config, &contents).unwrap();
        let existing_ability = join_all(
            &out,
            ["entry", "src", "main", "ets", "echo", "EchoAbility.ets"],
        );
        assert!(existing_ability.is_file());

        // Point to a missing ability source: write() must fail before removing the previous files.
        config.harmonyos.ability_sources = BTreeMap::from([(
            "ets/new/MissingAbility.ets".to_owned(),
            dir.join("does-not-exist.ets"),
        )]);
        let err = write(&out, &config, &contents).unwrap_err();
        assert!(err.to_string().contains("reading ability source"), "{err}");
        assert!(existing_ability.is_file());
        assert!(out.join("nsh").is_dir());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_quit_emits_ability_stage_and_permission_only_when_enabled() {
        let dir = test_temp_dir("system-quit-stage");
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "console.log('hi');").unwrap();
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::write(&library, b"elf").unwrap();
        let config = minimal_test_config(&dir);

        let with_quit = dir.join("with-quit");
        write(
            &with_quit,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    system_quit: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &with_quit,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            module["module"]["srcEntry"],
            "./ets/entryabilitystage/EntryAbilityStage.ets"
        );
        let perms = module["module"]["requestPermissions"].as_array().unwrap();
        assert!(
            perms
                .iter()
                .any(|p| p["name"] == "ohos.permission.PREPARE_APP_TERMINATE")
        );
        let stage = fs::read_to_string(join_all(
            &with_quit,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryabilitystage",
                "EntryAbilityStage.ets",
            ],
        ))
        .unwrap();
        assert!(stage.contains("onPrepareTerminationAsync"));
        assert!(!stage.contains("registerPlatformProviders"));

        let without_quit = dir.join("without-quit");
        write(
            &without_quit,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::none(),
            },
        )
        .unwrap();
        let bare_module: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &without_quit,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(bare_module["module"].get("srcEntry").is_none());
        let bare_perms = bare_module["module"]["requestPermissions"]
            .as_array()
            .unwrap();
        assert!(
            !bare_perms
                .iter()
                .any(|p| p["name"] == "ohos.permission.PREPARE_APP_TERMINATE")
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_and_prunes_per_locale_string_resources() {
        let dir =
            std::env::temp_dir().join(format!("nsh-hm-locale-strings-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let build = dir.join("build");
        let library = dir.join("libnsh_platform_harmonyos.so");
        let out = dir.join("out");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), "console.log('hi');").unwrap();
        fs::write(&library, b"elf").unwrap();

        let localized_config = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "LocaleApp",
                "id": "com.example.localeapp",
                "harmonyos": {
                    "permissions": [
                        {
                            "name": "CAMERA",
                            "reason": {
                                "base": "Take photos.",
                                "zh-CN": "拍摄照片。",
                                "ja": "写真を撮ります。"
                            }
                        },
                        {
                            "name": "MICROPHONE",
                            "reason": "$string:nsh_microphone_reason"
                        }
                    ],
                    "strings": {
                        "zh-CN": {
                            "nsh_microphone_reason": "用于语音输入。"
                        },
                        "en-US": {
                            "nsh_microphone_reason": "Use microphone for speech."
                        }
                    }
                }
            }),
        )
        .unwrap();

        let contents = Contents {
            arch: Arch::Arm64,
            library: &library,
            build: &build,
            release: true,
            runtime_os: RuntimeOs::HarmonyOs,
            min_api: ApiLevel::Api20,
            compile_api: MIN_API,
            host_features: HostFeatures::none(),
        };
        write(&out, &localized_config, &contents).unwrap();

        let res_string = |locale: &str| {
            join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    locale,
                    "element",
                    "string.json",
                ],
            )
        };
        let base_json: Value =
            serde_json::from_str(&fs::read_to_string(res_string("base")).unwrap()).unwrap();
        assert_eq!(
            base_json["string"],
            json!([
                { "name": "nsh_microphone_reason", "value": "Recognize speech in the Native Shell app." },
                { "name": "nsh_perm_camera", "value": "Take photos." }
            ])
        );
        let zh_json: Value =
            serde_json::from_str(&fs::read_to_string(res_string("zh_CN")).unwrap()).unwrap();
        assert_eq!(
            zh_json["string"],
            json!([
                { "name": "nsh_microphone_reason", "value": "用于语音输入。" },
                { "name": "nsh_perm_camera", "value": "拍摄照片。" }
            ])
        );
        let en_json: Value =
            serde_json::from_str(&fs::read_to_string(res_string("en_US")).unwrap()).unwrap();
        assert_eq!(
            en_json["string"],
            json!([
                { "name": "nsh_microphone_reason", "value": "Use microphone for speech." }
            ])
        );
        let ja_json: Value =
            serde_json::from_str(&fs::read_to_string(res_string("ja")).unwrap()).unwrap();
        assert_eq!(
            ja_json["string"],
            json!([
                { "name": "nsh_perm_camera", "value": "写真を撮ります。" }
            ])
        );

        // Place an unrelated user file inside `ja/element/` to confirm pruning only
        // removes our `string.json` and leaves non-empty user directories intact.
        let user_color = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "ja",
                "element",
                "color.json",
            ],
        );
        fs::write(&user_color, "{}").unwrap();

        // Repackage without `ja` and `en_US`: both stale `string.json` files are removed,
        // `en_US/` is pruned completely because it's empty, while `ja/element/color.json` stays.
        let narrowed = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "LocaleApp",
                "id": "com.example.localeapp",
                "harmonyos": {
                    "permissions": [{ "name": "CAMERA", "reason": "Take photos." }],
                    "strings": {
                        "zh-CN": {
                            "nsh_perm_camera": "使用相机。"
                        }
                    }
                }
            }),
        )
        .unwrap();
        write(&out, &narrowed, &contents).unwrap();
        assert!(res_string("zh_CN").is_file());
        let zh_after: Value =
            serde_json::from_str(&fs::read_to_string(res_string("zh_CN")).unwrap()).unwrap();
        assert_eq!(
            zh_after["string"],
            json!([{ "name": "nsh_perm_camera", "value": "使用相机。" }])
        );
        assert!(!res_string("en_US").exists());
        assert!(!join_all(&out, ["entry", "src", "main", "resources", "en_US"]).exists());
        assert!(!res_string("ja").exists());
        assert!(user_color.is_file());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn premultiplied_icon_resize_keeps_antialiased_white_edges_free_of_dark_fringes() {
        let mut img = image::RgbaImage::new(256, 256);
        for (x, y, p) in img.enumerate_pixels_mut() {
            let (dx, dy) = (x as f32 - 127.5, y as f32 - 127.5);
            let d = (dx * dx + dy * dy).sqrt();
            let a = (100.0 - d).clamp(0.0, 1.0);
            *p = image::Rgba([
                if a > 0.0 { 255 } else { 0 },
                if a > 0.0 { 255 } else { 0 },
                if a > 0.0 { 255 } else { 0 },
                (a * 255.0) as u8,
            ]);
        }
        let out = resize_premultiplied(&img, 32, 32);
        let mut edges = 0;
        for p in out.pixels() {
            if p[3] > 8 && p[3] < 247 {
                edges += 1;
                assert!(
                    p[0] >= 250 && p[1] >= 250 && p[2] >= 250,
                    "dark edge pixel {p:?}"
                );
            }
        }
        assert!(edges > 0);
    }

    #[test]
    fn harmonyos_launch_screen_stages_themed_colors_and_icons_and_prunes_stale() {
        let dir = std::env::temp_dir().join(format!(
            "nsh-ohos-launch-screen-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let assets = app_dir.join("assets");
        fs::create_dir_all(&assets).unwrap();

        let make_png = |rgba: [u8; 4]| {
            let img = image::RgbaImage::from_pixel(32, 32, image::Rgba(rgba));
            encode_png(&img).unwrap()
        };
        fs::write(
            assets.join("launch-light.png"),
            make_png([229, 62, 56, 255]),
        )
        .unwrap();
        fs::write(
            assets.join("launch-dark.png"),
            make_png([250, 88, 106, 255]),
        )
        .unwrap();

        let lib = dir.join("libnsh_platform_harmonyos.so");
        fs::write(&lib, b"fake").unwrap();
        let build = dir.join("build");
        fs::create_dir_all(&build).unwrap();
        fs::write(build.join("bundle.js"), b"").unwrap();
        let out = dir.join("out");
        let contents = Contents {
            library: &lib,
            build: &build,
            arch: Arch::Arm64,
            runtime_os: RuntimeOs::HarmonyOs,
            compile_api: MIN_API,
            min_api: ApiLevel::Api20,
            host_features: HostFeatures::none(),
            release: false,
        };

        // 1. Themed light + dark background (including #RRGGBBAA -> #AARRGGBB) and light/dark images.
        let cfg = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Music",
                "id": "com.example.music",
                "appearance": "system",
                "harmonyos": {
                    "launchScreen": {
                        "background": {
                            "light": "#F8F8FA",
                            "dark": "#141416E6"
                        },
                        "image": {
                            "light": "assets/launch-light.png",
                            "dark": "assets/launch-dark.png"
                        }
                    }
                }
            }),
        )
        .unwrap();
        write(&out, &cfg, &contents).unwrap();

        let module_json: Value = json5::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        assert_eq!(
            module_json["module"]["abilities"][0]["startWindowIcon"],
            "$media:start_window_icon"
        );
        assert_eq!(
            module_json["module"]["abilities"][0]["startWindowBackground"],
            "$color:start_window_background"
        );

        let base_color: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "base",
                    "element",
                    "color.json",
                ],
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(base_color["color"][0]["value"], "#f8f8fa");

        let dark_color: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "dark",
                    "element",
                    "color.json",
                ],
            ))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(dark_color["color"][0]["value"], "#e6141416");

        let base_icon_path = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "base",
                "media",
                "start_window_icon.png",
            ],
        );
        let dark_icon_path = join_all(
            &out,
            [
                "entry",
                "src",
                "main",
                "resources",
                "dark",
                "media",
                "start_window_icon.png",
            ],
        );
        assert!(base_icon_path.is_file());
        assert!(dark_icon_path.is_file());
        assert_eq!(
            image::open(&base_icon_path)
                .unwrap()
                .into_rgba8()
                .get_pixel(0, 0)
                .0,
            [229, 62, 56, 255]
        );
        assert_eq!(
            image::open(&dark_icon_path)
                .unwrap()
                .into_rgba8()
                .get_pixel(0, 0)
                .0,
            [250, 88, 106, 255]
        );

        // 2. Fixed light appearance skips dark resources cleanly.
        let light_only = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Music",
                "id": "com.example.music",
                "appearance": "light",
                "harmonyos": {
                    "launchScreen": {
                        "background": "#F8F8FA",
                        "image": "assets/launch-light.png"
                    }
                }
            }),
        )
        .unwrap();
        write(&out, &light_only, &contents).unwrap();
        assert!(base_icon_path.is_file());
        assert!(!dark_icon_path.exists());
        assert!(
            !join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "dark",
                    "element",
                    "color.json"
                ]
            )
            .exists()
        );

        // 3. Removing launchScreen prunes stale start_window_icon.png and reverts to $media:app_icon.
        let plain = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Music",
                "id": "com.example.music"
            }),
        )
        .unwrap();
        write(&out, &plain, &contents).unwrap();
        let plain_mod: Value = json5::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        assert_eq!(
            plain_mod["module"]["abilities"][0]["startWindowIcon"],
            "$media:app_icon"
        );
        assert!(!base_icon_path.exists());

        // 4. Invalid color or unknown key is rejected cleanly.
        assert!(
            AppConfig::from_json(
                &app_dir,
                &json!({
                    "name": "Music",
                    "id": "com.example.music",
                    "harmonyos": { "launchScreen": { "background": "white" } }
                }),
            )
            .is_err()
        );
        assert!(
            AppConfig::from_json(
                &app_dir,
                &json!({
                    "name": "Music",
                    "id": "com.example.music",
                    "harmonyos": { "launchScreen": { "unknown": true } }
                }),
            )
            .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn emits_native_photos_only_when_enabled_and_keeps_acl_permission_opt_in() {
        let dir = std::env::temp_dir().join(format!("nsh-hm-photos-ets-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let app_dir = dir.join("app");
        let build = dir.join("build");
        let out = dir.join("out");
        let library = dir.join("libnsh_platform_harmonyos.so");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(&library, b"so").unwrap();

        let config = AppConfig::from_json(
            &app_dir,
            &json!({ "name": "Gallery", "id": "com.example.gallery" }),
        )
        .unwrap();
        write(
            &out,
            &config,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    photos: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();

        let nsh_ets = join_all(&out, ["nsh", "src", "main", "ets"]);
        let photos_src = fs::read_to_string(nsh_ets.join("features/NativePhotos.ets")).unwrap();
        assert!(photos_src.contains("@kit.MediaLibraryKit"));
        assert!(!photos_src.contains("@hms."));
        let features_src = fs::read_to_string(nsh_ets.join("core/NshFeatures.ets")).unwrap();
        assert!(features_src.contains("new NativePhotos(context, onChange, onStateSync)"));

        // Without explicit `harmonyos.permissions`, module.json5 does NOT declare READ_IMAGEVIDEO.
        let module_json: Value = json5::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let perms = module_json["module"]["requestPermissions"]
            .as_array()
            .unwrap();
        assert!(
            !perms
                .iter()
                .any(|p| p["name"] == "ohos.permission.READ_IMAGEVIDEO"),
            "{perms:?}"
        );

        // With bare `"ohos.permission.READ_IMAGEVIDEO"` declared in nsh.json, module.json5
        // fills mandatory HarmonyOS `user_grant` `reason` and `usedScene` defaults so hvigor
        // PreBuild succeeds without 00303218 Configuration Error.
        let opt_in = AppConfig::from_json(
            &app_dir,
            &json!({
                "name": "Gallery",
                "id": "com.example.gallery",
                "harmonyos": {
                    "permissions": ["ohos.permission.READ_IMAGEVIDEO"]
                }
            }),
        )
        .unwrap();
        write(
            &out,
            &opt_in,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    photos: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let opt_in_module: Value = json5::from_str(
            &fs::read_to_string(join_all(&out, ["entry", "src", "main", "module.json5"])).unwrap(),
        )
        .unwrap();
        let read_perm = opt_in_module["module"]["requestPermissions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["name"] == "ohos.permission.READ_IMAGEVIDEO")
            .unwrap();
        assert_eq!(read_perm["reason"], "$string:nsh_perm_read_imagevideo");
        assert_eq!(
            read_perm["usedScene"],
            json!({ "abilities": ["EntryAbility"], "when": "inuse" })
        );
        let strings_json: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &out,
                [
                    "entry",
                    "src",
                    "main",
                    "resources",
                    "base",
                    "element",
                    "string.json",
                ],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(
            strings_json["string"].as_array().unwrap().iter().any(|s| {
                s["name"] == "nsh_perm_read_imagevideo"
                    && s["value"] == "Allow access to your recent photos."
            }),
            "{strings_json}"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rendered_platform_providers_and_features_match_static_arkts_sources() {
        let static_providers = fs::read_to_string(join_all(
            Path::new(env!("CARGO_MANIFEST_DIR")),
            [
                "arkts",
                "src",
                "main",
                "ets",
                "providers",
                "PlatformProviders.ets",
            ],
        ))
        .unwrap();
        assert_eq!(
            render_platform_providers(RuntimeOs::HarmonyOs, HostFeatures::all()),
            static_providers
        );

        let static_features = fs::read_to_string(join_all(
            Path::new(env!("CARGO_MANIFEST_DIR")),
            ["arkts", "src", "main", "ets", "core", "NshFeatures.ets"],
        ))
        .unwrap();
        assert_eq!(render_nsh_features(HostFeatures::all()), static_features);
    }

    #[test]
    fn openharmony_rejects_hms_providers_prunes_inactive_stage_slots_and_respects_custom_push_ability()
     {
        let dir = test_temp_dir("push-provider-guards");
        let app_root = dir.join("app");
        let build = dir.join("build");
        let library = dir.join("libnsh_platform_harmonyos.so");
        let har_dir = app_root.join("ohos-provider");
        fs::create_dir_all(&har_dir).unwrap();
        fs::write(
            har_dir.join("oh-package.json5"),
            r#"{ "name": "@acme/ohos-provider", "version": "1.0.0", "main": "index.ets" }"#,
        )
        .unwrap();
        fs::write(har_dir.join("index.ets"), "export default {};\n").unwrap();
        fs::create_dir_all(&build).unwrap();
        fs::write(&library, b"so").unwrap();

        // 1. OpenHarmony rejects `@hms.*` provider specifiers.
        let hms_on_ohos = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "BadHms",
                "id": "com.example.badhms",
                "harmonyos": {
                    "providers": {
                        "push": "@hms.core.push.pushService"
                    }
                }
            }),
        )
        .unwrap();
        let err = write(
            &dir.join("out-bad-hms"),
            &hms_on_ohos,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::all(),
            },
        )
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("harmonyos.providers.push")
                && err.contains("@hms.core.push.pushService")
                && err.contains("--runtime-os openharmony"),
            "{err}"
        );

        // 2. Pruned provider slots are omitted from EntryAbilityStage.ets (and when no
        //    active slot or system_quit remains, EntryAbilityStage.ets + srcEntry are omitted).
        let custom_push_cfg = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "PrunedPush",
                "id": "com.example.prunedpush",
                "harmonyos": {
                    "dependencies": {
                        "@acme/ohos-provider": "file:./ohos-provider"
                    },
                    "providers": {
                        "push": "@acme/ohos-provider#customPush",
                        "share": "@acme/ohos-provider#customShare"
                    }
                }
            }),
        )
        .unwrap();
        let partial_out = dir.join("out-partial");
        write(
            &partial_out,
            &custom_push_cfg,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    share: true,
                    push: false,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let partial_stage = fs::read_to_string(join_all(
            &partial_out,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryabilitystage",
                "EntryAbilityStage.ets",
            ],
        ))
        .unwrap();
        assert!(partial_stage.contains("provider_share"), "{partial_stage}");
        assert!(!partial_stage.contains("provider_push"), "{partial_stage}");

        let all_pruned_out = dir.join("out-all-pruned");
        write(
            &all_pruned_out,
            &custom_push_cfg,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::OpenHarmony,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures::none(),
            },
        )
        .unwrap();
        assert!(
            !join_all(
                &all_pruned_out,
                [
                    "entry",
                    "src",
                    "main",
                    "ets",
                    "entryabilitystage",
                    "EntryAbilityStage.ets",
                ]
            )
            .exists()
        );
        let all_pruned_mod: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &all_pruned_out,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(all_pruned_mod["module"].get("srcEntry").is_none());

        // 3. When a custom ability already declares `action.ohos.push.listener`,
        //    EntryAbility omits the duplicate skill.
        let custom_ability_cfg = AppConfig::from_json(
            &app_root,
            &json!({
                "name": "CustomPushAbility",
                "id": "com.example.custompushability",
                "harmonyos": {
                    "abilities": [{
                        "name": "PushListenerAbility",
                        "srcEntry": "./ets/push/PushListenerAbility.ets",
                        "skills": [{ "actions": ["action.ohos.push.listener"] }]
                    }]
                }
            }),
        )
        .unwrap();
        let custom_ab_out = dir.join("out-custom-ability");
        write(
            &custom_ab_out,
            &custom_ability_cfg,
            &Contents {
                arch: Arch::Arm64,
                library: &library,
                build: &build,
                release: true,
                runtime_os: RuntimeOs::HarmonyOs,
                min_api: ApiLevel::Api20,
                compile_api: MIN_API,
                host_features: HostFeatures {
                    push: true,
                    ..HostFeatures::none()
                },
            },
        )
        .unwrap();
        let custom_ab_mod: Value = serde_json::from_str(
            &fs::read_to_string(join_all(
                &custom_ab_out,
                ["entry", "src", "main", "module.json5"],
            ))
            .unwrap(),
        )
        .unwrap();
        let entry_skills = custom_ab_mod["module"]["abilities"][0]["skills"]
            .as_array()
            .unwrap();
        assert!(
            !entry_skills.iter().any(|skill| {
                skill["actions"]
                    .as_array()
                    .is_some_and(|actions| actions.iter().any(|a| a == "action.ohos.push.listener"))
            }),
            "{entry_skills:?}"
        );
        let listener_skills = custom_ab_mod["module"]["abilities"][1]["skills"]
            .as_array()
            .unwrap();
        assert!(listener_skills.iter().any(|skill| {
            skill["actions"]
                .as_array()
                .is_some_and(|actions| actions.iter().any(|a| a == "action.ohos.push.listener"))
        }));
        let entry_ability_ets = fs::read_to_string(join_all(
            &custom_ab_out,
            [
                "entry",
                "src",
                "main",
                "ets",
                "entryability",
                "EntryAbility.ets",
            ],
        ))
        .unwrap();
        assert!(
            !entry_ability_ets.contains("onPushAbilityCreate")
                && !entry_ability_ets.contains("onPushAbilityDestroy"),
            "EntryAbility.ets must not attach push hooks when a custom push listener ability exists:\n{entry_ability_ets}"
        );

        // App-level unified `provider` must register AFTER crate-provided slots (so app wins
        // when both provide a slot while preserving crate slots the app does not export),
        // and BEFORE app-level per-slot overrides.
        let mut mixed = PlatformProviders {
            all: Some("@app/all".to_owned()),
            trash: Some("@crate/trash".to_owned()),
            push: Some("@crate/push".to_owned()),
            speech: Some("@app/speech".to_owned()),
            ..Default::default()
        };
        mixed.crate_slots.insert("trash".to_owned());
        mixed.crate_slots.insert("push".to_owned());
        let stage = render_entry_ability_stage(&mixed, false).unwrap();
        let crate_idx = stage.find("trash: provider_trash").unwrap();
        let app_all_idx = stage
            .find("registerPlatformProviders(provider_all);")
            .unwrap();
        let app_slot_idx = stage.find("speech: provider_speech").unwrap();
        assert!(
            crate_idx < app_all_idx && app_all_idx < app_slot_idx,
            "unexpected provider registration order:\n{stage}"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
