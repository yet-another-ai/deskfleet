//! Shared Lucide vector icons, surface color tokens, and locale lookup.

use std::collections::HashMap;
use std::sync::OnceLock;

#[cfg(test)]
pub(crate) use deskfleet_viewer_controls::icons::icon;
#[cfg(test)]
use nsh_core::prelude::*;

#[derive(Clone, Copy)]
pub(crate) struct Palette {
    #[cfg_attr(
        any(target_os = "android", target_os = "ios", target_env = "ohos"),
        allow(dead_code)
    )]
    pub(crate) surface: u32,
    #[cfg(test)]
    pub(crate) muted: u32,
}

impl Palette {
    #[cfg_attr(
        any(target_os = "android", target_os = "ios", target_env = "ohos"),
        allow(dead_code)
    )]
    pub(crate) fn new(dark: bool) -> Self {
        // packages/components/src/theme-tokens.css owns these design tokens.
        if dark {
            Self {
                surface: 0x1f222a,
                #[cfg(test)]
                muted: 0xa3a9b7,
            }
        } else {
            Self {
                surface: 0xffffff,
                #[cfg(test)]
                muted: 0x596173,
            }
        }
    }
}

#[cfg_attr(
    any(target_os = "android", target_os = "ios", target_env = "ohos"),
    allow(dead_code)
)]
pub(crate) fn label(locale: Option<&str>, key: &str) -> String {
    static EN: OnceLock<HashMap<String, String>> = OnceLock::new();
    static ZH: OnceLock<HashMap<String, String>> = OnceLock::new();
    static JA: OnceLock<HashMap<String, String>> = OnceLock::new();
    let (slot, source) = match locale {
        Some(locale) if locale.starts_with("zh") => (
            &ZH,
            include_str!("../../../packages/components/locales/zh-cmn-Hans-CN.json"),
        ),
        Some(locale) if locale.starts_with("ja") => (
            &JA,
            include_str!("../../../packages/components/locales/ja-JP.json"),
        ),
        _ => (
            &EN,
            include_str!("../../../packages/components/locales/en-US.json"),
        ),
    };
    slot.get_or_init(|| {
        let mut locales: serde_json::Value =
            serde_json::from_str(source).expect("repository locale is valid JSON");
        serde_json::from_value(locales["desktop"].take()).expect("desktop translations are strings")
    })
    .get(key)
    .expect("desktop translation exists")
    .clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONTROL_ICONS: [&str; 26] = [
        "grip",
        "maximize",
        "minimize",
        "drawer",
        "settings",
        "unplug",
        "chevron",
        "check",
        "monitor",
        "pause",
        "play",
        "pointer",
        "trackpad",
        "keyboard",
        "terminal",
        "close",
        "collapse",
        "expand",
        "activity",
        "mouse",
        "zoom",
        "clipboard",
        "command",
        "eye",
        "refresh",
        "lock",
    ];

    #[component]
    fn ControlIcons() -> impl IntoElement {
        let mut row = view().flex_row();
        for name in CONTROL_ICONS {
            row = row.child(icon(name, Palette::new(true).muted, 16.));
        }
        row
    }

    #[test]
    fn native_control_icons_emit_drawings_on_first_mount() {
        use nsh_core::{ApproxTextEngine, Core, MountItem, canvas::CanvasOp, element::Root};

        let mut core = Core::new(ApproxTextEngine, size(px(320.), px(48.)));
        core.mount_root(&Root::of::<ControlIcons>());
        let mount = core.commit().expect("icon row mounted");
        let drawn = mount.items.iter().filter(|item| {
            matches!(item, MountItem::Canvas { drawing, .. }
                if drawing.ops.iter().any(|op| matches!(op, CanvasOp::Stroke(_))))
        });
        assert_eq!(drawn.count(), CONTROL_ICONS.len());
    }

    #[test]
    fn native_controls_use_the_shared_desktop_translations() {
        for locale in ["en-US", "zh-cmn-Hans-CN", "ja-JP"] {
            for key in [
                "settings",
                "display",
                "displayOption",
                "displayName",
                "control",
                "audio",
                "reverseScroll",
                "clipboard",
                "disconnect",
                "connect",
                "moveControls",
                "hackerKeyboard",
                "keyboardModifiersHint",
                "systemKeyboard",
                "autoKeyboard",
                "inputBoxPlaceholder",
                "passwordInputPlaceholder",
                "hideKeyboard",
                "terminalPaste",
                "dragMouse",
                "syncClipboard",
                "close",
                "collapseControls",
                "expandControls",
                "fullscreen",
                "exitFullscreen",
                "sendSecureAttention",
                "panelControl",
                "panelConfig",
                "panelMonitor",
                "viewOnly",
                "controlPaused",
                "sendInput",
                "sendInputHint",
                "viewOnlyHint",
                "allowControl",
                "inputWaiting",
                "touch",
                "touchDirect",
                "touchTrackpad",
                "pinchZoom",
                "zoom",
                "resetZoom",
                "mouse",
                "keyboard",
                "shortcuts",
                "clipboardSection",
                "session",
                "reconnect",
                "qualityWaiting",
                "qualityGood",
                "qualityFair",
                "qualityPoor",
                "bitrate",
                "frameRate",
                "packetLoss",
                "jitter",
                "resolution",
                "codec",
                "skippedFrames",
                "keyframeRequests",
                "packetsLost",
                "monitorHint",
                "hidePanel",
                "rotation",
                "enterDrawer",
                "exitDrawer",
            ] {
                assert!(!label(Some(locale), key).is_empty());
            }
        }
    }
}
