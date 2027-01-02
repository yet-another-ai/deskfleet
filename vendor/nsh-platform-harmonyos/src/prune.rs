//! Build-time feature, `nsh/base` part, and ArkTS host capability pruning for
//! HarmonyOS runners and generated DevEco projects.
//!
//! Unlike prebuilt runtimes, `nsh-platform-harmonyos` compiles a dedicated
//! `cdylib` runner and refreshes `nsh/src/main/ets/` on every packaging run:
//! - For a Rust root app (`App::Rust`), no JS bundle runs, so QuickJS,
//!   `nsh-js`, `nsh-package`, `zlib`, and `crypto` are omitted altogether and
//!   only `nsh_base::parts::core` plus the app's own Rust UI sets are
//!   registered (`nsh_rust_app::app_ui_sets`), letting fat LTO dead-strip
//!   every unused `nsh-base` widget and dependency. Optional `nsh-core` /
//!   `nsh-base` features enabled in the app's resolved Cargo dependency graph
//!   (`shader`, `updater`, `websocket`, `math`, `emoji-picker`, …) and native
//!   primitives referenced by the app's Rust sources are preserved.
//! - For a TSX app (`App::Tsx` / `App::TsxWithCrates`), `nsh build` has already
//!   written `bundle.js` (and any split chunks) to `.nsh/harmonyos/build`.
//!   `nsh_bundler::NativeUse` statically inspects the bundled ES modules using
//!   the same conservative analysis as `nsh package --target web`: dynamic
//!   `import(expr)` or OTA `nsh/updater` falls back to the full `backend`
//!   feature set and full `nsh_base::registry()`, while closed-world bundles
//!   link only the `nsh/base` parts, Rust backend features, and ArkTS host
//!   modules they actually use.

use std::{collections::BTreeSet, fs, path::Path, sync::OnceLock};

use nsh_bundler::{Imported, NativeUse};
use serde_json::Value;

use crate::module_meta::{CrateFeatures, ModuleMeta, PlatformProviders};

/// `nsh`'s exports whose views a shader draws (`nsh-cli/src/web.rs`).
const SHADER_EXPORTS: &[&str] = &[
    "Shader",
    "ShaderEffect",
    "ShaderTransition",
    "ScreenEffect",
    "ScreenTransition",
];

/// `nsh/base` parts that mount native `<Input>` editors (`NativeEditors.ets`).
const EDITOR_PARTS: &[&str] = &[
    "editor",
    "diff",
    "rich_editor",
    "fields",
    "pickers",
    "command",
    "combobox",
    "select",
    "color_picker",
    "emoji_picker",
    "term",
];

/// `nsh/base` parts that read or write the system clipboard directly.
const CLIPBOARD_PARTS: &[&str] = &["editor", "rich_editor", "data_table", "text_view", "term"];

/// Canonical feature order emitted in `runner/Cargo.toml`.
const FEATURE_ORDER: &[&str] = &[
    "js",
    "clipboard",
    "webview",
    "shader",
    "gpu",
    "updater",
    "editor",
    "emoji-picker",
    "highlight",
    "math",
    "plot",
    "rich-editor",
    "term",
    "zlib",
    "crypto",
    "websocket",
];

/// Capabilities explicitly declared in `nsh.json` `"capabilities"`.
///
/// When `declared` is `false` (standalone app without `"capabilities"`), NSH's
/// runtime sandbox leaves all listed capabilities unrestricted. When `declared`
/// is `true`, omitted capabilities are denied at runtime and therefore serve as
/// a hard upper bound for generated ArkTS / Rust host capabilities.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DeclaredCapabilities {
    /// Whether `nsh.json` explicitly declared a `"capabilities"` object.
    pub(crate) declared: bool,
    pub(crate) webview: bool,
    pub(crate) clipboard: bool,
    pub(crate) picker: bool,
    pub(crate) share: bool,
    pub(crate) speech: bool,
    pub(crate) notifications: bool,
    pub(crate) application: bool,
}

impl Default for DeclaredCapabilities {
    fn default() -> Self {
        Self::unrestricted()
    }
}

impl DeclaredCapabilities {
    /// Standalone app without a `"capabilities"` table: no capability ceiling.
    pub(crate) const fn unrestricted() -> Self {
        Self {
            declared: false,
            webview: true,
            clipboard: true,
            picker: true,
            share: true,
            speech: true,
            notifications: true,
            application: true,
        }
    }

    /// Parses `nsh.json` `"capabilities"` using `nsh-core`'s lenient parser.
    pub(crate) fn from_json(json: &Value) -> Self {
        let Some(raw) = json.get("capabilities").filter(|v| v.is_object()) else {
            return Self::unrestricted();
        };
        match nsh_core::access::Capabilities::from_json_lenient(raw) {
            Ok((caps, _)) => Self {
                declared: true,
                webview: caps.webview.is_some(),
                clipboard: caps.clipboard,
                picker: caps.picker,
                share: caps.share,
                speech: caps.speech,
                notifications: caps.notifications,
                application: caps.application,
            },
            Err(_) => Self::unrestricted(),
        }
    }
}

/// ArkTS / native host capabilities materialized in the generated DevEco project.
///
/// Each disabled capability omits its ArkTS module (and HMS provider) from
/// `nsh/src/main/ets/` and leaves its hook unbound in `NshFeatures.ets` /
/// `PlatformProviders.ets`, preventing unused system/privacy APIs
/// (`@ohos.pasteboard`, `PasteButton`, `@ohos.web.webview`,
/// `@ohos.multimedia.audio`, `ohos.permission.MICROPHONE`,
/// `@ohos.notificationManager`, `@kit.MediaLibraryKit`, `@hms.*`) from entering
/// the packaged HAP.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct HostFeatures {
    /// System clipboard (`NativeClipboard.ets`, `NativeClipboardBridge.ets`,
    /// and Rust `clipboard` / `libpasteboard.so`).
    pub(crate) clipboard: bool,
    /// Native ArkUI text editors (`NativeEditors.ets`).
    pub(crate) editors: bool,
    /// Embedded ArkWeb views (`NativeWebViews.ets`, `prepareWebEngine`,
    /// and Rust `webview` / `libohweb.so`).
    pub(crate) webview: bool,
    /// Speech recognition (`NativeSpeech.ets`, `HmsSpeechProvider.ets`).
    pub(crate) speech: bool,
    /// Device location permission bridge (`NativeLocation.ets`).
    pub(crate) location: bool,
    /// System camera capture (`NativeCamera.ets`).
    pub(crate) camera: bool,
    /// Photo library access (`NativePhotos.ets`).
    pub(crate) photos: bool,
    /// Remote push notifications (`NativePush.ets`, `HmsPushProvider.ets`).
    pub(crate) push: bool,
    /// System notifications (`NativeNotifications.ets`).
    pub(crate) notifications: bool,
    /// Photo/file pickers and file open/save dialogs (`NativePicker.ets`).
    pub(crate) picker: bool,
    /// System share sheet (`NativeShare.ets`, `HmsShareProvider.ets`).
    pub(crate) share: bool,
    /// Desktop status-bar tray (`NativeTray.ets`, `HmsTrayProvider.ets`).
    pub(crate) tray: bool,
    /// Move-to-trash HMS provider (`HmsTrashProvider.ets`).
    pub(crate) trash: bool,
    /// Desktop system termination interception (`AbilityStage.onPrepareTerminationAsync`
    /// and `ohos.permission.PREPARE_APP_TERMINATE`).
    pub(crate) system_quit: bool,
}

impl Default for HostFeatures {
    fn default() -> Self {
        Self::all()
    }
}

impl HostFeatures {
    /// All host capabilities enabled (used in `dev`, `test`, and embedded HAR builds).
    pub(crate) const fn all() -> Self {
        Self {
            clipboard: true,
            editors: true,
            webview: true,
            speech: true,
            location: true,
            camera: true,
            photos: true,
            push: true,
            notifications: true,
            picker: true,
            share: true,
            tray: true,
            trash: true,
            system_quit: true,
        }
    }

    /// Minimal host with every optional sensitive capability stubbed out.
    pub(crate) const fn none() -> Self {
        Self {
            clipboard: false,
            editors: false,
            webview: false,
            speech: false,
            location: false,
            camera: false,
            photos: false,
            push: false,
            notifications: false,
            picker: false,
            share: false,
            tray: false,
            trash: false,
            system_quit: false,
        }
    }
}

