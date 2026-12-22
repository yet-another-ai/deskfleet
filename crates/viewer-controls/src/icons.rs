//! Shared Lucide vector icons for native and web NSH viewer controls.

use nsh_core::element::ImageSrc;
use nsh_core::prelude::*;

/// Parses a `#rrggbb` (or `rrggbb`) CSS hex color into an RGB `u32`, falling back to faint muted gray.
pub fn parse_rgb(css: &str) -> u32 {
    let hex = css.strip_prefix('#').unwrap_or(css);
    hex.get(..6)
        .and_then(|rgb| u32::from_str_radix(rgb, 16).ok())
        .unwrap_or(0x7c8393)
}

/// The same Lucide paths used by DesktopView.vue; see ../desktop-viewer/LICENSE-lucide.
pub fn icon(name: &str, color: u32, extent: f32) -> impl IntoElement + use<> {
    let paths = match name {
        "grip" => {
            r#"<circle cx="9" cy="5" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="19" r="1"/>"#
        }
        "maximize" => {
            r#"<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m13-5v3a2 2 0 0 1-2 2h-3"/>"#
        }
        "minimize" => {
            r#"<path d="M8 3v3a2 2 0 0 1-2 2H3m13-5v3a2 2 0 0 0 2 2h3M3 16h3a2 2 0 0 1 2 2v3m13-5h-3a2 2 0 0 0-2 2v3"/>"#
        }
        "drawer" => {
            r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 14h18m-11-6 2 2 2-2"/>"#
        }
        "settings" => {
            r#"<path d="M21 4h-7m-4 0H3m18 8h-9m-4 0H3m18 8h-5m-4 0H3M14 2v4M8 10v4m8 4v4"/>"#
        }
        "unplug" => {
            r#"<path d="m19 5 3-3M2 22l3-3m1-17 2 2m12 12 2 2M9 7l8 8m-3-3 2-2M7 9l-2 2a4 4 0 0 0 0 6l2 2a4 4 0 0 0 6 0l2-2m-4-7 2-2"/>"#
        }
        "pause" => r#"<path d="M8 5v14m8-14v14"/>"#,
        "play" => r#"<path d="m8 5 11 7-11 7z"/>"#,
        "pointer" => r#"<path d="m4 3 7 18 3-7 7-3z"/>"#,
        "trackpad" => {
            r#"<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 15h18m-9 0v5"/>"#
        }
        "keyboard" => {
            r#"<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M7 16h10"/>"#
        }
        "terminal" => {
            r#"<rect x="2" y="3" width="20" height="18" rx="2"/><path d="m6 8 4 4-4 4m7 0h5"/>"#
        }
        "close" => r#"<path d="m6 6 12 12M6 18 18 6"/>"#,
        "collapse" => r#"<path d="M5 12h14"/>"#,
        "expand" => r#"<path d="M5 12h14m-7-7v14"/>"#,
        "chevron" => r#"<path d="m6 9 6 6 6-6"/>"#,
        "check" => r#"<path d="m9 12 2 2 4-4"/>"#,
        "activity" => {
            r#"<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>"#
        }
        "mouse" => r#"<rect x="5" y="2" width="14" height="20" rx="7"/><path d="M12 6v4"/>"#,
        "zoom" => r#"<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3M11 8v6M8 11h6"/>"#,
        "clipboard" => {
            r#"<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>"#
        }
        "command" => {
            r#"<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>"#
        }
        "eye" => {
            r#"<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>"#
        }
        "refresh" => {
            r#"<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>"#
        }
        "lock" => {
            r#"<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>"#
        }
        _ => {
            r#"<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-4 0h8m-5-14 5 3-5 3z"/>"#
        }
    };
    let markup = format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#{color:06x}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">{paths}</svg>"##
    );
    svg(ImageSrc::svg_markup(&markup))
        .w(px(extent))
        .h(px(extent))
        .flex_shrink_0()
}

/// Props for the NSH [`ViewerIcon`] component exported in `deskfleet/viewer`.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct ViewerIconProps {
    #[prop(default)]
    pub name: Prop<SharedString>,
    #[prop(default)]
    pub color: Prop<SharedString>,
    #[prop(default)]
    pub size: Prop<f32>,
}

/// Renders one of DeskFleet's Lucide viewer icons inside an NSH view tree.
#[component]
pub fn ViewerIcon(props: ViewerIconProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    dynamic(move || {
        let size = props.size.get();
        icon(
            &props.name.get(),
            parse_rgb(&props.color.get()),
            if size > 0.0 { size } else { 16.0 },
        )
    })
}