/// Extra JS bundle hints beyond `nsh_bundler::NativeUse`'s import table.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JsBundleHints {
    /// Compiled `<Input>` primitive (`element("input", …)`).
    pub(crate) uses_input: bool,
    /// Selectable `<Text selectable>` prop (user copy menu).
    pub(crate) uses_selectable: bool,
    /// Explicit `onPaste` prop on any element.
    pub(crate) uses_paste_prop: bool,
    /// Desktop system quit-request options (`Application.setQuitRequestOptions`).
    pub(crate) uses_system_quit: bool,
}

impl JsBundleHints {
    fn scan(&mut self, code: &str) {
        if code.contains("(\"input\"") || code.contains("('input'") || code.contains("(`input`") {
            self.uses_input = true;
        }
        if code.contains("\"selectable\"")
            || code.contains("'selectable'")
            || code.contains("`selectable`")
            || code.contains("selectable:")
        {
            self.uses_selectable = true;
        }
        if code.contains("\"onPaste\"")
            || code.contains("'onPaste'")
            || code.contains("`onPaste`")
            || code.contains("onPaste:")
        {
            self.uses_paste_prop = true;
        }
        if code.contains("setQuitRequestOptions") {
            self.uses_system_quit = true;
        }
    }
}

/// Lightweight source scan results for user Rust crates (`App::Rust` or linked
/// local crates of `App::TsxWithCrates`).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct RustSourceHints {
    clipboard: bool,
    editors: bool,
    webview: bool,
    notifications: bool,
    picker: bool,
    tray: bool,
    trash: bool,
    system_quit: bool,
    gpu: bool,
}

impl RustSourceHints {
    fn scan_dirs(dirs: &[&Path]) -> Self {
        let mut hints = Self::default();
        for dir in dirs {
            let src = dir.join("src");
            if src.is_dir() {
                hints.walk_dir(&src);
            }
        }
        hints
    }

    fn walk_dir(&mut self, dir: &Path) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                if !matches!(name, "target" | ".nsh" | "node_modules" | "oh_modules") {
                    self.walk_dir(&path);
                }
            } else if path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e == "rs")
                && let Ok(code) = fs::read_to_string(&path)
            {
                self.scan_code(&code);
            }
        }
    }

    fn scan_code(&mut self, code: &str) {
        for raw_line in code.lines() {
            // Strip simple `//` comments so doc comments do not trigger false positives.
            let line = raw_line.split("//").next().unwrap_or("");
            if line.trim().is_empty() {
                continue;
            }
            if contains_ident_call(line, "input")
                || contains_ident_followed_by(line, "Input", "::", false)
                || contains_ident_call(line, "editor")
                || contains_ident_call(line, "select")
                || contains_ident_call(line, "command")
                || contains_ident_call(line, "terminal")
                || contains_any(
                    line,
                    &[
                        "ViewKind::Input",
                        "TextField",
                        "SearchField",
                        "NumberField",
                        "NumberInput",
                        "number_input",
                        "TimeField",
                        "time_field",
                        "DatePicker",
                        "date_picker",
                        "OtpInput",
                        "otp_input",
                        "Combobox",
                        "combobox",
                        "CommandPalette",
                        "CommandProps",
                        "CommandElement",
                        "CommandEntry",
                        "CommandGroup",
                        "CommandItem",
                        "SelectProps",
                        "SelectElement",
                        "SelectItem",
                        "SelectEntry",
                        "SelectGroup",
                        "SelectValue",
                        "ColorPicker",
                        "color_picker",
                        "ColorField",
                        "color_field",
                        "EmojiPicker",
                        "emoji_picker",
                        "DiffView",
                        "diff_view",
                        "RichEditor",
                        "rich_editor",
                        "Terminal",
                        "Editor::",
                        "EditorProps",
                        "EditorElement",
                        "editor::",
                        "fields::",
                        "term::",
                    ],
                )
            {
                self.editors = true;
            }
            if contains_any(
                line,
                &[
                    "set_clipboard",
                    "clipboard_",
                    "Clipboard",
                    ".selectable(",
                    ".on_paste(",
                    "PasteEvent",
                    "PasteBehavior",
                    "TextView",
                    "text_view",
                    "DataTable",
                    "data_table",
                ],
            ) {
                self.clipboard = true;
            }
            if contains_ident_call(line, "web_view")
                || contains_ident_call(line, "web_view_html")
                || contains_any(
                    line,
                    &[
                        "WebView",
                        "ViewKind::WebView",
                        "WebProps",
                        "web_view_available",
                        "web_evaluate_available",
                        "web_input_available",
                    ],
                )
            {
                self.webview = true;
            }
            if contains_any(
                line,
                &[
                    "show_notification",
                    "notification_permission",
                    "close_notification",
                    "close_all_notifications",
                    "next_notification_press",
                    "cancel_notification",
                    "set_badge",
                    "on_notification",
                    "Notification",
                ],
            ) {
                self.notifications = true;
            }
            if contains_any(
                line,
                &[
                    "pick_images",
                    "pick_files",
                    "pick_paths",
                    "pick_save_path",
                    "open_file_dialog",
                    "save_file_dialog",
                    "OpenDialog",
                    "SaveDialog",
                    "FileRequest",
                    "PickRequest",
                    "FilePickRequest",
                ],
            ) {
                self.picker = true;
            }
            if contains_ident_call(line, "tray")
                || contains_any(
                    line,
                    &[
                        "SetTray",
                        "set_tray",
                        "Tray::",
                        "TrayOptions",
                        "TrayTitleRun",
                        "TrayClickEvent",
                    ],
                )
            {
                self.tray = true;
            }
            if contains_any(line, &["move_to_trash", "MoveToTrash"]) {
                self.trash = true;
            }
            if contains_any(
                line,
                &[
                    "set_quit_request_options",
                    "QuitRequestOptions",
                    "SetQuitRequestOptions",
                ],
            ) {
                self.system_quit = true;
            }
            if contains_ident_call(line, "gpu_view")
                || contains_any(line, &["GpuRenderer", "gpu_renderer", "nsh_gpu", "GpuView"])
            {
                self.gpu = true;
            }
        }
    }
}

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|needle| haystack.contains(needle))
}

fn contains_ident_call(haystack: &str, ident: &str) -> bool {
    contains_ident_followed_by(haystack, ident, "(", true)
}

fn contains_ident_followed_by(haystack: &str, ident: &str, suffix: &str, reject_dot: bool) -> bool {
    let bytes = haystack.as_bytes();
    let needle = format!("{ident}{suffix}");
    let mut offset = 0;
    while let Some(pos) = haystack[offset..].find(&needle) {
        let abs = offset + pos;
        let preceded = abs > 0
            && (bytes[abs - 1].is_ascii_alphanumeric()
                || bytes[abs - 1] == b'_'
                || (reject_dot && bytes[abs - 1] == b'.'));
        if !preceded {
            return true;
        }
        offset = abs + needle.len();
    }
    false
}

/// How `runner/lib.rs` registers `nsh/base` and the app's UI sets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UiRegistration {
    /// Full `nsh/base` (`nsh_base::registry()`, or `nsh_rust_app::ui_sets` in `dev`).
    Full,
    /// Pruned `nsh/base` parts in `nsh_base::parts::ALL` order (`parts = [...]`).
    Parts(Vec<&'static str>),
    /// Pure Rust root app (`rust = nsh_rust_app::app_ui_sets, nsh_rust_app::root`).
    RustApp,
}

/// Selected backend Cargo features, UI registration, and ArkTS host capabilities
/// for a runner and DevEco project build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    /// Whether the umbrella `"backend"` feature is used verbatim.
    pub(crate) full_backend: bool,
    /// Granular backend features when `full_backend` is `false`.
    features: BTreeSet<&'static str>,
    /// UI set registration strategy in `runner/lib.rs`.
    pub(crate) ui: UiRegistration,
    /// ArkTS / native host capabilities materialized in `nsh/src/main/ets/`.
    pub(crate) host: HostFeatures,
    /// Whether programmatic `Clipboard` (`nsh` `Clipboard` / `nsh/clipboard`) was
    /// imported without a user-interaction UI clipboard consumer.
    programmatic_clipboard_only: bool,
}

impl Default for Plan {
    fn default() -> Self {
        Self::full()
    }
}

impl Plan {
    /// Unpruned full runtime (`features = ["backend", ...]`, full `nsh/base`).
    pub(crate) fn full() -> Self {
        Self {
            full_backend: true,
            features: BTreeSet::new(),
            ui: UiRegistration::Full,
            host: HostFeatures::all(),
            programmatic_clipboard_only: false,
        }
    }

    /// Unpruned full runtime (`features = ["backend", ...]`, full `nsh/base`),
    /// preserving the optional `gpu` feature when referenced by the app's
    /// TSX bundle, local Rust crates, or `nsh.json` `"features"`.
    pub(crate) fn full_with_gpu_hints(
        build_dir: Option<&Path>,
        rust_dirs: &[&Path],
        keep: &[String],
    ) -> Self {
        let mut plan = Self::full();
        let has_gpu = keep.iter().any(|f| f == "gpu")
            || build_dir
                .and_then(scan_tsx_build)
                .is_some_and(|(uses, _)| imported_has(&uses, "nsh", |n| n == "gpuView"))
            || (!rust_dirs.is_empty() && RustSourceHints::scan_dirs(rust_dirs).gpu);
        if has_gpu {
            plan.features.insert("gpu");
        }
        plan
    }

    /// Initial pruning plan for a pure Rust root app (`App::Rust` when `!dev`):
    /// no JS runtime, minimal `nsh_base::parts::core` + `nsh_rust_app::app_ui_sets`,
    /// plus any native features referenced by the app's Rust sources or explicitly
    /// retained in `nsh.json` `"features"`.
    pub(crate) fn for_rust_app(app_dir: Option<&Path>, keep: &[String]) -> Self {
        if keep.iter().any(|f| f == "backend") {
            let dirs: Vec<&Path> = app_dir.into_iter().collect();
            return Self::full_with_gpu_hints(None, &dirs, keep);
        }
        let mut features = BTreeSet::new();
        let mut host = HostFeatures::none();
        if let Some(dir) = app_dir {
            let rust_hints = RustSourceHints::scan_dirs(&[dir]);
            apply_rust_hints(&mut features, &mut host, rust_hints);
        }
        apply_direct_keep_features(&mut features, &mut host, keep);
        Self {
            full_backend: false,
            features,
            ui: UiRegistration::RustApp,
            host,
            programmatic_clipboard_only: false,
        }
    }

    /// Analyzes `nsh build`'s output directory (`.nsh/harmonyos/build`) for a
    /// TSX app (`App::Tsx` or `App::TsxWithCrates` when `!dev`).
    pub(crate) fn for_tsx_build(
        build_dir: &Path,
        has_linked_rust_crates: bool,
        linked_crate_dirs: &[&Path],
        keep: &[String],
    ) -> Self {
        if !build_dir.join("bundle.js").is_file() {
            return Self::full_with_gpu_hints(None, linked_crate_dirs, keep);
        }
        // OTA updates via `nsh/updater` may download newer bundles that import
        // modules or UI parts not used by the initial shipped bundle.
        if build_dir.join("assets").join("nsh-updater.json").is_file() {
            return Self::full_with_gpu_hints(Some(build_dir), linked_crate_dirs, keep);
        }
        let Some((uses, hints)) = scan_tsx_build(build_dir) else {
            return Self::full_with_gpu_hints(None, linked_crate_dirs, keep);
        };
        let mut plan =
            Self::from_native_use_with_hints_and_keep(&uses, hints, has_linked_rust_crates, keep);
        if !linked_crate_dirs.is_empty() {
            let rust_hints = RustSourceHints::scan_dirs(linked_crate_dirs);
            if !plan.full_backend {
                let had_ui_clipboard = plan.host.clipboard && !plan.programmatic_clipboard_only;
                apply_rust_hints(&mut plan.features, &mut plan.host, rust_hints);
                if rust_hints.clipboard || rust_hints.editors || had_ui_clipboard {
                    plan.programmatic_clipboard_only = false;
                }
            } else if rust_hints.gpu {
                plan.features.insert("gpu");
            }
        }
        plan
    }

    /// Computes a pruned TSX plan from `NativeUse`, JS bundle hints, and `nsh.json` `"features"`.
    pub(crate) fn from_native_use_with_hints_and_keep(
        uses: &NativeUse,
        hints: JsBundleHints,
        has_linked_rust_crates: bool,
        keep: &[String],
    ) -> Self {
        if uses.computed_import
            || uses.imports.contains_key("nsh/updater")
            || keep.iter().any(|f| f == "updater" || f == "backend")
        {
            let mut plan = Self::full();
            if imported_has(uses, "nsh", |n| n == "gpuView") || keep.iter().any(|f| f == "gpu") {
                plan.features.insert("gpu");
            }
            return plan;
        }

        let mut features: BTreeSet<&'static str> = BTreeSet::from(["js"]);
        let mut host = HostFeatures::none();
        let mut ui_clipboard = false;
        let mut programmatic_clipboard = false;

        if uses.global_crypto
            || uses.imports.contains_key("crypto")
            || uses.imports.contains_key("node:crypto")
        {
            features.insert("crypto");
        }
        if uses.imports.contains_key("zlib") || uses.imports.contains_key("node:zlib") {
            features.insert("zlib");
        }
        if uses.global_websocket
            || uses.imports.contains_key("websocket")
            || uses.imports.contains_key("node:websocket")
        {
            features.insert("websocket");
        }
        if uses.shader || imported_has(uses, "nsh", |n| SHADER_EXPORTS.contains(&n)) {
            features.insert("shader");
        }
        if imported_has(uses, "nsh", |n| n == "gpuView") {
            features.insert("gpu");
            features.insert("shader");
        }

        // Core JS API -> host capability signals.
        if uses.web_view
            || uses.imports.contains_key("nsh/webview")
            || imported_has(uses, "nsh", |n| n == "WebView")
        {
            host.webview = true;
            features.insert("webview");
        }
        if uses.imports.contains_key("nsh/clipboard")
            || imported_has(uses, "nsh", |n| n == "Clipboard")
        {
            programmatic_clipboard = true;
        }
        if uses.imports.contains_key("nsh/notifications")
            || imported_has(uses, "nsh", |n| n == "Notifications")
        {
            host.notifications = true;
        }
        if uses.imports.contains_key("nsh/picker") || imported_has(uses, "nsh", |n| n == "Picker") {
            host.picker = true;
        }
        if imported_has(uses, "nsh/desktop", |n| n == "Tray") {
            host.tray = true;
        }
        if uses.imports.contains_key("nsh/speech")
            || imported_has(uses, "nsh", |n| n == "Speech")
            || imported_has(uses, "nsh-extra", |n| n == "Speech")
        {
            host.speech = true;
        }
        if imported_has(uses, "nsh-extra", |n| n == "Location") {
            host.location = true;
        }
        if imported_has(uses, "nsh-extra", |n| n == "Camera") {
            host.camera = true;
        }
        if uses.imports.contains_key("nsh/photos")
            || imported_has(uses, "nsh", |n| n == "Photos")
            || imported_has(uses, "nsh-extra", |n| n == "Photos")
        {
            host.photos = true;
        }
        if uses.imports.contains_key("nsh/share")
            || imported_has(uses, "nsh", |n| n == "Share")
            || imported_has(uses, "nsh-extra", |n| n == "Share")
        {
            host.share = true;
        }
        if imported_has(uses, "nsh-extra", |n| n == "Push") {
            host.push = true;
        }
        if hints.uses_input || imported_has(uses, nsh_base::SPECIFIER, |n| n == "Input") {
            host.editors = true;
            ui_clipboard = true;
        }
        if hints.uses_selectable || hints.uses_paste_prop {
            ui_clipboard = true;
        }
        if hints.uses_system_quit {
            host.system_quit = true;
        }

        apply_direct_keep_features(&mut features, &mut host, keep);
        if host.clipboard {
            ui_clipboard = true;
        }

        let whole_base = matches!(uses.imports.get(nsh_base::SPECIFIER), Some(Imported::All));
        if whole_base {
            for f in [
                "clipboard",
                "editor",
                "emoji-picker",
                "highlight",
                "math",
                "plot",
                "rich-editor",
                "term",
            ] {
                features.insert(f);
            }
            host.editors = true;
            host.clipboard = true;
            return Self {
                full_backend: false,
                features,
                ui: UiRegistration::Full,
                host,
                programmatic_clipboard_only: false,
            };
        }

        let mut wanted_parts: BTreeSet<&'static str> = BTreeSet::new();
        if needs_base_core(uses, has_linked_rust_crates) {
            wanted_parts.insert("core");
        }
        if uses.imports.contains_key("nsh/base/plot") {
            wanted_parts.insert("plot");
        }
        if let Some(Imported::Names(names)) = uses.imports.get(nsh_base::SPECIFIER) {
            for name in names {
                if let Some(part) = part_of(name) {
                    wanted_parts.insert(part);
                }
            }
        }
        apply_keep_parts(&mut wanted_parts, keep);
        if !wanted_parts.is_empty() {
            wanted_parts.insert("core");
        }

        // Map active `nsh/base` parts to their corresponding Cargo features
        // (`nsh-cli/src/native_features.rs` `BY_GATE`) and ArkTS host capabilities.
        if wanted_parts.contains("editor") || wanted_parts.contains("diff") {
            features.insert("editor");
            features.insert("highlight");
        }
        if wanted_parts.contains("rich_editor") {
            features.insert("rich-editor");
            features.insert("highlight");
            features.insert("math");
        }
        if wanted_parts.contains("plot") {
            features.insert("plot");
        }
        if wanted_parts.contains("term") {
            features.insert("term");
        }
        if wanted_parts.contains("emoji_picker") {
            features.insert("emoji-picker");
        }
        if wanted_parts.contains("text_view") {
            features.insert("highlight");
            features.insert("math");
        }

        if EDITOR_PARTS.iter().any(|p| wanted_parts.contains(p)) {
            host.editors = true;
            ui_clipboard = true;
        }
        if CLIPBOARD_PARTS.iter().any(|p| wanted_parts.contains(p)) {
            ui_clipboard = true;
        }
        if ui_clipboard || programmatic_clipboard {
            host.clipboard = true;
            features.insert("clipboard");
        }

        let ordered_parts: Vec<&'static str> = nsh_base::parts::ALL
            .iter()
            .map(|(name, _)| *name)
            .filter(|name| wanted_parts.contains(name))
            .collect();

        Self {
            full_backend: false,
            features,
            ui: UiRegistration::Parts(ordered_parts),
            host,
            programmatic_clipboard_only: programmatic_clipboard && !ui_clipboard,
        }
    }

    #[cfg(test)]
    pub(crate) fn from_native_use_with_keep(
        uses: &NativeUse,
        has_linked_rust_crates: bool,
        keep: &[String],
    ) -> Self {
        Self::from_native_use_with_hints_and_keep(
            uses,
            JsBundleHints::default(),
            has_linked_rust_crates,
            keep,
        )
    }

    /// Merges features required by resolved Rust crates in the runner's OHOS
    /// dependency graph (from `cargo metadata`). Returns `true` if the plan
    /// changed and `runner/Cargo.toml` should be rewritten.
    pub(crate) fn merge_crate_features(&mut self, crates: &CrateFeatures) -> bool {
        let before = self.features.len();
        if crates.gpu {
            self.features.insert("gpu");
        }
        if self.full_backend {
            return self.features.len() != before;
        }
        if crates.shader || crates.gpu {
            self.features.insert("shader");
        }
        if crates.updater {
            self.features.insert("updater");
        }
        if crates.websocket {
            self.features.insert("websocket");
        }
        if crates.math {
            self.features.insert("math");
        }
        if crates.emoji_picker {
            self.features.insert("emoji-picker");
            self.host.editors = true;
            self.host.clipboard = true;
            self.programmatic_clipboard_only = false;
            self.features.insert("clipboard");
        }
        if !matches!(self.ui, UiRegistration::RustApp) {
            if crates.editor {
                self.features.insert("editor");
            }
            if crates.rich_editor {
                self.features.insert("rich-editor");
            }
            if crates.plot {
                self.features.insert("plot");
            }
            if crates.term {
                self.features.insert("term");
            }
            if crates.highlight {
                self.features.insert("highlight");
            }
            if crates.editor || crates.rich_editor || crates.term {
                self.host.editors = true;
                self.host.clipboard = true;
                self.programmatic_clipboard_only = false;
                self.features.insert("clipboard");
            }
        }
        self.features.len() != before
    }

    /// Finalizes `self.host` after `ModuleMeta` (resolved crates + `nsh-extra`
    /// features + external providers) and `nsh.json` `"capabilities"` are known,
    /// and synchronizes Rust `clipboard` / `webview` features with `self.host`.
    ///
    /// Returns `true` if the Cargo feature set changed so `runner/Cargo.toml`
    /// must be rewritten before compiling `libnsh_platform_harmonyos.so`.
    pub(crate) fn resolve_host_features(
        &mut self,
        declared: &DeclaredCapabilities,
        crate_meta: &ModuleMeta,
        providers: &PlatformProviders,
        keep: &[String],
        dev: bool,
    ) -> bool {
        if dev {
            self.host = HostFeatures::all();
            self.host.push =
                crate_meta.push_enabled && (!declared.declared || declared.notifications);
            return false;
        }
        if self.full_backend {
            let mut host = HostFeatures::all();
            // `speech`, `location`, `camera`, `photos`, `push`, and `share` require explicit
            // `nsh-extra` Cargo features or external providers, so even full-backend builds omit
            // their HMS providers and permission wrappers unless configured.
            host.speech = crate_meta.speech_enabled
                || providers.speech.is_some()
                || providers.all.is_some()
                || keep.iter().any(|f| f == "speech");
            host.location = crate_meta.location_enabled || keep.iter().any(|f| f == "location");
            host.share = crate_meta.share_enabled
                || providers.share.is_some()
                || providers.all.is_some()
                || keep.iter().any(|f| f == "share");
            host.camera = crate_meta.camera_enabled || keep.iter().any(|f| f == "camera");
            host.photos = crate_meta.photos_enabled || keep.iter().any(|f| f == "photos");
            host.push = crate_meta.push_enabled;
            if declared.declared {
                apply_declared_ceilings(&mut host, declared, false);
            }
            self.host = host;
            return false;
        }

        if crate_meta.speech_enabled || providers.speech.is_some() || providers.all.is_some() {
            self.host.speech = true;
        }
        if crate_meta.location_enabled {
            self.host.location = true;
        }
        if crate_meta.camera_enabled {
            self.host.camera = true;
        }
        if crate_meta.photos_enabled {
            self.host.photos = true;
        }
        if crate_meta.share_enabled || providers.share.is_some() || providers.all.is_some() {
            self.host.share = true;
        }
        // `Push` only exists when `nsh-extra` is linked with feature `push`;
        // without it, omit `NativePush.ets` so `createPush()` stays undefined
        // and never reports push available to Rust.
        self.host.push = crate_meta.push_enabled;
        if providers.tray.is_some() || providers.all.is_some() {
            self.host.tray = true;
        }
        if providers.trash.is_some() || providers.all.is_some() {
            self.host.trash = true;
        }
        if declared.declared && declared.webview {
            self.host.webview = true;
        }
        if self.host.editors {
            self.host.clipboard = true;
            self.programmatic_clipboard_only = false;
        }
        if declared.declared {
            apply_declared_ceilings(&mut self.host, declared, self.programmatic_clipboard_only);
        }

        let before = self.features.clone();
        if self.host.clipboard {
            self.features.insert("clipboard");
        } else {
            self.features.remove("clipboard");
        }
        if self.host.webview {
            self.features.insert("webview");
        } else {
            self.features.remove("webview");
        }
        self.features != before
    }

    /// Whether `MountItem::GpuView` (`wgpu` / `nsh-gpu`) is enabled.
    pub(crate) fn has_gpu(&self) -> bool {
        self.features.contains("gpu")
    }

    /// Ordered Cargo feature names to enable on `nsh-platform-harmonyos`.
    pub(crate) fn backend_features(&self) -> Vec<&'static str> {
        if self.full_backend {
            let mut out = vec!["backend"];
            if self.has_gpu() {
                out.push("gpu");
            }
            return out;
        }
        FEATURE_ORDER
            .iter()
            .copied()
            .filter(|f| self.features.contains(f))
            .collect()
    }
}

fn scan_tsx_build(build_dir: &Path) -> Option<(NativeUse, JsBundleHints)> {
    if !build_dir.join("bundle.js").is_file() {
        return None;
    }
    let entries = fs::read_dir(build_dir).ok()?;
    let mut js_files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext == "js")
        {
            js_files.push(path);
        }
    }
    js_files.sort();
    let mut uses = NativeUse::default();
    let mut hints = JsBundleHints::default();
    for path in js_files {
        let code = fs::read_to_string(&path).ok()?;
        // After rolldown bundling, every remaining bare module specifier is
        // a native NSH / stdlib / `#[native_module]` import.
        uses.add(&code, |spec| {
            !spec.starts_with('.') && !spec.starts_with('/')
        });
        hints.scan(&code);
    }
    Some((uses, hints))
}

fn imported_has(uses: &NativeUse, module: &str, predicate: impl Fn(&str) -> bool) -> bool {
    uses.imports.get(module).is_some_and(|imp| match imp {
        Imported::All => true,
        Imported::Names(names) => names.iter().any(|n| predicate(n.as_str())),
    })
}

fn apply_declared_ceilings(
    host: &mut HostFeatures,
    declared: &DeclaredCapabilities,
    programmatic_clipboard_only: bool,
) {
    if !declared.webview {
        host.webview = false;
    }
    if !declared.notifications {
        host.notifications = false;
        host.push = false;
    }
    if !declared.picker {
        host.picker = false;
        host.photos = false;
    }
    if !declared.share {
        host.share = false;
    }
    if !declared.speech {
        host.speech = false;
    }
    if !declared.application {
        host.tray = false;
        host.system_quit = false;
    }
    if !declared.clipboard && programmatic_clipboard_only {
        host.clipboard = false;
    }
}

fn apply_rust_hints(
    features: &mut BTreeSet<&'static str>,
    host: &mut HostFeatures,
    hints: RustSourceHints,
) {
    if hints.editors {
        host.editors = true;
        host.clipboard = true;
        features.insert("clipboard");
    }
    if hints.clipboard {
        host.clipboard = true;
        features.insert("clipboard");
    }
    if hints.webview {
        host.webview = true;
        features.insert("webview");
    }
    if hints.notifications {
        host.notifications = true;
    }
    if hints.picker {
        host.picker = true;
    }
    if hints.tray {
        host.tray = true;
    }
    if hints.trash {
        host.trash = true;
    }
    if hints.system_quit {
        host.system_quit = true;
    }
    if hints.gpu {
        features.insert("gpu");
        features.insert("shader");
    }
}

fn apply_direct_keep_features(
    features: &mut BTreeSet<&'static str>,
    host: &mut HostFeatures,
    keep: &[String],
) {
    for item in keep {
        match item.as_str() {
            "js" => {
                features.insert("js");
            }
            "clipboard" => {
                features.insert("clipboard");
                host.clipboard = true;
            }
            "webview" | "web-view" | "web_view" => {
                features.insert("webview");
                host.webview = true;
            }
            "editors" | "input" => {
                features.insert("clipboard");
                host.editors = true;
                host.clipboard = true;
            }
            "speech" => {
                host.speech = true;
            }
            "location" => {
                host.location = true;
            }
            "camera" => {
                host.camera = true;
            }
            "photos" => {
                host.photos = true;
            }
            "share" => {
                host.share = true;
            }
            "push" => {
                host.push = true;
            }
            "notifications" | "notification" => {
                host.notifications = true;
            }
            "picker" | "file-dialog" | "file_dialog" => {
                host.picker = true;
            }
            "tray" => {
                host.tray = true;
            }
            "trash" => {
                host.trash = true;
            }
            "system-quit" | "system_quit" => {
                host.system_quit = true;
            }
            "shader" => {
                features.insert("shader");
            }
            "gpu" => {
                features.insert("gpu");
                features.insert("shader");
            }
            "updater" => {
                features.insert("updater");
            }
            "editor" | "diff" => {
                features.insert("editor");
                features.insert("highlight");
                features.insert("clipboard");
                host.editors = true;
                host.clipboard = true;
            }
            "emoji-picker" | "emoji_picker" => {
                features.insert("emoji-picker");
                features.insert("clipboard");
                host.editors = true;
                host.clipboard = true;
            }
            "highlight" => {
                features.insert("highlight");
            }
            "math" => {
                features.insert("math");
            }
            "plot" => {
                features.insert("plot");
            }
            "rich-editor" | "rich_editor" => {
                features.insert("rich-editor");
                features.insert("highlight");
                features.insert("math");
                features.insert("clipboard");
                host.editors = true;
                host.clipboard = true;
            }
            "text-view" | "text_view" => {
                features.insert("highlight");
                features.insert("math");
                features.insert("clipboard");
                host.clipboard = true;
            }
            "data-table" | "data_table" => {
                features.insert("clipboard");
                host.clipboard = true;
            }
            "term" => {
                features.insert("term");
                features.insert("clipboard");
                host.editors = true;
                host.clipboard = true;
            }
            "zlib" => {
                features.insert("zlib");
            }
            "crypto" => {
                features.insert("crypto");
            }
            "websocket" => {
                features.insert("websocket");
            }
            _ => {}
        }
    }
}

fn apply_keep_parts(wanted_parts: &mut BTreeSet<&'static str>, keep: &[String]) {
    for item in keep {
        match item.as_str() {
            "editor" | "diff" => {
                wanted_parts.insert("editor");
                wanted_parts.insert("diff");
            }
            "rich-editor" | "rich_editor" => {
                wanted_parts.insert("rich_editor");
            }
            "plot" => {
                wanted_parts.insert("plot");
            }
            "term" => {
                wanted_parts.insert("term");
            }
            "emoji-picker" | "emoji_picker" => {
                wanted_parts.insert("emoji_picker");
            }
            "text-view" | "text_view" => {
                wanted_parts.insert("text_view");
            }
            "data-table" | "data_table" => {
                wanted_parts.insert("data_table");
            }
            _ => {}
        }
    }
}

fn needs_base_core(uses: &NativeUse, has_linked_rust_crates: bool) -> bool {
    has_linked_rust_crates
        || uses.scrollbar_theme
        || uses.imports.keys().any(|module| {
            module == nsh_base::SPECIFIER
                || module.starts_with(&format!("{}/", nsh_base::SPECIFIER))
        })
}

fn set_exports(set: &nsh_core::element::Registry) -> BTreeSet<String> {
    let mut names: BTreeSet<String> = set.specs().iter().map(|s| s.export.to_string()).collect();
    names.extend(set.class_specs().iter().map(|c| c.name.to_owned()));
    names.extend(set.module_specs().iter().map(|m| m.name.to_owned()));
    names.extend(set.native_value_names().iter().map(|n| (*n).to_owned()));
    names
}

fn part_of(name: &str) -> Option<&'static str> {
    static PARTS: OnceLock<Vec<(&'static str, BTreeSet<String>)>> = OnceLock::new();
    let parts = PARTS.get_or_init(|| {
        let core = set_exports(&nsh_base::registry_of([
            nsh_base::parts::core as nsh_base::parts::Part
        ]));
        nsh_base::parts::ALL
            .iter()
            .filter(|(part_name, _)| *part_name != "core")
            .map(|(part_name, part)| {
                let set =
                    nsh_base::registry_of([nsh_base::parts::core as nsh_base::parts::Part, *part]);
                let names = set_exports(&set)
                    .into_iter()
                    .filter(|export| !core.contains(export))
                    .collect();
                (*part_name, names)
            })
            .collect()
    });
    parts
        .iter()
        .find(|(_, names)| names.contains(name))
        .map(|(part, _)| *part)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn analyze_code(code: &str) -> Plan {
        let mut uses = NativeUse::default();
        uses.add(code, |spec| {
            !spec.starts_with('.') && !spec.starts_with('/')
        });
        let mut hints = JsBundleHints::default();
        hints.scan(code);
        Plan::from_native_use_with_hints_and_keep(&uses, hints, false, &[])
    }

    #[test]
    fn minimal_tsx_bundle_links_only_js_and_prunes_all_optional_host_capabilities() {
        let plan = analyze_code(
            r#"import { element, mount } from "nsh:rt";
               import { signal } from "nsh";
               const s = signal(0);
               mount(() => element("view"));"#,
        );
        assert!(!plan.full_backend);
        assert_eq!(plan.backend_features(), vec!["js"]);
        assert_eq!(plan.ui, UiRegistration::Parts(vec![]));
        assert_eq!(plan.host, HostFeatures::none());
    }

    #[test]
    fn selective_tsx_imports_enable_matching_parts_and_features() {
        let plan = analyze_code(
            r#"import { Button, Sheet, TextView, EmojiPicker } from "nsh/base";
               import { Plot } from "nsh/base/plot";
               import { gzipSync } from "zlib";
               import { Shader } from "nsh";
               const ws = new WebSocket("wss://example.com");
               const id = crypto.randomUUID();"#,
        );
        assert!(!plan.full_backend);
        assert_eq!(
            plan.backend_features(),
            vec![
                "js",
                "clipboard",
                "shader",
                "emoji-picker",
                "highlight",
                "math",
                "plot",
                "zlib",
                "crypto",
                "websocket",
            ]
        );
        assert_eq!(
            plan.ui,
            UiRegistration::Parts(vec![
                "core",
                "overlays",
                "emoji_picker",
                "text_view",
                "plot"
            ])
        );
        assert!(plan.host.editors);
        assert!(plan.host.clipboard);
        assert!(!plan.host.webview);
        assert!(!plan.host.speech);
        assert!(!plan.host.notifications);
        assert!(!plan.host.picker);
        assert!(!plan.host.share);
        assert!(!plan.host.tray);
    }

    #[test]
    fn host_capabilities_track_editor_input_clipboard_webview_notifications_picker_tray() {
        let editor = analyze_code(r#"import { Editor } from "nsh/base"; Editor;"#);
        assert!(editor.host.editors);
        assert!(editor.host.clipboard);
        assert!(editor.backend_features().contains(&"clipboard"));
        assert!(!editor.host.webview);

        let raw_input = analyze_code(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("input"));"#,
        );
        assert!(raw_input.host.editors);
        assert!(raw_input.host.clipboard);
        assert!(raw_input.backend_features().contains(&"clipboard"));

        let clipboard_only =
            analyze_code(r#"import { Clipboard } from "nsh"; Clipboard.readText();"#);
        assert!(clipboard_only.host.clipboard);
        assert!(!clipboard_only.host.editors);
        assert!(clipboard_only.backend_features().contains(&"clipboard"));

        let selectable_text = analyze_code(
            r#"import { element, prop } from "nsh:rt";
               const el = element("text"); prop(el, "selectable", true);"#,
        );
        assert!(selectable_text.host.clipboard);
        assert!(!selectable_text.host.editors);

        let webview = analyze_code(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("webview"));"#,
        );
        assert!(webview.host.webview);
        assert!(webview.backend_features().contains(&"webview"));
        assert!(!webview.host.clipboard);

        let services = analyze_code(
            r#"import { Notifications, Picker, Share, Speech } from "nsh";
               import { Tray } from "nsh/desktop";
               Notifications; Picker; Share; Speech; Tray;"#,
        );
        assert!(services.host.notifications);
        assert!(services.host.picker);
        assert!(services.host.share);
        assert!(services.host.speech);
        assert!(services.host.tray);
        assert!(!services.host.clipboard);
        assert!(!services.host.editors);
        assert!(!services.host.webview);
    }

    #[test]
    fn declared_capabilities_enforce_sandbox_ceilings() {
        let mut plan = analyze_code(
            r#"import { Clipboard, Notifications, Picker, WebView } from "nsh";
               import { Tray } from "nsh/desktop";
               Clipboard; Notifications; Picker; WebView; Tray;"#,
        );
        let declared = DeclaredCapabilities::from_json(&serde_json::json!({
            "capabilities": {
                "notifications": true
            }
        }));
        let changed = plan.resolve_host_features(
            &declared,
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(changed);
        assert!(plan.host.notifications);
        assert!(!plan.host.clipboard);
        assert!(!plan.host.webview);
        assert!(!plan.host.picker);
        assert!(!plan.host.tray);
        assert!(!plan.backend_features().contains(&"clipboard"));
        assert!(!plan.backend_features().contains(&"webview"));
    }

    #[test]
    fn dynamic_import_or_updater_falls_back_to_full_backend() {
        let dynamic = analyze_code(r#"const m = "zlib"; export const p = import(m);"#);
        assert!(dynamic.full_backend);
        assert_eq!(dynamic.backend_features(), vec!["backend"]);
        assert_eq!(dynamic.ui, UiRegistration::Full);

        let updater = analyze_code(r#"import { check } from "nsh/updater"; check();"#);
        assert!(updater.full_backend);
        assert_eq!(updater.backend_features(), vec!["backend"]);
    }

    #[test]
    fn namespace_base_import_keeps_all_base_parts_while_pruning_stdlib() {
        let plan = analyze_code(
            r#"import * as base from "nsh/base";
               console.log(Object.keys(base));"#,
        );
        assert!(!plan.full_backend);
        assert_eq!(plan.ui, UiRegistration::Full);
        assert!(plan.host.editors);
        assert!(plan.host.clipboard);
        assert!(!plan.backend_features().contains(&"zlib"));
        assert!(!plan.backend_features().contains(&"crypto"));
        assert!(!plan.backend_features().contains(&"shader"));
    }

    #[test]
    fn rust_app_plan_omits_js_and_merges_resolved_crate_features() {
        let mut plan = Plan::for_rust_app(None, &[]);
        assert_eq!(plan.backend_features(), Vec::<&str>::new());
        assert_eq!(plan.ui, UiRegistration::RustApp);
        assert_eq!(plan.host, HostFeatures::none());

        let changed = plan.merge_crate_features(&CrateFeatures {
            shader: true,
            websocket: true,
            ..Default::default()
        });
        assert!(changed);
        assert_eq!(plan.backend_features(), vec!["shader", "websocket"]);
        assert_eq!(plan.host, HostFeatures::none());
        assert!(!plan.merge_crate_features(&CrateFeatures {
            shader: true,
            websocket: true,
            ..Default::default()
        }));

        let kept = Plan::for_rust_app(None, &["math".into(), "rich-editor".into()]);
        assert_eq!(
            kept.backend_features(),
            vec!["clipboard", "highlight", "math", "rich-editor"]
        );
        assert!(kept.host.editors);
        assert!(kept.host.clipboard);
    }

    #[test]
    fn rust_source_scanner_detects_direct_primitives_without_comment_false_positives() {
        let mut clean = RustSourceHints::default();
        clean.scan_code(
            "// Do not call input() or web_view() here.\n\
             fn app() { let _ = my_input(1); view().child(text(\"hi\")); }",
        );
        assert!(!clean.editors);
        assert!(!clean.clipboard);
        assert!(!clean.webview);

        let mut active = RustSourceHints::default();
        active.scan_code(
            "fn app() { let _ = input(val); let _ = web_view(); let _ = move_to_trash(p); }",
        );
        assert!(active.editors);
        assert!(active.webview);
        assert!(active.trash);
        assert!(!active.notifications);
    }

    #[test]
    fn rich_editor_keeps_highlight_and_math_and_named_features_keep_parts() {
        let rich = analyze_code(r#"import { RichEditor } from "nsh/base"; RichEditor;"#);
        assert_eq!(
            rich.backend_features(),
            vec!["js", "clipboard", "highlight", "math", "rich-editor"]
        );
        assert_eq!(rich.ui, UiRegistration::Parts(vec!["core", "rich_editor"]));
        assert!(rich.host.editors);
        assert!(rich.host.clipboard);

        let mut uses = NativeUse::default();
        uses.add(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("view"));"#,
            |s| !s.starts_with('.') && !s.starts_with('/'),
        );
        let kept = Plan::from_native_use_with_keep(
            &uses,
            false,
            &["plot".into(), "editor".into(), "crypto".into()],
        );
        assert_eq!(
            kept.backend_features(),
            vec!["js", "clipboard", "editor", "highlight", "plot", "crypto"]
        );
        assert_eq!(
            kept.ui,
            UiRegistration::Parts(vec!["core", "editor", "diff", "plot"])
        );
        assert!(kept.host.editors);
        assert!(kept.host.clipboard);
    }

    #[test]
    fn menu_bar_from_nsh_base_is_discovered_by_part_table() {
        let plan = analyze_code(r#"import { MenuBar } from "nsh/base"; MenuBar;"#);
        assert!(!plan.full_backend);
        assert_eq!(plan.backend_features(), vec!["js"]);
        assert!(matches!(plan.ui, UiRegistration::Parts(ref parts) if parts.contains(&"core")));
        assert_eq!(plan.host, HostFeatures::none());
    }

    #[test]
    fn minified_release_bundle_backtick_hints_keep_editors_and_clipboard() {
        let input =
            analyze_code(r#"import{element as r,mount as s}from"nsh:rt";s(()=>r(`input`));"#);
        assert!(input.host.editors);
        assert!(input.host.clipboard);
        assert!(input.backend_features().contains(&"clipboard"));

        let selectable = analyze_code(
            r#"import{element as r,prop as a}from"nsh:rt";let e=r(`text`);a(e,`selectable`,!0);"#,
        );
        assert!(selectable.host.clipboard);
        assert!(!selectable.host.editors);
        assert!(selectable.backend_features().contains(&"clipboard"));

        let paste = analyze_code(
            r#"import{element as r,prop as a}from"nsh:rt";let e=r(`view`);a(e,`onPaste`,()=>{});"#,
        );
        assert!(paste.host.clipboard);
        assert!(!paste.host.editors);
        assert!(paste.backend_features().contains(&"clipboard"));

        let clean = analyze_code(
            r#"import{element as r,text as o}from"nsh:rt";r(`view`);o(`Enter input`);"#,
        );
        assert_eq!(clean.host, HostFeatures::none());
    }

    #[test]
    fn rust_app_ignores_default_nsh_base_crate_features_for_editors_and_clipboard() {
        let mut plan = Plan::for_rust_app(None, &[]);
        let defaults = CrateFeatures {
            editor: true,
            rich_editor: true,
            plot: true,
            term: true,
            highlight: true,
            ..Default::default()
        };
        assert!(!plan.merge_crate_features(&defaults));
        assert_eq!(plan.backend_features(), Vec::<&str>::new());
        assert_eq!(plan.host, HostFeatures::none());

        let mut opt_in = Plan::for_rust_app(None, &[]);
        assert!(opt_in.merge_crate_features(&CrateFeatures {
            emoji_picker: true,
            ..Default::default()
        }));
        assert_eq!(opt_in.backend_features(), vec!["clipboard", "emoji-picker"]);
        assert!(opt_in.host.editors);
        assert!(opt_in.host.clipboard);

        let mut tsx = analyze_code(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("view"));"#,
        );
        assert!(tsx.merge_crate_features(&CrateFeatures {
            editor: true,
            ..Default::default()
        }));
        assert!(tsx.backend_features().contains(&"editor"));
        assert!(tsx.backend_features().contains(&"clipboard"));
        assert!(tsx.host.editors);
        assert!(tsx.host.clipboard);
    }

    #[test]
    fn pickers_part_enables_editors_and_clipboard() {
        for component in ["TimeField", "DatePicker"] {
            let plan = analyze_code(&format!(
                r#"import {{ {component} }} from "nsh/base"; {component};"#
            ));
            assert_eq!(plan.ui, UiRegistration::Parts(vec!["core", "pickers"]));
            assert!(plan.host.editors, "{component} must keep NativeEditors");
            assert!(plan.host.clipboard, "{component} must keep clipboard");
            assert!(plan.backend_features().contains(&"clipboard"));
        }
    }

    #[test]
    fn rust_source_scanner_covers_nsh_08_apis_without_method_false_positives() {
        for (expected, snippet) in [
            (
                "picker",
                "fn f() { let _ = pick_paths(OpenDialog::files()); let _ = pick_save_path(SaveDialog::new()); }",
            ),
            (
                "notifications",
                "fn f() { close_notification(\"id\"); close_all_notifications(); let _ = next_notification_press(); }",
            ),
            (
                "editors",
                "fn f() { let _ = (number_input(), otp_input(), time_field(), date_picker(), select(), combobox(), color_field(), color_picker(), emoji_picker(), diff_view(), rich_editor(), terminal(), command(), editor()); }",
            ),
            (
                "clipboard",
                "fn f() { let _ = (text_view(\"hi\"), data_table()); }",
            ),
            (
                "webview",
                "fn f() { let _ = (web_view_html(\"<p>hi</p>\"), web_view_available()); }",
            ),
            ("tray", "fn f() { let _ = tray().tooltip(\"t\"); }"),
            (
                "system_quit",
                "fn f() { set_quit_request_options(QuitRequestOptions::default().system(true)); }",
            ),
            ("gpu", "fn f() { let _ = gpu_view().renderer(Scene::new); }"),
        ] {
            let mut hints = RustSourceHints::default();
            hints.scan_code(snippet);
            match expected {
                "picker" => assert!(hints.picker, "{snippet}"),
                "notifications" => assert!(hints.notifications, "{snippet}"),
                "editors" => assert!(hints.editors, "{snippet}"),
                "clipboard" => assert!(hints.clipboard, "{snippet}"),
                "webview" => assert!(hints.webview, "{snippet}"),
                "tray" => assert!(hints.tray, "{snippet}"),
                "system_quit" => assert!(hints.system_quit, "{snippet}"),
                "gpu" => assert!(hints.gpu, "{snippet}"),
                _ => unreachable!(),
            }
        }

        // TSX `gpuView` import and `nsh-gpu` crate dependency enable the optional `gpu` feature.
        let mut uses = NativeUse::default();
        uses.add(
            r#"import { gpuView } from "nsh"; const G = gpuView("demo/scene");"#,
            |spec| !spec.starts_with('.'),
        );
        let tsx_plan = Plan::from_native_use_with_keep(&uses, true, &[]);
        assert!(tsx_plan.has_gpu());
        assert!(tsx_plan.backend_features().contains(&"gpu"));
        assert!(tsx_plan.backend_features().contains(&"shader"));

        let mut full_plan = Plan::full();
        assert!(!full_plan.has_gpu());
        assert_eq!(full_plan.backend_features(), vec!["backend"]);
        assert!(full_plan.merge_crate_features(&CrateFeatures {
            gpu: true,
            ..CrateFeatures::default()
        }));
        assert!(full_plan.has_gpu());
        assert_eq!(full_plan.backend_features(), vec!["backend", "gpu"]);

        let mut clean = RustSourceHints::default();
        clean.scan_code(
            "use nsh_core::prelude::*;\n\
             use nsh_base::theme;\n\
             fn app() -> impl IntoElement {\n\
                 let _ = alert_dialog().input(AlertDialogInput::new());\n\
                 let _ = items.select(0);\n\
                 let _ = std::process::Command::new(\"ls\");\n\
                 let count = signal(0_u32);\n\
                 view().bg(move || theme().background).child(text(move || format!(\"Count: {}\", count.get())))\n\
             }",
        );
        assert_eq!(clean, RustSourceHints::default());
    }

    #[test]
    fn full_with_gpu_hints_and_updater_preserve_gpu_without_affecting_bare_apps() {
        let root = std::env::temp_dir().join(format!("nsh-prune-gpu-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);

        let bare_build = root.join("bare-build");
        fs::create_dir_all(&bare_build).unwrap();
        fs::write(
            bare_build.join("bundle.js"),
            r#"import { View, Text } from "nsh"; export default () => null;"#,
        )
        .unwrap();
        let bare_full = Plan::full_with_gpu_hints(Some(&bare_build), &[], &[]);
        assert!(!bare_full.has_gpu());
        assert_eq!(bare_full.backend_features(), vec!["backend"]);

        let gpu_build = root.join("gpu-build");
        fs::create_dir_all(gpu_build.join("assets")).unwrap();
        fs::write(
            gpu_build.join("bundle.js"),
            r#"import { gpuView } from "nsh"; const G = gpuView("demo/scene");"#,
        )
        .unwrap();
        let tsx_full = Plan::full_with_gpu_hints(Some(&gpu_build), &[], &[]);
        assert!(tsx_full.has_gpu());
        assert_eq!(tsx_full.backend_features(), vec!["backend", "gpu"]);

        fs::write(gpu_build.join("assets").join("nsh-updater.json"), "{}").unwrap();
        let updater_tsx = Plan::for_tsx_build(&gpu_build, false, &[], &[]);
        assert!(updater_tsx.full_backend);
        assert!(updater_tsx.has_gpu());

        let updater_keep =
            Plan::for_tsx_build(&bare_build, false, &[], &["updater".into(), "gpu".into()]);
        assert!(updater_keep.full_backend);
        assert!(updater_keep.has_gpu());

        let rust_dir = root.join("rust-gpu");
        fs::create_dir_all(rust_dir.join("src")).unwrap();
        fs::write(
            rust_dir.join("src").join("lib.rs"),
            "fn view() { let _ = gpu_view().renderer(Scene::new); }",
        )
        .unwrap();
        let rust_keep_backend = Plan::for_rust_app(Some(&rust_dir), &["backend".into()]);
        assert!(rust_keep_backend.full_backend);
        assert!(rust_keep_backend.has_gpu());

        let bare_keep_gpu = Plan::for_tsx_build(&bare_build, false, &[], &["gpu".into()]);
        assert!(bare_keep_gpu.has_gpu());
        assert!(bare_keep_gpu.backend_features().contains(&"shader"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn location_host_feature_tracks_imports_keep_crate_meta_and_dev() {
        let bare = analyze_code(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("view"));"#,
        );
        assert!(!bare.host.location);

        let imported = analyze_code(r#"import { Location } from "nsh-extra"; Location.current();"#);
        assert!(imported.host.location);

        let kept = Plan::for_rust_app(None, &["location".into()]);
        assert!(kept.host.location);

        let mut from_crate = Plan::for_rust_app(None, &[]);
        assert!(!from_crate.host.location);
        let mut loc_meta = ModuleMeta::default();
        loc_meta.location_enabled = true;
        from_crate.resolve_host_features(
            &DeclaredCapabilities::default(),
            &loc_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(from_crate.host.location);

        let mut full_pruned = Plan::full();
        full_pruned.resolve_host_features(
            &DeclaredCapabilities::default(),
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(!full_pruned.host.location);

        let mut full_dev = Plan::full();
        full_dev.resolve_host_features(
            &DeclaredCapabilities::default(),
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            true,
        );
        assert!(full_dev.host.location);
    }

    #[test]
    fn camera_host_feature_activates_from_import_keep_crate_meta_or_dev() {
        let bare = analyze_code(r#"import { View } from "nsh"; View;"#);
        assert!(!bare.host.camera);

        let imported = analyze_code(r#"import { Camera } from "nsh-extra"; Camera.available();"#);
        assert!(imported.host.camera);

        let kept_rust = Plan::for_rust_app(None, &["camera".into()]);
        assert!(kept_rust.host.camera);

        let mut from_meta = Plan::for_rust_app(None, &[]);
        let mut meta = ModuleMeta::default();
        meta.camera_enabled = true;
        from_meta.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(from_meta.host.camera);

        let mut full_without_camera = Plan::full();
        full_without_camera.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(!full_without_camera.host.camera);

        let mut full_with_meta = Plan::full();
        full_with_meta.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(full_with_meta.host.camera);

        let mut dev_plan = Plan::for_rust_app(None, &[]);
        dev_plan.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            true,
        );
        assert!(dev_plan.host.camera);
    }

    #[test]
    fn photos_host_feature_follows_nsh_extra_and_respects_picker_capability_ceiling() {
        let mut plan = analyze_code(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("view"));"#,
        );
        assert!(!plan.host.photos);

        let mut photos_meta = ModuleMeta::default();
        photos_meta.photos_enabled = true;
        let unrestricted = DeclaredCapabilities::unrestricted();
        plan.resolve_host_features(
            &unrestricted,
            &photos_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(plan.host.photos);

        // When capabilities are explicitly declared without `"picker": true`,
        // `photos` is pruned because `nsh-extra/photos` is guarded by `"picker"`.
        let denied_picker = DeclaredCapabilities::from_json(&serde_json::json!({
            "capabilities": { "notifications": true }
        }));
        plan.resolve_host_features(
            &denied_picker,
            &photos_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(!plan.host.photos);

        // With `"picker": true`, `photos` stays enabled even on full-backend builds.
        let allowed_picker = DeclaredCapabilities::from_json(&serde_json::json!({
            "capabilities": { "picker": true }
        }));
        let mut full = Plan::full();
        full.resolve_host_features(
            &allowed_picker,
            &photos_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(full.host.photos);

        let mut full_without_photos = Plan::full();
        full_without_photos.resolve_host_features(
            &allowed_picker,
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(!full_without_photos.host.photos);

        let mut full_denied = Plan::full();
        full_denied.resolve_host_features(
            &denied_picker,
            &photos_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(!full_denied.host.photos);
    }

    #[test]
    fn push_host_feature_follows_extra_import_providers_keep_and_notifications_ceiling() {
        let bare = analyze_code(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("view"));"#,
        );
        assert!(!bare.host.push);

        let extra_import = analyze_code(r#"import { Push } from "nsh-extra"; Push.available();"#);
        assert!(extra_import.host.push);

        // Full-backend builds still omit `push` unless explicitly enabled via
        // `nsh-extra/push`, external provider, or `keep`.
        let mut full = Plan::full();
        full.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(!full.host.push);

        let mut push_meta = ModuleMeta::default();
        push_meta.push_enabled = true;

        let mut full_extra = Plan::full();
        full_extra.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &push_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(full_extra.host.push);

        // Without `nsh-extra/push` in the resolved Cargo graph, `resolve_host_features`
        // keeps `host.push` off even if `providers.push`, `providers.all`, or `keep: ["push"]`
        // is present so `createPush()` never reports push available without `nsh-extra/push`.
        let mut without_crate = bare.clone();
        without_crate.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &ModuleMeta::default(),
            &PlatformProviders {
                push: Some("@acme/push".into()),
                ..PlatformProviders::default()
            },
            &["push".into()],
            false,
        );
        assert!(!without_crate.host.push);

        // When `nsh-extra/push` IS present, `providers.push` / `keep` preserves `host.push`.
        let mut with_crate_and_provider = bare.clone();
        with_crate_and_provider.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &push_meta,
            &PlatformProviders {
                push: Some("@acme/push".into()),
                ..PlatformProviders::default()
            },
            &[],
            false,
        );
        assert!(with_crate_and_provider.host.push);

        // Explicit `keep: ["push"]` sets initial `host.push` before crate resolution.
        let mut uses = NativeUse::default();
        uses.add(
            r#"import { element, mount } from "nsh:rt"; mount(() => element("view"));"#,
            |s| !s.starts_with('.'),
        );
        let kept = Plan::from_native_use_with_keep(&uses, false, &["push".into()]);
        assert!(kept.host.push);

        // Declared `capabilities` without `notifications: true` enforces ceiling on `push`.
        let denied = DeclaredCapabilities::from_json(&serde_json::json!({
            "capabilities": { "clipboard": true }
        }));
        let mut gated = extra_import.clone();
        gated.resolve_host_features(
            &denied,
            &push_meta,
            &PlatformProviders {
                push: Some("@acme/push".into()),
                ..PlatformProviders::default()
            },
            &["push".into()],
            false,
        );
        assert!(!gated.host.push);
        assert!(!gated.host.notifications);

        // `dev` mode must NOT leak `host.push` into apps without `nsh-extra/push`.
        let mut dev_without_crate = bare.clone();
        dev_without_crate.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &ModuleMeta::default(),
            &PlatformProviders::default(),
            &[],
            true,
        );
        assert!(!dev_without_crate.host.push);

        let mut dev_with_crate = bare.clone();
        dev_with_crate.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &push_meta,
            &PlatformProviders::default(),
            &[],
            true,
        );
        assert!(dev_with_crate.host.push);

        let mut dev_denied_cap = bare.clone();
        dev_denied_cap.resolve_host_features(
            &denied,
            &push_meta,
            &PlatformProviders::default(),
            &[],
            true,
        );
        assert!(!dev_denied_cap.host.push);

        // Declared `capabilities.notifications: true` preserves `push`.
        let allowed = DeclaredCapabilities::from_json(&serde_json::json!({
            "capabilities": { "notifications": true }
        }));
        let mut permitted = extra_import;
        permitted.resolve_host_features(
            &allowed,
            &push_meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(permitted.host.push);
    }

    #[test]
    fn share_keep_and_crate_meta_enable_share_without_speech() {
        let kept_rust = Plan::for_rust_app(None, &["share".into()]);
        assert!(kept_rust.backend_features().is_empty());
        assert!(kept_rust.host.share);
        assert!(!kept_rust.host.speech);

        let kept_full = Plan::full_with_gpu_hints(None, &[], &["share".into()]);
        assert_eq!(kept_full.backend_features(), vec!["backend"]);

        let mut from_meta = Plan::for_rust_app(None, &[]);
        assert!(!from_meta.host.share);
        let mut meta = ModuleMeta::default();
        meta.share_enabled = true;
        from_meta.resolve_host_features(
            &DeclaredCapabilities::unrestricted(),
            &meta,
            &PlatformProviders::default(),
            &[],
            false,
        );
        assert!(from_meta.host.share);
        assert!(!from_meta.host.speech);
    }
}
