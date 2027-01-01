//! Desktop window management, application/popup menus, and display reporting.
//! Pure conversions, menu expansion, and quit-request protocol helpers.

use nsh_core::{
    Bounds, Edges, EventKind, EventPayload, PayloadValue, Point, Points, Size,
    desktop::{
        Backdrop, CloseReason, DesktopCommand, Display, DisplayId, Key as DesktopKey,
        MainWindowOptions, MenuBarMode, MenuItem, MenuLabels, MenuRole, OpenWindow,
        QuitRequestOptions, ResizeEdge, Shortcut, SizeToContent, TitleBarControls, TitleBarOptions,
        TitleBarStyle, WindowAttributes, WindowFrameStyle, WindowKind, WindowLevel, WindowMode,
        WindowPlacement, WindowPointerEvents, WindowPosition, WindowRequest, WindowState,
    },
    keymap::{Key as KeymapKey, Keystroke},
    platform::{Idiom, Os},
    single_instance::SecondInstance,
};
use serde::{Deserialize, Serialize};

/// Height in vp reserved at the top of the main desktop window when the
/// application menu bar is shown.
pub(crate) const MENU_BAR_HEIGHT: f32 = 32.0;

/// Raw physical display metrics reported by OpenHarmony's display manager.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct PhysicalDisplay {
    pub(crate) id: u64,
    pub(crate) is_primary: bool,
    pub(crate) px_x: f32,
    pub(crate) px_y: f32,
    pub(crate) px_w: f32,
    pub(crate) px_h: f32,
    pub(crate) scale: f32,
}

/// Non-overlapping virtual desktop logical bounds paired with the display's
/// physical pixel rectangle and density scale factor.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct LogicalDisplayLayout {
    pub(crate) id: u64,
    pub(crate) is_primary: bool,
    pub(crate) px_x: f32,
    pub(crate) px_y: f32,
    pub(crate) px_w: f32,
    pub(crate) px_h: f32,
    pub(crate) scale: f32,
    pub(crate) lx: f32,
    pub(crate) ly: f32,
    pub(crate) lw: f32,
    pub(crate) lh: f32,
}

fn sanitize_display_scale(scale: f32) -> f32 {
    if scale.is_finite() && scale > 0.0 {
        (scale * 10_000.0).round() / 10_000.0
    } else {
        1.0
    }
}

fn rect_edge_distance_sq(a: [f32; 4], b: [f32; 4]) -> f64 {
    let gap = |a0: f32, aw: f32, b0: f32, bw: f32| {
        f64::from((a0 - (b0 + bw)).max(b0 - (a0 + aw)).max(0.0))
    };
    let dx = gap(a[0], a[2], b[0], b[2]);
    let dy = gap(a[1], a[3], b[1], b[3]);
    dx * dx + dy * dy
}

const OVERLAP_EPS: f32 = 1e-3;

fn rects_overlap(a: [f32; 4], b: [f32; 4]) -> bool {
    a[2] > OVERLAP_EPS
        && a[3] > OVERLAP_EPS
        && b[2] > OVERLAP_EPS
        && b[3] > OVERLAP_EPS
        && a[0] + a[2] > b[0] + OVERLAP_EPS
        && a[0] < b[0] + b[2] - OVERLAP_EPS
        && a[1] + a[3] > b[1] + OVERLAP_EPS
        && a[1] < b[1] + b[3] - OVERLAP_EPS
}

/// Enumerates connected displays using OpenHarmony's fallback chain:
/// 1. `all()` when `Ok` and non-empty,
/// 2. else `primary()` as a single-element list,
/// 3. else `default_id()` -> `u32::try_from` -> `by_id()` as a single-element list,
/// 4. else empty `Vec`.
pub(crate) fn enumerate_displays_with_fallback<T, E1, E2, E3, E4>(
    all: impl FnOnce() -> Result<Vec<T>, E1>,
    primary: impl FnOnce() -> Result<T, E2>,
    default_id: impl FnOnce() -> Result<u64, E3>,
    by_id: impl FnOnce(u32) -> Result<T, E4>,
) -> Vec<T> {
    match all() {
        Ok(list) if !list.is_empty() => list,
        _ => match primary() {
            Ok(disp) => vec![disp],
            Err(_) => match default_id()
                .ok()
                .and_then(|id| u32::try_from(id).ok())
                .and_then(|id| by_id(id).ok())
            {
                Some(disp) => vec![disp],
                None => Vec::new(),
            },
        },
    }
}

/// Resolves a hashed `DisplayId` (`DisplayId::from_name("display-<id>")`) back
/// to its numeric HarmonyOS display ID within `screens`.
#[cfg_attr(not(any(test, feature = "dev")), allow(dead_code))]
pub(crate) fn resolve_display_numeric_id<T>(
    screens: &[T],
    target: DisplayId,
    id_of: impl Fn(&T) -> u64,
) -> Option<u64> {
    screens.iter().find_map(|info| {
        let raw_id = id_of(info);
        let id = DisplayId::from_name(format!("display-{raw_id}").as_bytes());
        (id == target).then_some(raw_id)
    })
}

/// Resolves the numeric HarmonyOS display ID for a desktop test window snapshot.
///
/// Prefers the live synchronous query from the native `window.Window`
/// (`live_query = Some(live_result)`). Only when the live bridge itself is
/// unavailable (`live_query = None`) falls back to a confirmed `window_state`
/// `DisplayId` matched against currently enumerated displays. Never substitutes
/// the system primary display.
#[cfg_attr(not(any(test, feature = "dev")), allow(dead_code))]
pub(crate) fn resolve_test_window_display_id(
    is_desktop: bool,
    live_query: Option<Option<u64>>,
    state_display: Option<DisplayId>,
    resolve_state_display: impl FnOnce(DisplayId) -> Option<u64>,
) -> Result<Option<u64>, String> {
    let resolved = match live_query {
        Some(live) => live,
        None => state_display.and_then(resolve_state_display),
    };
    if is_desktop && resolved.is_none() {
        return Err("desktop test window display ID is unresolved".into());
    }
    Ok(resolved)
}

/// Selects the primary display ID from `screen_ids`, matching
/// `getSystemPrimaryDisplaySync` in `NativeDesktop.ets`:
/// 1. `primary_id` if present in `screen_ids`,
/// 2. else `default_id` if present in `screen_ids`,
/// 3. else the first display in `screen_ids`.
pub(crate) fn select_primary_display_id(
    screen_ids: &[u64],
    primary_id: Option<u64>,
    default_id: Option<u64>,
) -> Option<u64> {
    if let Some(pid) = primary_id
        && screen_ids.contains(&pid)
    {
        return Some(pid);
    }
    if let Some(did) = default_id
        && screen_ids.contains(&did)
    {
        return Some(did);
    }
    screen_ids.first().copied()
}

/// Computes a deterministic, non-overlapping logical virtual-desktop layout for
/// mixed-DPI displays, matching `computeLogicalDisplayLayouts` in `NativeDesktop.ets`.
pub(crate) fn compute_logical_display_layouts(
    displays: &[PhysicalDisplay],
) -> Vec<LogicalDisplayLayout> {
    if displays.is_empty() {
        return Vec::new();
    }
    let make = |d: PhysicalDisplay, is_primary, lx, ly| {
        let (scale, px_w, px_h) = (
            sanitize_display_scale(d.scale),
            d.px_w.max(0.0),
            d.px_h.max(0.0),
        );
        LogicalDisplayLayout {
            id: d.id,
            is_primary,
            px_x: d.px_x,
            px_y: d.px_y,
            px_w,
            px_h,
            scale,
            lx,
            ly,
            lw: px_w / scale,
            lh: px_h / scale,
        }
    };
    let primary_idx = displays.iter().position(|d| d.is_primary).unwrap_or(0);
    let primary = displays[primary_idx];
    let p_scale = sanitize_display_scale(primary.scale);
    let mut placed = Vec::with_capacity(displays.len());
    placed.push(make(
        primary,
        true,
        primary.px_x / p_scale,
        primary.px_y / p_scale,
    ));

    let mut remaining: Vec<PhysicalDisplay> = displays
        .iter()
        .enumerate()
        .filter_map(|(i, &d)| (i != primary_idx).then_some(d))
        .collect();

    while !remaining.is_empty() {
        let best_idx = remaining
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| {
                let key = |d: &PhysicalDisplay| {
                    let rect = [d.px_x, d.px_y, d.px_w.max(0.0), d.px_h.max(0.0)];
                    let min_d = placed
                        .iter()
                        .map(|p| rect_edge_distance_sq(rect, [p.px_x, p.px_y, p.px_w, p.px_h]))
                        .fold(f64::INFINITY, f64::min);
                    let man = (f64::from(d.px_x) - f64::from(primary.px_x)).abs()
                        + (f64::from(d.px_y) - f64::from(primary.px_y)).abs();
                    (min_d, man, f64::from(d.px_y), f64::from(d.px_x), d.id)
                };
                let (ka, kb) = (key(a), key(b));
                ka.0.total_cmp(&kb.0)
                    .then_with(|| ka.1.total_cmp(&kb.1))
                    .then_with(|| ka.2.total_cmp(&kb.2))
                    .then_with(|| ka.3.total_cmp(&kb.3))
                    .then_with(|| ka.4.cmp(&kb.4))
            })
            .expect("remaining is non-empty")
            .0;
        let item = remaining.remove(best_idx);
        let (scale_i, px_w_i, px_h_i) = (
            sanitize_display_scale(item.scale),
            item.px_w.max(0.0),
            item.px_h.max(0.0),
        );
        let (lw_i, lh_i) = (px_w_i / scale_i, px_h_i / scale_i);
        let item_rect = [item.px_x, item.px_y, px_w_i, px_h_i];
        let anchor = *placed
            .iter()
            .min_by(|a, b| {
                rect_edge_distance_sq(item_rect, [a.px_x, a.px_y, a.px_w, a.px_h])
                    .total_cmp(&rect_edge_distance_sq(
                        item_rect,
                        [b.px_x, b.px_y, b.px_w, b.px_h],
                    ))
                    .then_with(|| a.id.cmp(&b.id))
            })
            .expect("primary display is already placed");

        let axis = |ip, iw, ap, aw, al, alw, li| {
            if ip >= ap + aw {
                al + alw + (ip - (ap + aw)) / p_scale
            } else if ip + iw <= ap {
                al - li - (ap - (ip + iw)) / p_scale
            } else {
                al + (ip - ap) / anchor.scale
            }
        };
        let mut lx_i = axis(
            item.px_x,
            px_w_i,
            anchor.px_x,
            anchor.px_w,
            anchor.lx,
            anchor.lw,
            lw_i,
        );
        let mut ly_i = axis(
            item.px_y,
            px_h_i,
            anchor.px_y,
            anchor.px_h,
            anchor.ly,
            anchor.lh,
            lh_i,
        );

        let snap = |cross_overlap: &dyn Fn(&LogicalDisplayLayout) -> bool,
                    aligned: &dyn Fn(&LogicalDisplayLayout) -> Option<f32>| {
            placed
                .iter()
                .filter(|c| cross_overlap(c))
                .filter_map(|c| aligned(c).map(|v| (c.id, v)))
                .min_by_key(|&(id, _)| id)
                .map(|(_, v)| v)
        };
        if let Some(ax) = snap(
            &|c| item.px_y < c.px_y + c.px_h && item.px_y + px_h_i > c.px_y,
            &|c| {
                if (item.px_x - (c.px_x + c.px_w)).abs() <= 1.0 {
                    Some(c.lx + c.lw)
                } else if (item.px_x + px_w_i - c.px_x).abs() <= 1.0 {
                    Some(c.lx - lw_i)
                } else {
                    None
                }
            },
        ) {
            lx_i = ax;
        }
        if let Some(ay) = snap(
            &|c| item.px_x < c.px_x + c.px_w && item.px_x + px_w_i > c.px_x,
            &|c| {
                if (item.px_y - (c.px_y + c.px_h)).abs() <= 1.0 {
                    Some(c.ly + c.lh)
                } else if (item.px_y + px_h_i - c.px_y).abs() <= 1.0 {
                    Some(c.ly - lh_i)
                } else {
                    None
                }
            },
        ) {
            ly_i = ay;
        }

        let overlaps_any = |cx, cy| {
            placed
                .iter()
                .any(|o| rects_overlap([cx, cy, lw_i, lh_i], [o.lx, o.ly, o.lw, o.lh]))
        };
        if overlaps_any(lx_i, ly_i) {
            let (base_lx, base_ly) = (lx_i, ly_i);
            let mut x_cands = vec![base_lx];
            let mut y_cands = vec![base_ly];
            for p in &placed {
                x_cands.extend([p.lx + p.lw, p.lx - lw_i]);
                y_cands.extend([p.ly + p.lh, p.ly - lh_i]);
            }
            let mut best: Option<(usize, f64, f32, f32)> = None;
            for &cx in &x_cands {
                for &cy in &y_cands {
                    if overlaps_any(cx, cy) {
                        continue;
                    }
                    let v = placed
                        .iter()
                        .filter(|p| {
                            (item.px_x >= p.px_x + p.px_w && cx < p.lx + p.lw - OVERLAP_EPS)
                                || (item.px_x + px_w_i <= p.px_x && cx + lw_i > p.lx + OVERLAP_EPS)
                                || (item.px_y >= p.px_y + p.px_h && cy < p.ly + p.lh - OVERLAP_EPS)
                                || (item.px_y + px_h_i <= p.px_y && cy + lh_i > p.ly + OVERLAP_EPS)
                        })
                        .count();
                    let d = (f64::from(cx) - f64::from(base_lx)).powi(2)
                        + (f64::from(cy) - f64::from(base_ly)).powi(2);
                    if best.is_none_or(|(bv, bd, by, bx)| {
                        v.cmp(&bv)
                            .then_with(|| d.total_cmp(&bd))
                            .then_with(|| cy.total_cmp(&by))
                            .then_with(|| cx.total_cmp(&bx))
                            .is_lt()
                    }) {
                        best = Some((v, d, cy, cx));
                    }
                }
            }
            if let Some((_, _, by, bx)) = best {
                lx_i = bx;
                ly_i = by;
            }
        }
        placed.push(make(item, false, lx_i, ly_i));
    }

    displays
        .iter()
        .filter_map(|d| placed.iter().find(|p| p.id == d.id).copied())
        .collect()
}

/// Reserved `MenuSelect.generation` value for system tray right-click menu items,
/// distinct from menu bar (`0`) and popup menu generations (`1..TRAY_MENU_GENERATION`).
pub(crate) const TRAY_MENU_GENERATION: u32 = u32::MAX;

/// Keyboard-driven transitions for the main window's application menu bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MenuBarKeyAction {
    /// Alt pressed and released alone toggles an auto-hidden bar.
    ToggleAlt,
    /// F10 opens the bar's first menu (or closes an auto-hidden bar).
    ToggleF10,
    /// Alt + initial opens the matching top-level menu item.
    OpenInitial(char),
    /// Escape dismisses a revealed auto-hidden bar.
    Hide,
}

/// Resolves whether the application menu bar should be shown on the main window.
/// Matches NSH's Linux/Windows rules: only on desktop, with non-empty menu items,
/// when the system title bar is visible and not in full screen, and when
/// `MenuBarMode::Shown` or revealed via Alt/F10 in `MenuBarMode::AutoHide`.
pub(crate) fn menu_bar_visible(
    os: Os,
    has_menu: bool,
    title_bar_hidden: bool,
    frame_none: bool,
    full_screen: bool,
    mode: MenuBarMode,
    alt_shown: bool,
) -> bool {
    os.is_desktop()
        && has_menu
        && !title_bar_hidden
        && !frame_none
        && !full_screen
        && match mode {
            MenuBarMode::Shown => true,
            MenuBarMode::AutoHide => alt_shown,
        }
}

/// Index of the first enabled top-level serialized menu bar entry (for F10).
pub(crate) fn menu_bar_first_index(items: &[WireMenuItem]) -> Option<usize> {
    items
        .iter()
        .position(|item| item.kind != "separator" && item.enabled)
}

/// Index of the first enabled top-level serialized menu bar entry whose label
/// starts with `initial` (ASCII case-insensitive), for Alt + mnemonic activation.
pub(crate) fn menu_bar_initial_index(items: &[WireMenuItem], initial: char) -> Option<usize> {
    let target = initial.to_ascii_lowercase();
    items.iter().position(|item| {
        item.kind != "separator"
            && item.enabled
            && item
                .label
                .trim_start()
                .chars()
                .next()
                .is_some_and(|ch| ch.to_ascii_lowercase() == target)
    })
}

/// Completes an application menu bar with the standard non-macOS Edit menu and
/// Quit item, then titles synthesized submenus with `labels`.
pub(crate) fn complete_application_menu(items: &[MenuItem], labels: &MenuLabels) -> Vec<MenuItem> {
    let mut bar = nsh_core::desktop::menu_bar(items, false);
    labels.title_menus(&mut bar);
    bar
}

/// Returns whether `role` is macOS-only and omitted on HarmonyOS desktop,
/// logging a one-time warning per unsupported role.
pub(crate) fn is_unsupported_menu_role(role: Option<MenuRole>) -> bool {
    use std::sync::atomic::{AtomicU8, Ordering};
    let bit = match role {
        Some(MenuRole::HideOthers) => 1u8,
        Some(MenuRole::ShowAll) => 2u8,
        _ => return false,
    };
    static WARNED: AtomicU8 = AtomicU8::new(0);
    if WARNED.fetch_or(bit, Ordering::Relaxed) & bit == 0 {
        let name = role.map(role_name).unwrap_or_default();
        log::warn!("menu role `{name}` is not supported on HarmonyOS desktop and was omitted");
    }
    true
}

/// Whether `items` (after inline expansion) has an enabled top-level menu bar
/// entry whose resolved label starts with `initial` (ASCII case-insensitive).
pub(crate) fn menu_bar_has_initial(items: &[MenuItem], initial: char, labels: &MenuLabels) -> bool {
    let target = initial.to_ascii_lowercase();
    let expanded = MenuItem::with_inline_expanded(items);
    expanded.iter().any(|item| {
        let label = match item {
            MenuItem::Submenu {
                label,
                enabled: true,
                ..
            } => label.as_str(),
            MenuItem::Action(action)
                if action.enabled && !is_unsupported_menu_role(action.role) =>
            {
                if !action.label.is_empty() {
                    action.label.as_str()
                } else if let Some(role) = action.role {
                    labels.label(role)
                } else {
                    ""
                }
            }
            _ => return false,
        };
        label
            .trim_start()
            .chars()
            .next()
            .is_some_and(|ch| ch.to_ascii_lowercase() == target)
    })
}

/// Resolves the reported NSH OS for an OHOS device idiom.
/// Phone and tablet stay on `Os::Android`; `2in1`/PC desktop reports `Os::Linux`.
pub(crate) fn os_for_idiom(idiom: Idiom) -> Os {
    if idiom == Idiom::Desktop {
        Os::Linux
    } else {
        Os::Android
    }
}

/// Native navigation header heights for the resolved OS.
pub(crate) fn header_heights_for_os(os: Os) -> (Points, Points) {
    if os.is_desktop() {
        nsh_core::NO_NATIVE_HEADER
    } else {
        (Points(52.0), Points(52.0))
    }
}

/// Converts a keymap `Keystroke` into a desktop menu `Shortcut` for `MenuItem::find_shortcut`.
pub(crate) fn shortcut_from_keystroke(stroke: Keystroke) -> Option<Shortcut> {
    if stroke.modifiers.alt_graph {
        return None;
    }
    use nsh_core::desktop::Key as DesktopKey;
    let key = match stroke.key {
        KeymapKey::Char(' ') => DesktopKey::Space,
        KeymapKey::Char(c) => DesktopKey::Char(c),
        KeymapKey::Enter => DesktopKey::Enter,
        KeymapKey::Escape => DesktopKey::Escape,
        KeymapKey::Tab => DesktopKey::Tab,
        KeymapKey::Backspace => DesktopKey::Backspace,
        KeymapKey::Delete => DesktopKey::Delete,
        KeymapKey::Insert => DesktopKey::Insert,
        KeymapKey::Up => DesktopKey::Up,
        KeymapKey::Down => DesktopKey::Down,
        KeymapKey::Left => DesktopKey::Left,
        KeymapKey::Right => DesktopKey::Right,
        KeymapKey::Home => DesktopKey::Home,
        KeymapKey::End => DesktopKey::End,
        KeymapKey::PageUp => DesktopKey::PageUp,
        KeymapKey::PageDown => DesktopKey::PageDown,
        KeymapKey::F(n) => DesktopKey::F(n),
    };
    Some(Shortcut {
        key,
        ctrl: stroke.modifiers.ctrl,
        alt: stroke.modifiers.alt,
        shift: stroke.modifiers.shift,
        meta: stroke.modifiers.cmd,
    })
}

/// Converts a `MenuRole` to its wire name used across the ArkTS bridge.
pub(crate) fn role_name(role: MenuRole) -> &'static str {
    match role {
        MenuRole::About => "about",
        MenuRole::Hide => "hide",
        MenuRole::HideOthers => "hideOthers",
        MenuRole::ShowAll => "showAll",
        MenuRole::Quit => "quit",
        MenuRole::Undo => "undo",
        MenuRole::Redo => "redo",
        MenuRole::Cut => "cut",
        MenuRole::Copy => "copy",
        MenuRole::Paste => "paste",
        MenuRole::SelectAll => "selectAll",
        MenuRole::Minimize => "minimize",
        MenuRole::Zoom => "zoom",
        MenuRole::ToggleFullScreen => "toggleFullScreen",
        MenuRole::Close => "close",
    }
}

/// Parses a `MenuRole` from its wire name.
pub(crate) fn parse_role(name: &str) -> Option<MenuRole> {
    Some(match name {
        "about" => MenuRole::About,
        "hide" => MenuRole::Hide,
        "hideOthers" => MenuRole::HideOthers,
        "showAll" => MenuRole::ShowAll,
        "quit" => MenuRole::Quit,
        "undo" => MenuRole::Undo,
        "redo" => MenuRole::Redo,
        "cut" => MenuRole::Cut,
        "copy" => MenuRole::Copy,
        "paste" => MenuRole::Paste,
        "selectAll" => MenuRole::SelectAll,
        "minimize" => MenuRole::Minimize,
        "zoom" => MenuRole::Zoom,
        "toggleFullScreen" => MenuRole::ToggleFullScreen,
        "close" => MenuRole::Close,
        _ => return None,
    })
}

/// Resolves an enabled leaf action `(id, role)` along `path` in a serialized desktop popup menu.
#[cfg_attr(not(any(test, feature = "dev")), allow(dead_code))]
pub(crate) fn find_wire_menu_item_by_path(
    items: &[WireMenuItem],
    path: &[String],
) -> Result<(u32, Option<MenuRole>), String> {
    if path.is_empty() {
        return Err("menu item path is empty".into());
    }
    let mut level = items;
    for (idx, target) in path.iter().enumerate() {
        let found = level
            .iter()
            .find(|item| item.kind != "separator" && item.enabled && item.label == *target);
        let Some(found) = found else {
            let labels: Vec<&str> = level
                .iter()
                .filter(|item| item.kind != "separator" && item.enabled)
                .map(|item| item.label.as_str())
                .collect();
            return Err(format!(
                "the menu has no item {target:?}; it shows: {}",
                labels.join(", ")
            ));
        };
        if idx + 1 < path.len() {
            if found.kind != "submenu" || found.items.is_empty() {
                return Err(format!("menu item {target:?} is not a submenu"));
            }
            level = &found.items;
        } else {
            if found.kind == "submenu" {
                return Err(format!("menu item {target:?} is a submenu"));
            }
            let role = found.role.as_deref().and_then(parse_role);
            return Ok((found.id, role));
        }
    }
    Err("no context menu is open".into())
}

/// Parses modifier names for `keyboard.down` / `keyboard.up` (`TestStep::HoldKeys`).
/// On HarmonyOS (`Os::Linux` on 2in1, `Os::Android` on mobile), `mod` maps to `ctrl`.
#[cfg_attr(not(any(test, feature = "dev")), allow(dead_code))]
pub(crate) fn parse_hold_modifiers(keys: &str) -> Result<nsh_core::keymap::Modifiers, String> {
    let mut mods = nsh_core::keymap::Modifiers::default();
    let mut any = false;
    for part in keys.split('+') {
        let name = part.trim().to_ascii_lowercase();
        match name.as_str() {
            "mod" | "ctrl" | "control" => mods.ctrl = true,
            "alt" | "option" => mods.alt = true,
            "shift" => mods.shift = true,
            "meta" | "cmd" | "command" | "super" => mods.cmd = true,
            other => {
                return Err(format!(
                    "`{other}` is no modifier key: mod, shift, alt, ctrl or meta"
                ));
            }
        }
        any = true;
    }
    if !any {
        return Err("`` is no modifier key: mod, shift, alt, ctrl or meta".into());
    }
    Ok(mods)
}

/// Converts an Edit menu role into its standard non-macOS `Keystroke`
/// (`Ctrl+C`, `Ctrl+X`, `Ctrl+V`, `Ctrl+A`, `Ctrl+Z`, `Ctrl+Y`), matching
/// `Keystroke::parse("mod+...", Os::Linux)` so menu-bar and popup Edit
/// commands evaluate focused views' `Keymap` bindings first (#4185).
pub(crate) fn menu_role_keystroke(role: MenuRole) -> Option<Keystroke> {
    let shortcut = role.shortcut(false)?;
    let DesktopKey::Char(c) = shortcut.key else {
        return None;
    };
    Some(Keystroke {
        modifiers: nsh_core::keymap::Modifiers {
            ctrl: shortcut.ctrl,
            alt: shortcut.alt,
            shift: shortcut.shift,
            cmd: shortcut.meta,
            alt_graph: false,
        },
        key: KeymapKey::Char(c),
    })
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireMenuItem {
    pub kind: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub id: u32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub label: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shortcut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub destructive: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<WireTrayIcon>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<WireMenuItem>,
}

fn is_zero(v: &u32) -> bool {
    *v == 0
}
fn is_false(v: &bool) -> bool {
    !*v
}
fn default_true() -> bool {
    true
}

/// Expands inline sections, omits macOS-only menu roles, and converts menu items
/// into the ArkTS wire format without resolving image assets.
#[cfg(test)]
pub(crate) fn serialize_menu_items(items: &[MenuItem], labels: &MenuLabels) -> Vec<WireMenuItem> {
    serialize_menu_items_with_icons(items, labels, &mut |_| None)
}

/// Expands inline sections, omits macOS-only menu roles, and converts menu items
/// into the ArkTS wire format, resolving `MenuAction.icon` and `MenuItem::Submenu.icon`
/// via `resolve_icon`.
pub(crate) fn serialize_menu_items_with_icons(
    items: &[MenuItem],
    labels: &MenuLabels,
    resolve_icon: &mut dyn FnMut(&nsh_core::ImageSource) -> Option<WireTrayIcon>,
) -> Vec<WireMenuItem> {
    serialize_menu_items_inner(items, labels, resolve_icon, false)
}

/// Like [`serialize_menu_items_with_icons`], but omits icons on top-level menu bar
/// submenus (menu bar headers display their titles alone; nested submenus keep icons).
pub(crate) fn serialize_menu_bar_items_with_icons(
    items: &[MenuItem],
    labels: &MenuLabels,
    resolve_icon: &mut dyn FnMut(&nsh_core::ImageSource) -> Option<WireTrayIcon>,
) -> Vec<WireMenuItem> {
    serialize_menu_items_inner(items, labels, resolve_icon, true)
}

fn serialize_menu_items_inner(
    items: &[MenuItem],
    labels: &MenuLabels,
    resolve_icon: &mut dyn FnMut(&nsh_core::ImageSource) -> Option<WireTrayIcon>,
    omit_top_submenu_icons: bool,
) -> Vec<WireMenuItem> {
    fn convert(
        items: &[MenuItem],
        labels: &MenuLabels,
        resolve_icon: &mut dyn FnMut(&nsh_core::ImageSource) -> Option<WireTrayIcon>,
        omit_submenu_icons: bool,
    ) -> Vec<WireMenuItem> {
        let mut out: Vec<WireMenuItem> = Vec::with_capacity(items.len());
        let mut omitted_after_last = false;
        for item in items {
            match item {
                MenuItem::Separator => {
                    if !omitted_after_last || out.last().is_none_or(|last| last.kind != "separator")
                    {
                        out.push(WireMenuItem {
                            kind: "separator".into(),
                            id: 0,
                            label: String::new(),
                            enabled: true,
                            checked: None,
                            shortcut: None,
                            role: None,
                            destructive: false,
                            icon: None,
                            items: Vec::new(),
                        });
                    }
                    omitted_after_last = false;
                }
                MenuItem::Action(action) => {
                    if is_unsupported_menu_role(action.role) {
                        omitted_after_last = true;
                        continue;
                    }
                    omitted_after_last = false;
                    let label = if !action.label.is_empty() {
                        action.label.clone()
                    } else if let Some(role) = action.role {
                        labels.label(role).to_owned()
                    } else {
                        String::new()
                    };
                    let shortcut = action
                        .shortcut
                        .or_else(|| action.role.and_then(|role| role.shortcut(false)))
                        .map(|s| s.label_for(Os::Linux));
                    let icon = action.icon.as_ref().and_then(&mut *resolve_icon);
                    out.push(WireMenuItem {
                        kind: "action".into(),
                        id: action.id,
                        label,
                        enabled: action.enabled,
                        checked: action.checked,
                        shortcut,
                        role: action.role.map(|r| role_name(r).to_owned()),
                        destructive: action.destructive,
                        icon,
                        items: Vec::new(),
                    });
                }
                MenuItem::Submenu {
                    label,
                    enabled,
                    items,
                    icon,
                    ..
                } => {
                    omitted_after_last = false;
                    let icon = if omit_submenu_icons {
                        None
                    } else {
                        icon.as_ref().and_then(&mut *resolve_icon)
                    };
                    out.push(WireMenuItem {
                        kind: "submenu".into(),
                        id: 0,
                        label: label.clone(),
                        enabled: *enabled,
                        checked: None,
                        shortcut: None,
                        role: None,
                        destructive: false,
                        icon,
                        items: convert(items, labels, resolve_icon, false),
                    });
                }
            }
        }
        if omitted_after_last {
            while out.last().is_some_and(|last| last.kind == "separator") {
                out.pop();
            }
        }
        out
    }
    let expanded = MenuItem::with_inline_expanded(items);
    convert(&expanded, labels, resolve_icon, omit_top_submenu_icons)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireSize {
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireBounds {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl From<WireBounds> for Bounds<Points> {
    fn from(b: WireBounds) -> Self {
        Bounds::new(
            Point::new(Points(b.x), Points(b.y)),
            Size::new(Points(b.width.max(0.0)), Points(b.height.max(0.0))),
        )
    }
}

/// Serialized tray or menu-action icon crossed to `NativeDesktop.ets`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireTrayIcon {
    pub format: std::borrow::Cow<'static, str>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub white_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub black_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_base64: Option<String>,
}

/// Wire command sent from Rust to `NativeDesktop.ets` via `HostCommand { kind: "desktop", text }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub(crate) enum WireCommand {
    #[serde(rename_all = "camelCase")]
    OpenSubWindow {
        window_id: u32,
        kind: &'static str,
        modal: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_window_id: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        display: Option<String>,
        width: f32,
        height: f32,
        position: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        x: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        y: Option<f32>,
        mode: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title_bar_style: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title_bar_height: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        frame: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        min_size: Option<Option<WireSize>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_size: Option<Option<WireSize>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        aspect_ratio: Option<Option<f32>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        resizable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        movable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        minimizable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        maximizable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        closable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        focusable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        activate: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        close_on_press: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        close_on_blur: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        level: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pointer_events: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        transparent: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        backdrop: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        shadow: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        capture: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    CloseSubWindow {
        window_id: u32,
    },
    #[serde(rename_all = "camelCase")]
    SetAttributes {
        #[serde(skip_serializing_if = "Option::is_none")]
        window_id: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title_bar_style: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title_bar_height: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        frame: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        min_size: Option<Option<WireSize>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        max_size: Option<Option<WireSize>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        aspect_ratio: Option<Option<f32>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        resizable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        movable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        minimizable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        maximizable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        closable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        focusable: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        activate: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        close_on_press: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        close_on_blur: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        level: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pointer_events: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        transparent: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        backdrop: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        shadow: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        capture: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Request {
        #[serde(skip_serializing_if = "Option::is_none")]
        window_id: Option<u32>,
        action: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        x: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        y: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        height: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        display: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        critical: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    PopupMenu {
        #[serde(skip_serializing_if = "Option::is_none")]
        window_id: Option<u32>,
        generation: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        x: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        y: Option<f32>,
        items: Vec<WireMenuItem>,
    },
    ClosePopupMenu,
    #[serde(rename_all = "camelCase")]
    SetMenuBar {
        visible: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        target_id: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        open_index: Option<u32>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        items: Vec<WireMenuItem>,
    },
    #[serde(rename_all = "camelCase")]
    SetTray {
        #[serde(skip_serializing_if = "String::is_empty")]
        tooltip: String,
        #[serde(skip_serializing_if = "String::is_empty")]
        title: String,
        click: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        icon: Option<WireTrayIcon>,
        items: Vec<WireMenuItem>,
    },
    RemoveTray,
    #[serde(rename_all = "camelCase")]
    SetTouchableAreas {
        #[serde(skip_serializing_if = "Option::is_none")]
        window_id: Option<u32>,
        touchable: bool,
        rects: Vec<WireBounds>,
    },
    #[serde(rename_all = "camelCase")]
    StartMoving {
        #[serde(skip_serializing_if = "Option::is_none")]
        window_id: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    ToggleMaximize {
        #[serde(skip_serializing_if = "Option::is_none")]
        window_id: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    ApplyMainWindowLaunch {
        #[serde(skip_serializing_if = "Option::is_none")]
        x: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        y: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        width: Option<f32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        height: Option<f32>,
        content_sized: bool,
        #[serde(skip_serializing_if = "is_false")]
        title_bar_hidden: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        position: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        display: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        mode: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        visible: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    ParkMainWindow {
        has_open_sub_windows: bool,
    },
    UnparkMainWindow,
    #[serde(rename_all = "camelCase")]
    SetSystemQuitInterception {
        enabled: bool,
    },
    #[serde(rename_all = "camelCase")]
    ResolveSystemQuit {
        token: u64,
        allow: bool,
    },
    Quit,
    Restart,
}

pub(crate) fn mode_name(mode: WindowMode) -> &'static str {
    match mode {
        WindowMode::Normal => "normal",
        WindowMode::Maximized => "maximized",
        WindowMode::FullScreen => "fullScreen",
    }
}

pub(crate) fn parse_mode(name: &str) -> WindowMode {
    match name {
        "maximized" => WindowMode::Maximized,
        "fullScreen" => WindowMode::FullScreen,
        _ => WindowMode::Normal,
    }
}

pub(crate) fn kind_name(kind: WindowKind) -> &'static str {
    match kind {
        WindowKind::Normal => "normal",
        WindowKind::Dialog => "dialog",
        WindowKind::Panel => "panel",
        WindowKind::Popup => "popup",
        WindowKind::Overlay => "overlay",
    }
}

pub(crate) fn backdrop_name(backdrop: Backdrop) -> &'static str {
    match backdrop {
        Backdrop::None => "none",
        Backdrop::Window => "window",
        Backdrop::Sidebar => "sidebar",
        Backdrop::Popover => "popover",
        Backdrop::Hud => "hud",
    }
}

// ArkUI draws the caption and its controls together. Hide both when the
// app owns the controls, leaving the window's frame and resize edges intact.
fn title_bar_hidden(title: TitleBarOptions) -> bool {
    title.style == TitleBarStyle::Hidden || title.controls == TitleBarControls::App
}

fn wire_level(level: WindowLevel) -> &'static str {
    match level {
        WindowLevel::Normal => "normal",
        WindowLevel::Floating => "floating",
        WindowLevel::AboveDock | WindowLevel::ScreenSaver => "aboveDock",
        WindowLevel::DesktopIcon => "desktopIcon",
        _ => "normal",
    }
}

pub(crate) fn wire_attributes(attrs: &WindowAttributes) -> WireCommand {
    wire_attributes_for(None, attrs)
}

pub(crate) fn wire_attributes_for(window_id: Option<u32>, attrs: &WindowAttributes) -> WireCommand {
    WireCommand::SetAttributes {
        window_id,
        title: attrs.title.clone(),
        title_bar_style: attrs.title_bar.map(|tb| {
            if title_bar_hidden(tb) {
                "hidden"
            } else {
                "default"
            }
        }),
        title_bar_height: attrs.title_bar.and_then(|tb| tb.height.map(|h| h.0)),
        frame: attrs.frame.map(|frame| match frame {
            WindowFrameStyle::Default => "default",
            WindowFrameStyle::None => "none",
        }),
        min_size: attrs.min_size.map(|opt| {
            opt.map(|s| WireSize {
                width: s.width.0,
                height: s.height.0,
            })
        }),
        max_size: attrs.max_size.map(|opt| {
            opt.map(|s| WireSize {
                width: s.width.0,
                height: s.height.0,
            })
        }),
        aspect_ratio: attrs.aspect_ratio,
        resizable: attrs.resizable,
        movable: attrs.movable,
        minimizable: attrs.minimizable,
        maximizable: attrs.maximizable,
        closable: attrs.closable,
        focusable: attrs.focusable,
        activate: attrs.activate,
        close_on_press: attrs.close_on_press,
        close_on_blur: attrs.close_on_blur,
        level: attrs.level.map(wire_level),
        pointer_events: attrs.pointer_events.map(|pe| match pe {
            WindowPointerEvents::Auto => "auto",
            WindowPointerEvents::None => "none",
            WindowPointerEvents::BoxNone => "box-none",
        }),
        transparent: attrs.transparent,
        backdrop: attrs.backdrop.map(backdrop_name),
        shadow: attrs.shadow,
        capture: attrs.capture,
    }
}

#[cfg(test)]
pub(crate) fn wire_open_sub_window(
    window_id: u32,
    open: &OpenWindow,
    size: (f32, f32),
) -> WireCommand {
    wire_open_sub_window_for(window_id, open, size, false)
}

pub(crate) fn wire_open_sub_window_for(
    window_id: u32,
    open: &OpenWindow,
    size: (f32, f32),
    parent_is_main: bool,
) -> WireCommand {
    let attrs = &open.options.attributes;
    let mode = open
        .placement
        .map(|p| p.mode)
        .or(open.options.default_mode)
        .unwrap_or(WindowMode::Normal);
    let (position, x, y) = if let Some(placement) = open.placement {
        (
            "at",
            Some(placement.bounds.origin.x.0),
            Some(placement.bounds.origin.y.0),
        )
    } else {
        match open.options.default_position {
            Some(WindowPosition::At(point)) => ("at", Some(point.x.0), Some(point.y.0)),
            Some(WindowPosition::Center) => ("center", None, None),
            Some(WindowPosition::ParentCenter) => ("parentCenter", None, None),
            None => match open.options.kind {
                WindowKind::Dialog => ("parentCenter", None, None),
                _ => ("auto", None, None),
            },
        }
    };
    let parent_window_id = if parent_is_main {
        None
    } else {
        open.parent.filter(|id| *id != nsh_core::ROOT_ID)
    };
    let display = if open.placement.is_some() {
        None
    } else {
        open.options.display.map(|id| format!("{:016x}", id.0))
    };
    WireCommand::OpenSubWindow {
        window_id,
        kind: kind_name(open.options.kind),
        modal: open.options.modal,
        parent_window_id,
        display,
        width: size.0,
        height: size.1,
        position,
        x,
        y,
        mode: mode_name(mode),
        title: attrs.title.clone(),
        title_bar_style: attrs.title_bar.map(|tb| {
            if title_bar_hidden(tb) {
                "hidden"
            } else {
                "default"
            }
        }),
        title_bar_height: attrs.title_bar.and_then(|tb| tb.height.map(|h| h.0)),
        frame: attrs.frame.map(|frame| match frame {
            WindowFrameStyle::Default => "default",
            WindowFrameStyle::None => "none",
        }),
        min_size: attrs.min_size.map(|opt| {
            opt.map(|s| WireSize {
                width: s.width.0,
                height: s.height.0,
            })
        }),
        max_size: attrs.max_size.map(|opt| {
            opt.map(|s| WireSize {
                width: s.width.0,
                height: s.height.0,
            })
        }),
        aspect_ratio: attrs.aspect_ratio,
        resizable: attrs.resizable,
        movable: attrs.movable,
        minimizable: attrs.minimizable,
        maximizable: attrs.maximizable,
        closable: attrs.closable,
        focusable: attrs.focusable,
        activate: attrs.activate,
        close_on_press: attrs.close_on_press,
        close_on_blur: attrs.close_on_blur,
        level: attrs.level.map(wire_level),
        pointer_events: attrs.pointer_events.map(|pe| match pe {
            WindowPointerEvents::Auto => "auto",
            WindowPointerEvents::None => "none",
            WindowPointerEvents::BoxNone => "box-none",
        }),
        transparent: attrs.transparent,
        backdrop: attrs.backdrop.map(backdrop_name),
        shadow: attrs.shadow,
        capture: attrs.capture,
    }
}

/// Hit-test margin (vp) along the perimeter of frameless resizable desktop windows.
pub(crate) const FRAMELESS_RESIZE_MARGIN_VP: f32 = 6.0;

/// Fallback initial content size (vp) when a subwindow omits both `defaultSize` and `placement`.
/// HarmonyOS `createSubWindowWithOptions` creates a 0×0 window when `windowRect` is omitted.
pub(crate) fn default_sub_window_size(kind: WindowKind) -> (f32, f32) {
    match kind {
        WindowKind::Panel => (320.0, 440.0),
        WindowKind::Dialog => (420.0, 320.0),
        WindowKind::Popup => (520.0, 360.0),
        _ => (640.0, 520.0),
    }
}

/// Clamps `size` (vp) to explicit `min_size` / `max_size` / `aspect_ratio` window attributes
/// without imposing an artificial platform floor (HarmonyOS enforces system window minimums via
/// `WindowLimits`).
pub(crate) fn clamp_window_size(size: (f32, f32), attrs: &WindowAttributes) -> (f32, f32) {
    let (mut w, mut h) = size;
    let mut min_w = 1.0f32;
    let mut min_h = 1.0f32;
    let mut max_w = f32::INFINITY;
    let mut max_h = f32::INFINITY;
    if let Some(Some(min)) = attrs.min_size {
        if min.width.0.is_finite() && min.width.0 > 0.0 {
            min_w = min_w.max(min.width.0);
        }
        if min.height.0.is_finite() && min.height.0 > 0.0 {
            min_h = min_h.max(min.height.0);
        }
    }
    if let Some(Some(max)) = attrs.max_size {
        if max.width.0.is_finite() && max.width.0 > 0.0 {
            max_w = max.width.0.max(min_w);
        }
        if max.height.0.is_finite() && max.height.0 > 0.0 {
            max_h = max.height.0.max(min_h);
        }
    }
    w = w.clamp(min_w, max_w);
    h = h.clamp(min_h, max_h);
    if let Some(Some(ratio)) = attrs.aspect_ratio
        && ratio.is_finite()
        && ratio > 0.0
    {
        let w_lo = min_w.max(min_h * ratio);
        let w_hi = max_w.min(max_h * ratio);
        if w_lo <= w_hi {
            w = w.clamp(w_lo, w_hi);
        }
        h = (w / ratio).clamp(min_h, max_h);
    }
    (w.max(1.0), h.max(1.0))
}

#[allow(dead_code)]
pub(crate) fn wire_main_window_launch(
    options: &MainWindowOptions,
    kept: Option<WindowPlacement>,
) -> Option<WireCommand> {
    // `MainWindowOptions::default_visible` was retired in NSH 0.9.
    let visible = None;
    let title_bar_hidden = options.attributes.frame == Some(WindowFrameStyle::None)
        || options.attributes.title_bar.is_some_and(title_bar_hidden);
    if let Some(placement) = kept {
        return Some(WireCommand::ApplyMainWindowLaunch {
            x: Some(placement.bounds.origin.x.0),
            y: Some(placement.bounds.origin.y.0),
            width: Some(placement.bounds.size.width.0),
            height: Some(placement.bounds.size.height.0),
            content_sized: false,
            title_bar_hidden,
            position: Some("at"),
            display: None,
            mode: Some(mode_name(placement.mode)),
            visible,
        });
    }
    let size = options
        .default_size
        .map(|s| clamp_window_size((s.width.0, s.height.0), &options.attributes));
    let (position, x, y) = match options.default_position {
        Some(WindowPosition::At(point)) => (Some("at"), Some(point.x.0), Some(point.y.0)),
        Some(WindowPosition::Center) => (Some("center"), None, None),
        Some(WindowPosition::ParentCenter) => (Some("parentCenter"), None, None),
        None => (None, None, None),
    };
    let display = options.display.map(|id| format!("{:016x}", id.0));
    let mode = options.default_mode.map(mode_name);
    if size.is_none()
        && position.is_none()
        && display.is_none()
        && mode.is_none()
        && visible.is_none()
    {
        return None;
    }
    Some(WireCommand::ApplyMainWindowLaunch {
        x,
        y,
        width: size.map(|(w, _)| w),
        height: size.map(|(_, h)| h),
        content_sized: size.is_some(),
        title_bar_hidden,
        position,
        display,
        mode,
        visible,
    })
}

#[allow(dead_code)]
pub(crate) fn wire_open_main_window_launch(open: &OpenWindow) -> Option<WireCommand> {
    let mut main = MainWindowOptions::default();
    main.default_size = open.options.default_size;
    main.default_position = open.options.default_position;
    main.display = open.options.display;
    main.default_mode = open.options.default_mode;
    main.attributes = open.options.attributes.clone();
    wire_main_window_launch(&main, open.placement)
}

pub(crate) fn wire_request(request: &WindowRequest) -> WireCommand {
    wire_request_for(None, request)
}

pub(crate) fn wire_request_for(window_id: Option<u32>, request: &WindowRequest) -> WireCommand {
    match request {
        WindowRequest::Show => WireCommand::Request {
            window_id,
            action: "show",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::Hide => WireCommand::Request {
            window_id,
            action: "hide",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::Focus => WireCommand::Request {
            window_id,
            action: "focus",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::Close => WireCommand::Request {
            window_id,
            action: "close",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::Minimize => WireCommand::Request {
            window_id,
            action: "minimize",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::Restore => WireCommand::Request {
            window_id,
            action: "restore",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::SetMode(mode) => WireCommand::Request {
            window_id,
            action: "setMode",
            mode: Some(mode_name(*mode)),
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: None,
        },
        WindowRequest::SetBounds(frame) => WireCommand::Request {
            window_id,
            action: "setBounds",
            mode: None,
            x: frame.x.map(|p| p.0),
            y: frame.y.map(|p| p.0),
            width: frame.width.map(|p| p.0),
            height: frame.height.map(|p| p.0),
            display: None,
            critical: None,
        },
        WindowRequest::SetContentSize { width, height } => WireCommand::Request {
            window_id,
            action: "setContentSize",
            mode: None,
            x: None,
            y: None,
            width: width.map(|p| p.0),
            height: height.map(|p| p.0),
            display: None,
            critical: None,
        },
        WindowRequest::SetPlacement(placement) => WireCommand::Request {
            window_id,
            action: "setPlacement",
            mode: Some(mode_name(placement.mode)),
            x: Some(placement.bounds.origin.x.0),
            y: Some(placement.bounds.origin.y.0),
            width: Some(placement.bounds.size.width.0),
            height: Some(placement.bounds.size.height.0),
            display: None,
            critical: None,
        },
        WindowRequest::Center { display } => WireCommand::Request {
            window_id,
            action: "center",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: display.map(|id| format!("{:016x}", id.0)),
            critical: None,
        },
        WindowRequest::RequestAttention { critical } => WireCommand::Request {
            window_id,
            action: "requestAttention",
            mode: None,
            x: None,
            y: None,
            width: None,
            height: None,
            display: None,
            critical: Some(*critical),
        },
    }
}

/// Wire snapshot of a main window state reported by `NativeDesktop.ets`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireWindowState {
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub minimized: bool,
    #[serde(default = "default_true")]
    pub visible: bool,
    #[serde(default = "default_true")]
    pub focused: bool,
    pub bounds: WireBounds,
    #[serde(default)]
    pub content_bounds: Option<WireBounds>,
    #[serde(default)]
    pub normal_bounds: Option<WireBounds>,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default = "default_scale")]
    pub scale_factor: f32,
}

fn default_scale() -> f32 {
    1.0
}

impl WireWindowState {
    pub(crate) fn into_window_state(self) -> WindowState {
        let mode = parse_mode(&self.mode);
        let bounds: Bounds<Points> = self.bounds.into();
        let content_bounds = self.content_bounds.map(Into::into).unwrap_or(bounds);
        let normal_bounds = self.normal_bounds.map(Into::into).unwrap_or(bounds);
        let placement = WindowPlacement::new(mode, normal_bounds);
        let mut state = WindowState::new(bounds, placement);
        state.minimized = self.minimized;
        state.visible = self.visible && !self.minimized;
        state.focused = self.focused && state.visible;
        state.content_bounds = content_bounds;
        state.display = self
            .display_name
            .as_deref()
            .filter(|name| !name.is_empty())
            .map(|name| DisplayId::from_name(name.as_bytes()));
        state.scale_factor = if self.scale_factor.is_finite() && self.scale_factor > 0.0 {
            self.scale_factor
        } else {
            1.0
        };
        state
    }
}

/// Wire snapshot of a display reported by `NativeDesktop.ets`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireDisplay {
    pub id_name: String,
    #[serde(default)]
    pub name: String,
    pub bounds: WireBounds,
    #[serde(default)]
    pub visible_bounds: Option<WireBounds>,
    #[serde(default)]
    pub primary: bool,
    #[serde(default = "default_scale")]
    pub scale_factor: f32,
    #[serde(default)]
    pub refresh_rate: Option<f32>,
}

impl WireDisplay {
    pub(crate) fn into_display(self) -> Display {
        let id = DisplayId::from_name(self.id_name.as_bytes());
        let bounds: Bounds<Points> = self.bounds.into();
        let visible_bounds = self.visible_bounds.map(Into::into).unwrap_or(bounds);
        let mut display = Display::new(id, bounds, visible_bounds, self.primary);
        display.name = self.name;
        display.scale_factor = if self.scale_factor.is_finite() && self.scale_factor > 0.0 {
            self.scale_factor
        } else {
            1.0
        };
        display.refresh_rate = self.refresh_rate.filter(|hz| hz.is_finite() && *hz > 0.0);
        display
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireTitleBar {
    #[serde(default)]
    pub top: f32,
    #[serde(default)]
    pub right: f32,
    #[serde(default)]
    pub bottom: f32,
    #[serde(default)]
    pub left: f32,
}

impl From<WireTitleBar> for Edges<Points> {
    fn from(t: WireTitleBar) -> Self {
        let clamp = |v: f32| Points(if v.is_finite() { v.max(0.0) } else { 0.0 });
        Edges {
            top: clamp(t.top),
            right: clamp(t.right),
            bottom: clamp(t.bottom),
            left: clamp(t.left),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireMenuSelect {
    generation: u32,
    #[serde(default)]
    id: u32,
    #[serde(default)]
    role: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireMenuClose {
    generation: u32,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireClosePress {
    #[serde(default)]
    reason: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireGlobalShortcutRegistered {
    id: u32,
    registered: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireGlobalShortcutTrigger {
    id: u32,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireTrayClick {
    id: u32,
    #[serde(default)]
    bounds: Option<WireBounds>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSecondInstance {
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    cwd: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSubWindowState {
    window_id: u32,
    state: WireWindowState,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSubWindowTitleBar {
    window_id: u32,
    #[serde(default)]
    top: f32,
    #[serde(default)]
    right: f32,
    #[serde(default)]
    bottom: f32,
    #[serde(default)]
    left: f32,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSubWindowClosePress {
    window_id: u32,
    #[serde(default)]
    reason: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSubWindowId {
    window_id: u32,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireSystemQuitToken {
    token: u64,
}

/// Outcome of asking the app about a user or system quit request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum QuitAskOutcome {
    /// The app is not intercepting this request; proceed immediately.
    Proceed,
    /// Dispatch `WindowEvent::QuitRequest` on the root node.
    Notify,
    /// Joined an already-pending shared confirmation; do not send a duplicate event.
    Joined,
}

/// Resolution for a pending HarmonyOS `AbilityStage.onPrepareTerminationAsync` request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SystemQuitDecision {
    pub(crate) token: u64,
    pub(crate) allow: bool,
}

/// Desktop quit-confirmation state (`SetQuitOnRequest`, `SetQuitRequestOptions`,
/// `CancelQuitRequest`, and system termination requests).
#[derive(Debug, Default)]
pub(crate) struct QuitRequests {
    /// `true` while the app listens to quit requests (`DesktopCommand::SetQuitOnRequest(false)`).
    listening: bool,
    /// Additional quit request sources (`DesktopCommand::SetQuitRequestOptions`).
    options: QuitRequestOptions,
    /// Pending shared confirmation when `options.system` is enabled:
    /// `Some(false)` for user-only, `Some(true)` while holding a system termination.
    pending: Option<bool>,
    /// System termination tokens currently awaiting an app decision.
    system_tokens: Vec<u64>,
    /// Monotonic counter incremented when a confirmation starts or upgrades to system.
    serial: u64,
    /// Deferred cancellation recorded when `SetQuitOnRequest(true)` arrives while a
    /// confirmation is pending, flushed at the end of the mount batch so a same-batch
    /// `DesktopCommand::Quit` approves the request first.
    deferred_cancel_serial: Option<u64>,
}

impl QuitRequests {
    /// Whether `AbilityStage.onPrepareTerminationAsync` should intercept system termination.
    pub(crate) fn intercepts_system(&self) -> bool {
        self.listening && self.options.system
    }

    /// Handles a user-initiated quit request (`MenuRole::Quit` or `Ctrl+Q`).
    pub(crate) fn ask_user(&mut self) -> QuitAskOutcome {
        if !self.listening {
            return QuitAskOutcome::Proceed;
        }
        if !self.options.system {
            return QuitAskOutcome::Notify;
        }
        if self.pending.is_some() {
            return QuitAskOutcome::Joined;
        }
        self.serial = self.serial.wrapping_add(1);
        self.pending = Some(false);
        self.deferred_cancel_serial = None;
        QuitAskOutcome::Notify
    }

    /// Handles a HarmonyOS system termination request (`AbilityStage.onPrepareTerminationAsync`).
    pub(crate) fn ask_system(&mut self, token: u64) -> QuitAskOutcome {
        if !self.intercepts_system() {
            return QuitAskOutcome::Proceed;
        }
        self.system_tokens.push(token);
        let was_pending = self.pending.is_some();
        if !was_pending || self.pending != Some(true) {
            self.serial = self.serial.wrapping_add(1);
            self.pending = Some(true);
            self.deferred_cancel_serial = None;
        }
        if was_pending {
            QuitAskOutcome::Joined
        } else {
            QuitAskOutcome::Notify
        }
    }

    /// Approves any pending quit confirmation (`DesktopCommand::Quit`).
    pub(crate) fn approve(&mut self) -> Vec<SystemQuitDecision> {
        self.pending = None;
        self.deferred_cancel_serial = None;
        self.drain_tokens(true)
    }

    /// Cancels any pending quit confirmation (`DesktopCommand::CancelQuitRequest`).
    pub(crate) fn cancel(&mut self) -> Vec<SystemQuitDecision> {
        self.pending = None;
        self.deferred_cancel_serial = None;
        self.drain_tokens(false)
    }

    /// Records that ArkTS timed out and cancelled a pending system termination token
    /// before HarmonyOS's 10-second `onPrepareTerminationAsync` deadline.
    pub(crate) fn system_timeout(&mut self, token: u64) -> bool {
        self.system_tokens.retain(|&t| t != token);
        if self.system_tokens.is_empty() && self.pending == Some(true) {
            self.pending = None;
            self.deferred_cancel_serial = None;
            true
        } else {
            false
        }
    }

    /// Updates `DesktopCommand::SetQuitOnRequest(quit_on_request)`.
    /// Returns whether `intercepts_system()` changed.
    pub(crate) fn set_quit_on_request(&mut self, quit_on_request: bool) -> bool {
        let prev = self.intercepts_system();
        self.listening = !quit_on_request;
        if self.listening {
            self.deferred_cancel_serial = None;
        } else if self.pending.is_some() {
            self.deferred_cancel_serial = Some(self.serial);
        }
        self.intercepts_system() != prev
    }

    /// Flushes a deferred cancellation recorded by `SetQuitOnRequest(true)` if the
    /// same confirmation is still unanswered at the end of the mount batch.
    pub(crate) fn finish_batch(&mut self) -> Vec<SystemQuitDecision> {
        if self.deferred_cancel_serial.take() == Some(self.serial) && self.pending.is_some() {
            self.cancel()
        } else {
            Vec::new()
        }
    }

    /// Updates `DesktopCommand::SetQuitRequestOptions(options)`, cancelling any pending
    /// confirmation. Returns `(intercepts_system_changed, decisions)`.
    pub(crate) fn set_options(
        &mut self,
        options: QuitRequestOptions,
    ) -> (bool, Vec<SystemQuitDecision>) {
        let prev = self.intercepts_system();
        self.options = options;
        let decisions = self.cancel();
        (self.intercepts_system() != prev, decisions)
    }

    /// Resets all quit-confirmation state when the surface closes/restarts.
    /// Returns `(was_intercepting_system, decisions)`.
    pub(crate) fn reset(&mut self) -> (bool, Vec<SystemQuitDecision>) {
        let was_intercepting = self.intercepts_system();
        self.listening = false;
        self.options = QuitRequestOptions::default();
        let decisions = self.cancel();
        (was_intercepting, decisions)
    }

    fn drain_tokens(&mut self, allow: bool) -> Vec<SystemQuitDecision> {
        self.system_tokens
            .drain(..)
            .map(|token| SystemQuitDecision { token, allow })
            .collect()
    }
}

/// Parsed event sent from `NativeDesktop.ets` into Rust.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum DesktopEvent {
    WindowState(WindowState),
    TitleBar(Edges<Points>),
    Displays(Vec<Display>),
    ClosePress(CloseReason),
    SubWindowState {
        window_id: u32,
        state: WindowState,
    },
    SubWindowTitleBar {
        window_id: u32,
        edges: Edges<Points>,
    },
    SubWindowClosePress {
        window_id: u32,
        reason: CloseReason,
    },
    SubWindowBlur {
        window_id: u32,
    },
    SubWindowDestroyed {
        window_id: u32,
    },
    MenuSelect {
        generation: u32,
        id: u32,
        role: Option<MenuRole>,
    },
    MenuClose {
        generation: u32,
    },
    MenuWillOpen,
    MenuBarDismissed,
    GlobalShortcutRegistered {
        id: u32,
        registered: bool,
    },
    GlobalShortcutTrigger {
        id: u32,
    },
    TrayClick {
        id: u32,
        bounds: Option<Bounds<Points>>,
    },
    SecondInstance(SecondInstance),
    Reopen,
    SystemQuitRequest {
        token: u64,
    },
    SystemQuitTimeout {
        token: u64,
    },
}

fn parse_close_reason(reason: &str) -> CloseReason {
    match reason {
        "shortcut" => CloseReason::Shortcut,
        "menu" => CloseReason::Menu,
        "taskbar" => CloseReason::Taskbar,
        "system" => CloseReason::System,
        _ => CloseReason::CloseButton,
    }
}

pub(crate) fn parse_desktop_event(kind: &str, payload: &str) -> Option<DesktopEvent> {
    match kind {
        "window-state" => serde_json::from_str::<WireWindowState>(payload)
            .ok()
            .map(|state| DesktopEvent::WindowState(state.into_window_state())),
        "title-bar" => serde_json::from_str::<WireTitleBar>(payload)
            .ok()
            .map(|edges| DesktopEvent::TitleBar(edges.into())),
        "displays" => serde_json::from_str::<Vec<WireDisplay>>(payload)
            .ok()
            .map(|list| {
                DesktopEvent::Displays(list.into_iter().map(WireDisplay::into_display).collect())
            }),
        "close-press" => {
            let parsed = serde_json::from_str::<WireClosePress>(payload).ok();
            let reason = parsed
                .as_ref()
                .map(|p| parse_close_reason(&p.reason))
                .unwrap_or(CloseReason::CloseButton);
            Some(DesktopEvent::ClosePress(reason))
        }
        "sub-window-state" => serde_json::from_str::<WireSubWindowState>(payload)
            .ok()
            .map(|msg| DesktopEvent::SubWindowState {
                window_id: msg.window_id,
                state: msg.state.into_window_state(),
            }),
        "sub-window-title-bar" => serde_json::from_str::<WireSubWindowTitleBar>(payload)
            .ok()
            .map(|msg| DesktopEvent::SubWindowTitleBar {
                window_id: msg.window_id,
                edges: WireTitleBar {
                    top: msg.top,
                    right: msg.right,
                    bottom: msg.bottom,
                    left: msg.left,
                }
                .into(),
            }),
        "sub-window-close-press" => serde_json::from_str::<WireSubWindowClosePress>(payload)
            .ok()
            .map(|msg| DesktopEvent::SubWindowClosePress {
                window_id: msg.window_id,
                reason: parse_close_reason(&msg.reason),
            }),
        "sub-window-blur" => serde_json::from_str::<WireSubWindowId>(payload)
            .ok()
            .map(|msg| DesktopEvent::SubWindowBlur {
                window_id: msg.window_id,
            }),
        "sub-window-destroyed" => {
            serde_json::from_str::<WireSubWindowId>(payload)
                .ok()
                .map(|msg| DesktopEvent::SubWindowDestroyed {
                    window_id: msg.window_id,
                })
        }
        "menu-select" => serde_json::from_str::<WireMenuSelect>(payload)
            .ok()
            .map(|select| DesktopEvent::MenuSelect {
                generation: select.generation,
                id: select.id,
                role: select.role.as_deref().and_then(parse_role),
            }),
        "menu-close" => serde_json::from_str::<WireMenuClose>(payload)
            .ok()
            .map(|close| DesktopEvent::MenuClose {
                generation: close.generation,
            }),
        "menu-will-open" => Some(DesktopEvent::MenuWillOpen),
        "menu-bar-dismiss" => Some(DesktopEvent::MenuBarDismissed),
        "global-shortcut-registered" => {
            serde_json::from_str::<WireGlobalShortcutRegistered>(payload)
                .ok()
                .map(|msg| DesktopEvent::GlobalShortcutRegistered {
                    id: msg.id,
                    registered: msg.registered,
                })
        }
        "global-shortcut-trigger" => serde_json::from_str::<WireGlobalShortcutTrigger>(payload)
            .ok()
            .map(|msg| DesktopEvent::GlobalShortcutTrigger { id: msg.id }),
        "tray-click" => serde_json::from_str::<WireTrayClick>(payload)
            .ok()
            .map(|msg| DesktopEvent::TrayClick {
                id: msg.id,
                bounds: msg.bounds.map(Into::into),
            }),
        "second-instance" => serde_json::from_str::<WireSecondInstance>(payload)
            .ok()
            .map(|msg| DesktopEvent::SecondInstance(SecondInstance::new(msg.args, msg.cwd))),
        "reopen" => Some(DesktopEvent::Reopen),
        "system-quit-request" => serde_json::from_str::<WireSystemQuitToken>(payload)
            .ok()
            .map(|msg| DesktopEvent::SystemQuitRequest { token: msg.token }),
        "system-quit-timeout" => serde_json::from_str::<WireSystemQuitToken>(payload)
            .ok()
            .map(|msg| DesktopEvent::SystemQuitTimeout { token: msg.token }),
        _ => None,
    }
}

/// Builds the `EventKind::Menu` payload when a menu action or global shortcut fires.
pub(crate) fn menu_select_payload(id: u32) -> (EventKind, EventPayload) {
    (
        EventKind::Menu,
        EventPayload::Map(vec![("id", PayloadValue::Number(f64::from(id)))]),
    )
}

/// Builds the `EventKind::Menu` payload answering global shortcut registration.
pub(crate) fn global_shortcut_registered_payload(
    id: u32,
    registered: bool,
) -> (EventKind, EventPayload) {
    (
        EventKind::Menu,
        EventPayload::Map(vec![
            ("id", PayloadValue::Number(f64::from(id))),
            ("registered", PayloadValue::Bool(registered)),
        ]),
    )
}

/// Builds the `EventKind::Menu` payload when the tray icon is clicked.
pub(crate) fn tray_click_payload(
    id: u32,
    bounds: Option<Bounds<Points>>,
) -> (EventKind, EventPayload) {
    let mut fields = vec![("id", PayloadValue::Number(f64::from(id)))];
    if let Some(bounds) = bounds {
        fields.push(("bounds", PayloadValue::Bounds(bounds)));
    }
    (EventKind::Menu, EventPayload::Map(fields))
}

/// Builds the `EventKind::Menu` payload when a popup menu is dismissed without a selection.
pub(crate) fn menu_closed_payload() -> (EventKind, EventPayload) {
    (
        EventKind::Menu,
        EventPayload::Map(vec![
            ("id", PayloadValue::Number(0.0)),
            ("closed", PayloadValue::Bool(true)),
        ]),
    )
}

/// Converts a desktop `Shortcut` into HarmonyOS native `OH_Input_AddHotkeyMonitor` `(pre_keys, final_key)`.
/// Supports Ctrl/Alt/Shift/Meta modifiers, and also bare function keys `F1..=F24`.
pub(crate) fn ohos_hotkey(shortcut: Shortcut) -> Option<(Vec<i32>, i32)> {
    let mut pre_keys = Vec::with_capacity(4);
    if shortcut.ctrl {
        pre_keys.push(2072); // KEYCODE_CTRL_LEFT
    }
    if shortcut.alt {
        pre_keys.push(2045); // KEYCODE_ALT_LEFT
    }
    if shortcut.shift {
        pre_keys.push(2047); // KEYCODE_SHIFT_LEFT
    }
    if shortcut.meta {
        pre_keys.push(2076); // KEYCODE_META_LEFT
    }
    let is_function_key = matches!(
        shortcut.key,
        DesktopKey::F(1..=24) | DesktopKey::PrintScreen
    );
    if pre_keys.is_empty() && !is_function_key {
        return None;
    }
    let final_key = match shortcut.key {
        DesktopKey::Char(c) => match c.to_ascii_lowercase() {
            '0'..='9' => 2000 + (c as i32 - '0' as i32),
            'a'..='z' => 2017 + (c.to_ascii_lowercase() as i32 - 'a' as i32),
            ',' => 2043,
            '.' => 2044,
            ' ' => 2050,
            '`' => 2056,
            '-' => 2057,
            '=' => 2058,
            '[' => 2059,
            ']' => 2060,
            '\\' => 2061,
            ';' => 2062,
            '\'' => 2063,
            '/' => 2064,
            _ => return None,
        },
        DesktopKey::Up => 2012,
        DesktopKey::Down => 2013,
        DesktopKey::Left => 2014,
        DesktopKey::Right => 2015,
        DesktopKey::Tab => 2049,
        DesktopKey::Space => 2050,
        DesktopKey::Enter => 2054,
        DesktopKey::Backspace => 2055,
        DesktopKey::PageUp => 2068,
        DesktopKey::PageDown => 2069,
        DesktopKey::Escape => 2070,
        DesktopKey::Delete => 2071,
        DesktopKey::PrintScreen => 2079, // KEYCODE_SYSRQ
        DesktopKey::Home => 2081,
        DesktopKey::End => 2082,
        DesktopKey::Insert => 2083,
        DesktopKey::F(n @ 1..=12) => 2090 + i32::from(n - 1),
        DesktopKey::F(n @ 13..=24) => 2816 + i32::from(n - 13),
        DesktopKey::F(_) => return None,
    };
    Some((pre_keys, final_key))
}

/// Concatenates tray title runs into plain text for platforms that display a single label.
pub(crate) fn tray_title_text(runs: &[nsh_core::desktop::TrayTitleRun]) -> String {
    let mut out = String::new();
    for run in runs {
        out.push_str(&run.text);
    }
    out
}

/// Maps a `DesktopCommand` targeted at the main window (`ROOT_ID`) to a wire command when applicable.
#[allow(dead_code)]
pub(crate) fn main_window_wire_command(command: &DesktopCommand) -> Option<WireCommand> {
    match command {
        DesktopCommand::SetAttributes(attrs) => Some(wire_attributes(attrs)),
        DesktopCommand::Request(req) => Some(wire_request(req)),
        DesktopCommand::Quit => Some(WireCommand::Quit),
        DesktopCommand::Restart => Some(WireCommand::Restart),
        _ => None,
    }
}

pub(crate) fn resize_edge_cursor(edge: ResizeEdge) -> nsh_core::Cursor {
    match edge {
        ResizeEdge::Top | ResizeEdge::Bottom => nsh_core::Cursor::RowResize,
        ResizeEdge::Left | ResizeEdge::Right => nsh_core::Cursor::ColResize,
        ResizeEdge::TopLeft | ResizeEdge::BottomRight => nsh_core::Cursor::NwseResize,
        ResizeEdge::TopRight | ResizeEdge::BottomLeft => nsh_core::Cursor::NeswResize,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_resize_delta(
    edge: ResizeEdge,
    origin: (f32, f32),
    size: (f32, f32),
    dx: f32,
    dy: f32,
    min_size: (f32, f32),
    max_size: (Option<f32>, Option<f32>),
    aspect_ratio: Option<f32>,
) -> ((f32, f32), (f32, f32)) {
    let (mut x, mut y) = origin;
    let (mut w, mut h) = size;
    let min_w = min_size.0.max(1.0);
    let min_h = min_size.1.max(1.0);
    let max_w = max_size.0.map_or(f32::INFINITY, |v| v.max(min_w));
    let max_h = max_size.1.map_or(f32::INFINITY, |v| v.max(min_h));

    match edge {
        ResizeEdge::Right | ResizeEdge::TopRight | ResizeEdge::BottomRight => {
            w = (w + dx).clamp(min_w, max_w);
        }
        ResizeEdge::Left | ResizeEdge::TopLeft | ResizeEdge::BottomLeft => {
            let right = x + w;
            let next_w = (w - dx).clamp(min_w, max_w);
            x = right - next_w;
            w = next_w;
        }
        ResizeEdge::Top | ResizeEdge::Bottom => {}
    }

    match edge {
        ResizeEdge::Bottom | ResizeEdge::BottomRight | ResizeEdge::BottomLeft => {
            h = (h + dy).clamp(min_h, max_h);
        }
        ResizeEdge::Top | ResizeEdge::TopRight | ResizeEdge::TopLeft => {
            let bottom = y + h;
            let next_h = (h - dy).clamp(min_h, max_h);
            y = (bottom - next_h).max(0.0);
            h = (bottom - y).clamp(min_h, max_h);
        }
        ResizeEdge::Left | ResizeEdge::Right => {}
    }

    if let Some(ratio) = aspect_ratio.filter(|r| r.is_finite() && *r > 0.0) {
        let right = origin.0 + size.0;
        let bottom = origin.1 + size.1;
        if matches!(edge, ResizeEdge::Top | ResizeEdge::Bottom) {
            let h_lo = min_h.max(min_w / ratio);
            let h_hi = max_h.min(max_w / ratio);
            if h_lo <= h_hi {
                h = h.clamp(h_lo, h_hi);
            }
            w = (h * ratio).max(1.0);
            if edge == ResizeEdge::Top {
                y = (bottom - h).max(0.0);
                h = (bottom - y).max(1.0);
                w = (h * ratio).max(1.0);
            }
        } else {
            let w_lo = min_w.max(min_h * ratio);
            let w_hi = max_w.min(max_h * ratio);
            if w_lo <= w_hi {
                w = w.clamp(w_lo, w_hi);
            }
            h = (w / ratio).max(1.0);
            if matches!(
                edge,
                ResizeEdge::Left | ResizeEdge::TopLeft | ResizeEdge::BottomLeft
            ) {
                x = right - w;
            }
            if matches!(edge, ResizeEdge::TopLeft | ResizeEdge::TopRight) {
                y = (bottom - h).max(0.0);
                h = (bottom - y).max(1.0);
                w = (h * ratio).max(1.0);
                if edge == ResizeEdge::TopLeft {
                    x = right - w;
                }
            }
        }
    }

    ((x, y), (w, h))
}

pub(crate) fn resize_edge(
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    margin: f32,
) -> Option<ResizeEdge> {
    if !x.is_finite()
        || !y.is_finite()
        || width <= margin * 2.0
        || height <= margin * 2.0
        || x < 0.0
        || y < 0.0
        || x > width
        || y > height
    {
        return None;
    }
    let left = x <= margin;
    let right = x >= width - margin;
    let top = y <= margin;
    let bottom = y >= height - margin;
    match (left, right, top, bottom) {
        (true, _, true, _) => Some(ResizeEdge::TopLeft),
        (_, true, true, _) => Some(ResizeEdge::TopRight),
        (true, _, _, true) => Some(ResizeEdge::BottomLeft),
        (_, true, _, true) => Some(ResizeEdge::BottomRight),
        (true, _, _, _) => Some(ResizeEdge::Left),
        (_, true, _, _) => Some(ResizeEdge::Right),
        (_, _, true, _) => Some(ResizeEdge::Top),
        (_, _, _, true) => Some(ResizeEdge::Bottom),
        _ => None,
    }
}

/// Converts ArkUI axis values into NSH `WheelDelta` (positive `y` scrolls down,
/// positive `x` scrolls right). Mouse wheels report degrees (15° per line) and
/// map Shift+vertical wheel to horizontal lines; touchpads report physical px.
pub(crate) fn wheel_delta_from_axis(
    vx: f64,
    vy: f64,
    is_mouse: bool,
    scale: f32,
    shift: bool,
) -> Option<nsh_core::WheelDelta> {
    let raw_x = if vx.is_finite() { vx as f32 } else { 0.0 };
    let raw_y = if vy.is_finite() { vy as f32 } else { 0.0 };
    if raw_x == 0.0 && raw_y == 0.0 {
        return None;
    }
    if is_mouse {
        let mut lx = raw_x / 15.0;
        let mut ly = raw_y / 15.0;
        if shift && lx == 0.0 && ly != 0.0 {
            lx = ly;
            ly = 0.0;
        }
        Some(nsh_core::WheelDelta::Lines(Point::new(lx, ly)))
    } else {
        let scale = scale.max(1.0);
        Some(nsh_core::WheelDelta::Points(Point::new(
            Points(raw_x / scale),
            Points(raw_y / scale),
        )))
    }
}

/// Converts a vertical mouse-wheel delta (in lines, negative = scroll up) into
/// an NSH `PinchEvent::delta` fraction matching `nsh_core::input::zoom_factor`.
pub(crate) fn ctrl_wheel_pinch_delta(dy_lines: f32) -> f32 {
    if !dy_lines.is_finite() || dy_lines == 0.0 {
        return 0.0;
    }
    nsh_core::input::zoom_factor(dy_lines) - 1.0
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct MainWindowState {
    pub(crate) movable: bool,
    pub(crate) minimizable: bool,
    pub(crate) maximizable: bool,
    pub(crate) closable: bool,
    pub(crate) close_on_escape: bool,
    pub(crate) resizable: bool,
    pub(crate) frame_none: bool,
    pub(crate) title_bar_hidden: bool,
    pub(crate) min_size: Option<Size<Points>>,
    pub(crate) max_size: Option<Size<Points>>,
    pub(crate) aspect_ratio: Option<f32>,
    pub(crate) pointer_events: WindowPointerEvents,
    pub(crate) size_to_content: SizeToContent,
    pub(crate) backdrop: Backdrop,
}

impl Default for MainWindowState {
    fn default() -> Self {
        Self {
            movable: true,
            minimizable: true,
            maximizable: true,
            closable: true,
            close_on_escape: false,
            resizable: true,
            frame_none: false,
            title_bar_hidden: false,
            min_size: None,
            max_size: None,
            aspect_ratio: None,
            pointer_events: WindowPointerEvents::Auto,
            size_to_content: SizeToContent::Off,
            backdrop: Backdrop::None,
        }
    }
}

#[allow(dead_code)]
impl MainWindowState {
    pub(crate) fn apply_attributes(&mut self, attrs: &WindowAttributes) {
        if let Some(movable) = attrs.movable {
            self.movable = movable;
        }
        if let Some(minimizable) = attrs.minimizable {
            self.minimizable = minimizable;
        }
        if let Some(maximizable) = attrs.maximizable {
            self.maximizable = maximizable;
        }
        if let Some(closable) = attrs.closable {
            self.closable = closable;
        }
        if let Some(close_on_escape) = attrs.close_on_escape {
            self.close_on_escape = close_on_escape;
        }
        if let Some(resizable) = attrs.resizable {
            self.resizable = resizable;
        }
        if let Some(frame) = attrs.frame {
            self.frame_none = frame == WindowFrameStyle::None;
        }
        if let Some(title_bar) = attrs.title_bar {
            self.title_bar_hidden = title_bar_hidden(title_bar);
        }
        if let Some(min_size) = attrs.min_size {
            self.min_size = min_size;
        }
        if let Some(max_size) = attrs.max_size {
            self.max_size = max_size;
        }
        if let Some(aspect_ratio) = attrs.aspect_ratio {
            self.aspect_ratio = aspect_ratio.filter(|r| r.is_finite() && *r > 0.0);
        }
        if let Some(pointer_events) = attrs.pointer_events {
            self.pointer_events = pointer_events;
        }
        if let Some(size_to_content) = attrs.size_to_content {
            self.size_to_content = size_to_content;
        }
        if let Some(backdrop) = attrs.backdrop {
            self.backdrop = backdrop;
        }
    }

    pub(crate) fn can_resize(&self, mode: WindowMode) -> bool {
        mode == WindowMode::Normal
            && self.resizable
            && matches!(self.size_to_content, SizeToContent::Off)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_core::{
        desktop::MenuAction,
        keymap::{Modifiers, When},
    };

    #[test]
    fn desktop_idiom_maps_to_linux_without_native_header() {
        assert_eq!(os_for_idiom(Idiom::Desktop), Os::Linux);
        assert_eq!(os_for_idiom(Idiom::Phone), Os::Android);
        assert_eq!(os_for_idiom(Idiom::Pad), Os::Android);
        assert_eq!(os_for_idiom(Idiom::Tv), Os::Android);

        assert_eq!(header_heights_for_os(Os::Linux), nsh_core::NO_NATIVE_HEADER);
        assert_eq!(
            header_heights_for_os(Os::Android),
            (Points(52.0), Points(52.0))
        );
    }

    #[test]
    fn menu_bar_visibility_respects_os_mode_and_title_bar_state() {
        assert!(menu_bar_visible(
            Os::Linux,
            true,
            false,
            false,
            false,
            MenuBarMode::Shown,
            false,
        ));
        assert!(!menu_bar_visible(
            Os::Android,
            true,
            false,
            false,
            false,
            MenuBarMode::Shown,
            false,
        ));
        assert!(!menu_bar_visible(
            Os::Linux,
            false,
            false,
            false,
            false,
            MenuBarMode::Shown,
            false,
        ));
        assert!(!menu_bar_visible(
            Os::Linux,
            true,
            true,
            false,
            false,
            MenuBarMode::Shown,
            false,
        ));
        assert!(!menu_bar_visible(
            Os::Linux,
            true,
            false,
            true,
            false,
            MenuBarMode::Shown,
            false,
        ));
        assert!(!menu_bar_visible(
            Os::Linux,
            true,
            false,
            false,
            true,
            MenuBarMode::Shown,
            false,
        ));
        assert!(!menu_bar_visible(
            Os::Linux,
            true,
            false,
            false,
            true,
            MenuBarMode::AutoHide,
            true,
        ));
        assert!(!menu_bar_visible(
            Os::Linux,
            true,
            false,
            false,
            false,
            MenuBarMode::AutoHide,
            false,
        ));
        assert!(menu_bar_visible(
            Os::Linux,
            true,
            false,
            false,
            false,
            MenuBarMode::AutoHide,
            true,
        ));

        let mut main = MainWindowState::default();
        assert!(!main.title_bar_hidden);
        let mut hidden_tb = TitleBarOptions::default();
        hidden_tb.style = TitleBarStyle::Hidden;
        let mut attrs = WindowAttributes::default();
        attrs.title_bar = Some(hidden_tb);
        main.apply_attributes(&attrs);
        assert!(main.title_bar_hidden);

        // Changing frame without title_bar preserves explicit title_bar_hidden.
        let mut frame_attrs = WindowAttributes::default();
        frame_attrs.frame = Some(WindowFrameStyle::None);
        main.apply_attributes(&frame_attrs);
        assert!(main.frame_none && main.title_bar_hidden);

        frame_attrs.frame = Some(WindowFrameStyle::Default);
        main.apply_attributes(&frame_attrs);
        assert!(!main.frame_none && main.title_bar_hidden);

        let mut default_tb = TitleBarOptions::default();
        default_tb.style = TitleBarStyle::Default;
        let mut attrs = WindowAttributes::default();
        attrs.title_bar = Some(default_tb);
        main.apply_attributes(&attrs);
        assert!(!main.title_bar_hidden);

        let top_items = vec![
            MenuItem::Separator,
            MenuItem::Submenu {
                label: "File".into(),
                enabled: true,
                icon: None,
                symbol: None,
                inline: false,
                items: Vec::new(),
            },
            MenuItem::Submenu {
                label: "Edit".into(),
                enabled: false,
                icon: None,
                symbol: None,
                inline: false,
                items: Vec::new(),
            },
            MenuItem::Submenu {
                label: "View".into(),
                enabled: true,
                icon: None,
                symbol: None,
                inline: false,
                items: Vec::new(),
            },
        ];
        let labels = MenuLabels::default();
        let wire_items = serialize_menu_items(&top_items, &labels);
        assert_eq!(menu_bar_first_index(&wire_items), Some(1));
        assert_eq!(menu_bar_initial_index(&wire_items, 'f'), Some(1));
        assert_eq!(menu_bar_initial_index(&wire_items, 'e'), None);
        assert_eq!(menu_bar_initial_index(&wire_items, 'V'), Some(3));
        assert!(menu_bar_has_initial(&top_items, 'f', &labels));
        assert!(!menu_bar_has_initial(&top_items, 'e', &labels));
        assert!(menu_bar_has_initial(&top_items, 'V', &labels));

        // Top-level MenuRole item with empty custom label resolves via MenuLabels.
        let role_items = vec![MenuItem::Action(MenuAction {
            id: 0,
            label: String::new(),
            shortcut: None,
            enabled: true,
            checked: None,
            role: Some(MenuRole::Quit),
            when: When::Always,
            icon: None,
            symbol: None,
            subtitle: None,
            destructive: false,
        })];
        assert!(menu_bar_has_initial(&role_items, 'q', &labels));
        assert!(!menu_bar_has_initial(&role_items, 'z', &labels));

        let wire = serde_json::to_value(&WireCommand::SetMenuBar {
            visible: true,
            target_id: Some(7),
            open_index: Some(1),
            items: vec![WireMenuItem {
                kind: "submenu".into(),
                id: 0,
                label: "File".into(),
                enabled: true,
                checked: None,
                shortcut: None,
                role: None,
                destructive: false,
                icon: None,
                items: Vec::new(),
            }],
        })
        .unwrap();
        assert_eq!(wire["op"], "setMenuBar");
        assert_eq!(wire["visible"], true);
        assert_eq!(wire["targetId"], 7);
        assert_eq!(wire["openIndex"], 1);
        assert_eq!(wire["items"][0]["label"], "File");
    }

    #[test]
    fn inline_sections_expand_and_format_linux_shortcuts() {
        let action = |id: u32, label: &str, shortcut: Option<&str>, checked: Option<bool>| {
            MenuItem::Action(MenuAction {
                id,
                label: label.into(),
                shortcut: shortcut.map(|s| Shortcut::parse(s, false).unwrap()),
                enabled: true,
                checked,
                role: None,
                when: When::Always,
                icon: None,
                symbol: None,
                subtitle: None,
                destructive: false,
            })
        };
        let items = [
            MenuItem::Submenu {
                label: "Sort by".into(),
                enabled: true,
                inline: true,
                icon: None,
                symbol: None,
                items: vec![
                    action(1, "Name", None, Some(true)),
                    action(2, "Date", None, Some(false)),
                ],
            },
            action(3, "Share", Some("mod+shift+s"), None),
            MenuItem::Submenu {
                label: "More".into(),
                enabled: true,
                inline: false,
                icon: None,
                symbol: None,
                items: vec![MenuItem::Action(MenuAction {
                    id: 0,
                    label: String::new(),
                    shortcut: None,
                    enabled: true,
                    checked: None,
                    role: Some(MenuRole::Copy),
                    when: When::Always,
                    icon: None,
                    symbol: None,
                    subtitle: None,
                    destructive: false,
                })],
            },
        ];
        let wire = serialize_menu_items(&items, &MenuLabels::default());
        assert_eq!(wire.len(), 5);
        assert_eq!(wire[0].label, "Name");
        assert_eq!(wire[0].checked, Some(true));
        assert_eq!(wire[1].label, "Date");
        assert_eq!(wire[2].kind, "separator");
        assert_eq!(wire[3].label, "Share");
        assert_eq!(wire[3].shortcut.as_deref(), Some("Ctrl+Shift+S"));
        assert_eq!(wire[4].kind, "submenu");
        assert_eq!(wire[4].items[0].label, "Copy");
        assert_eq!(wire[4].items[0].shortcut.as_deref(), Some("Ctrl+C"));
        assert_eq!(wire[4].items[0].role.as_deref(), Some("copy"));
    }

    #[test]
    fn desktop_events_round_trip_window_state_displays_and_title_bar() {
        let state_event = parse_desktop_event(
            "window-state",
            r#"{"mode":"maximized","minimized":false,"visible":true,"focused":true,"bounds":{"x":10,"y":20,"width":1200,"height":800},"displayName":"display-0","scaleFactor":2.0}"#,
        )
        .unwrap();
        let DesktopEvent::WindowState(state) = state_event else {
            panic!("expected window state");
        };
        assert_eq!(state.mode, WindowMode::Maximized);
        assert!(state.visible && state.focused && !state.minimized);
        assert_eq!(state.bounds.origin.x, Points(10.0));
        assert_eq!(state.bounds.size.width, Points(1200.0));
        assert_eq!(state.display, Some(DisplayId::from_name(b"display-0")));
        assert_eq!(state.scale_factor, 2.0);

        let bar_event =
            parse_desktop_event("title-bar", r#"{"top":44,"right":136,"left":0,"bottom":0}"#)
                .unwrap();
        assert_eq!(
            bar_event,
            DesktopEvent::TitleBar(Edges {
                top: Points(44.0),
                right: Points(136.0),
                bottom: Points::ZERO,
                left: Points::ZERO,
            })
        );

        let displays_event = parse_desktop_event(
            "displays",
            r#"[{"idName":"display-0","name":"Built-in Display","bounds":{"x":0,"y":0,"width":1560,"height":1040},"primary":true,"scaleFactor":2.0,"refreshRate":60.0}]"#,
        )
        .unwrap();
        let DesktopEvent::Displays(list) = displays_event else {
            panic!("expected displays");
        };
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, DisplayId::from_name(b"display-0"));
        assert_eq!(list[0].name, "Built-in Display");
        assert!(list[0].primary);
        assert_eq!(list[0].refresh_rate, Some(60.0));
    }

    #[test]
    fn app_window_controls_hide_native_buttons_and_screen_saver_uses_top_level() {
        let mut attrs = WindowAttributes::default();
        let mut bar = TitleBarOptions::default();
        bar.controls = TitleBarControls::App;
        attrs.title_bar = Some(bar);
        attrs.level = Some(WindowLevel::ScreenSaver);
        let wire = serde_json::to_value(wire_attributes(&attrs)).unwrap();
        assert_eq!(wire["titleBarStyle"], "hidden");
        assert_eq!(wire["level"], "aboveDock");
    }

    #[test]
    fn wire_attributes_serializes_hidden_title_bar_and_shadow() {
        let mut attrs = WindowAttributes::default();
        attrs.title = Some("Gallery".into());
        attrs.shadow = Some(false);
        attrs.movable = Some(false);
        attrs.resizable = Some(false);
        let mut title_bar = TitleBarOptions::default();
        title_bar.style = TitleBarStyle::Hidden;
        title_bar.height = Some(Points(44.0));
        attrs.title_bar = Some(title_bar);
        let json = serde_json::to_value(wire_attributes(&attrs)).unwrap();
        assert_eq!(json["op"], "setAttributes");
        assert_eq!(json["title"], "Gallery");
        assert_eq!(json["titleBarStyle"], "hidden");
        assert_eq!(json["titleBarHeight"], 44.0);
        assert_eq!(json["shadow"], false);
        assert_eq!(json["movable"], false);
        assert_eq!(json["resizable"], false);
        assert_eq!(
            main_window_wire_command(&DesktopCommand::Restart),
            Some(WireCommand::Restart)
        );
    }

    #[test]
    fn keystroke_maps_to_desktop_shortcut() {
        let stroke = Keystroke {
            key: KeymapKey::Char('q'),
            modifiers: Modifiers {
                ctrl: true,
                ..Modifiers::default()
            },
        };
        assert_eq!(
            shortcut_from_keystroke(stroke),
            Some(Shortcut::parse("ctrl+q", false).unwrap())
        );

        // Ctrl+Alt+Q without AltGr produces a menu shortcut; with AltGr it must not.
        let ctrl_alt_q = Keystroke {
            key: KeymapKey::Char('q'),
            modifiers: Modifiers {
                ctrl: true,
                alt: true,
                alt_graph: false,
                ..Modifiers::default()
            },
        };
        assert_eq!(
            shortcut_from_keystroke(ctrl_alt_q),
            Some(Shortcut::parse("ctrl+alt+q", false).unwrap())
        );
        let altgr_q = Keystroke {
            key: KeymapKey::Char('q'),
            modifiers: Modifiers {
                ctrl: true,
                alt: true,
                alt_graph: true,
                ..Modifiers::default()
            },
        };
        assert_eq!(shortcut_from_keystroke(altgr_q), None);
    }

    #[test]
    fn ohos_hotkey_maps_modifiers_letters_digits_and_function_keys() {
        let s = Shortcut::parse("ctrl+alt+k", false).unwrap();
        assert_eq!(ohos_hotkey(s), Some((vec![2072, 2045], 2027)));

        let f12 = Shortcut::parse("ctrl+shift+f12", false).unwrap();
        assert_eq!(ohos_hotkey(f12), Some((vec![2072, 2047], 2101)));

        let f13 = Shortcut::parse("alt+f13", false).unwrap();
        assert_eq!(ohos_hotkey(f13), Some((vec![2045], 2816)));

        let digit = Shortcut::parse("ctrl+9", false).unwrap();
        assert_eq!(ohos_hotkey(digit), Some((vec![2072], 2009)));

        // Meta modifier and bare function keys are supported natively.
        assert_eq!(
            ohos_hotkey(Shortcut::parse("cmd+k", true).unwrap()),
            Some((vec![2076], 2027))
        );
        assert_eq!(
            ohos_hotkey(Shortcut::parse("f5", false).unwrap()),
            Some((vec![], 2094))
        );

        assert_eq!(
            ohos_hotkey(Shortcut::parse("PrintScreen", false).unwrap()),
            Some((vec![], 2079))
        );
        // Unmodified character keys are rejected.
        assert_eq!(ohos_hotkey(Shortcut::parse("k", false).unwrap()), None);
    }

    #[test]
    fn desktop_events_parse_menu_bar_dismiss_and_reopen() {
        assert_eq!(
            parse_desktop_event("menu-bar-dismiss", "{}"),
            Some(DesktopEvent::MenuBarDismissed)
        );
        assert_eq!(
            parse_desktop_event("reopen", "{}"),
            Some(DesktopEvent::Reopen)
        );
    }

    #[test]
    fn desktop_events_parse_global_shortcut_tray_and_second_instance() {
        assert_eq!(
            parse_desktop_event(
                "global-shortcut-registered",
                r#"{"id":101,"registered":true}"#
            ),
            Some(DesktopEvent::GlobalShortcutRegistered {
                id: 101,
                registered: true,
            })
        );
        assert_eq!(
            parse_desktop_event("global-shortcut-trigger", r#"{"id":101}"#),
            Some(DesktopEvent::GlobalShortcutTrigger { id: 101 })
        );
        assert_eq!(
            parse_desktop_event("tray-click", r#"{"id":42}"#),
            Some(DesktopEvent::TrayClick {
                id: 42,
                bounds: None,
            })
        );
        assert_eq!(
            parse_desktop_event(
                "tray-click",
                r#"{"id":42,"bounds":{"x":1200,"y":0,"width":24,"height":24}}"#
            ),
            Some(DesktopEvent::TrayClick {
                id: 42,
                bounds: Some(Bounds::new(
                    Point::new(Points(1200.0), Points(0.0)),
                    Size::new(Points(24.0), Points(24.0)),
                )),
            })
        );
        assert_eq!(
            parse_desktop_event(
                "second-instance",
                r#"{"args":["nsh://demo","--open"],"cwd":"/data"}"#
            ),
            Some(DesktopEvent::SecondInstance(SecondInstance::new(
                vec!["nsh://demo".into(), "--open".into()],
                "/data",
            )))
        );
    }

    #[test]
    fn resize_edge_detects_edges_corners_and_cursors() {
        assert_eq!(
            resize_edge(2.0, 2.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::TopLeft)
        );
        assert_eq!(
            resize_edge(398.0, 3.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::TopRight)
        );
        assert_eq!(
            resize_edge(3.0, 297.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::BottomLeft)
        );
        assert_eq!(
            resize_edge(396.0, 296.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::BottomRight)
        );
        assert_eq!(
            resize_edge(200.0, 2.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::Top)
        );
        assert_eq!(
            resize_edge(200.0, 298.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::Bottom)
        );
        assert_eq!(
            resize_edge(2.0, 150.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::Left)
        );
        assert_eq!(
            resize_edge(398.0, 150.0, 400.0, 300.0, 6.0),
            Some(ResizeEdge::Right)
        );
        assert_eq!(resize_edge(200.0, 150.0, 400.0, 300.0, 6.0), None);
        assert_eq!(
            resize_edge_cursor(ResizeEdge::Right),
            nsh_core::Cursor::ColResize
        );
        assert_eq!(
            resize_edge_cursor(ResizeEdge::Bottom),
            nsh_core::Cursor::RowResize
        );
        assert_eq!(
            resize_edge_cursor(ResizeEdge::BottomRight),
            nsh_core::Cursor::NwseResize
        );
        assert_eq!(
            resize_edge_cursor(ResizeEdge::TopRight),
            nsh_core::Cursor::NeswResize
        );
    }

    #[test]
    fn resize_edge_apply_delta_clamps_and_anchors_opposite_edge() {
        let (origin, size) = apply_resize_delta(
            ResizeEdge::Left,
            (100.0, 50.0),
            (400.0, 300.0),
            50.0,
            0.0,
            (200.0, 150.0),
            (Some(800.0), Some(600.0)),
            None,
        );
        assert_eq!(origin, (150.0, 50.0));
        assert_eq!(size, (350.0, 300.0));

        // Clamping at min_size keeps the right edge anchored at 100 + 400 = 500.
        let (origin, size) = apply_resize_delta(
            ResizeEdge::Left,
            (100.0, 50.0),
            (400.0, 300.0),
            350.0,
            0.0,
            (200.0, 150.0),
            (Some(800.0), Some(600.0)),
            None,
        );
        assert_eq!(origin, (300.0, 50.0));
        assert_eq!(size, (200.0, 300.0));

        // BottomRight grows width/height without moving origin, including with no max bound.
        let (origin, size) = apply_resize_delta(
            ResizeEdge::BottomRight,
            (100.0, 50.0),
            (400.0, 300.0),
            40.0,
            -20.0,
            (1.0, 1.0),
            (None, None),
            None,
        );
        assert_eq!(origin, (100.0, 50.0));
        assert_eq!(size, (440.0, 280.0));
    }

    #[test]
    fn wheel_delta_handles_mouse_lines_shift_swap_and_touchpad_points() {
        assert_eq!(
            wheel_delta_from_axis(0.0, 45.0, true, 2.0, false),
            Some(nsh_core::WheelDelta::Lines(Point::new(0.0, 3.0)))
        );
        assert_eq!(
            wheel_delta_from_axis(0.0, 45.0, true, 2.0, true),
            Some(nsh_core::WheelDelta::Lines(Point::new(3.0, 0.0)))
        );
        assert_eq!(
            wheel_delta_from_axis(16.0, -24.0, false, 2.0, false),
            Some(nsh_core::WheelDelta::Points(Point::new(
                Points(8.0),
                Points(-12.0),
            )))
        );
        assert_eq!(wheel_delta_from_axis(0.0, 0.0, true, 2.0, false), None);
    }

    #[test]
    fn ctrl_wheel_pinch_delta_matches_zoom_direction() {
        assert!(ctrl_wheel_pinch_delta(-1.0) > 0.0);
        assert!(ctrl_wheel_pinch_delta(1.0) < 0.0);
        assert_eq!(ctrl_wheel_pinch_delta(0.0), 0.0);
    }

    #[test]
    fn wire_open_sub_window_and_scoped_commands_serialize_window_id() {
        let mut attrs = WindowAttributes::default();
        attrs.title = Some("Inspector".into());
        attrs.transparent = Some(true);
        attrs.close_on_blur = Some(true);
        attrs.activate = Some(false);
        attrs.frame = Some(WindowFrameStyle::None);
        attrs.level = Some(WindowLevel::Floating);
        attrs.backdrop = Some(Backdrop::Sidebar);

        let mut options = nsh_core::desktop::WindowOptions::default();
        options.kind = WindowKind::Panel;
        options.modal = false;
        options.default_position = Some(WindowPosition::ParentCenter);
        options.default_size = Some(Size::new(Points(320.0), Points(440.0)));
        options.default_mode = Some(WindowMode::Normal);
        options.attributes = attrs.clone();

        let mut open = OpenWindow::default();
        open.options = options;
        open.parent = Some(7);
        let open_json =
            serde_json::to_value(wire_open_sub_window(42, &open, (320.0, 440.0))).unwrap();
        assert_eq!(open_json["op"], "openSubWindow");
        assert_eq!(open_json["windowId"], 42);
        assert_eq!(open_json["kind"], "panel");
        assert_eq!(open_json["modal"], false);
        assert_eq!(open_json["parentWindowId"], 7);
        assert_eq!(open_json["width"], 320.0);
        assert_eq!(open_json["height"], 440.0);
        assert_eq!(open_json["position"], "parentCenter");
        assert_eq!(open_json["title"], "Inspector");
        assert_eq!(open_json["transparent"], true);
        assert_eq!(open_json["closeOnBlur"], true);
        assert_eq!(open_json["activate"], false);
        assert_eq!(open_json["frame"], "none");
        assert_eq!(open_json["level"], "floating");
        assert_eq!(open_json["backdrop"], "sidebar");

        let attr_json = serde_json::to_value(wire_attributes_for(Some(42), &attrs)).unwrap();
        assert_eq!(attr_json["op"], "setAttributes");
        assert_eq!(attr_json["windowId"], 42);
        assert_eq!(attr_json["closeOnBlur"], true);
        assert_eq!(attr_json["backdrop"], "sidebar");

        let req_json = serde_json::to_value(wire_request_for(
            Some(42),
            &WindowRequest::SetContentSize {
                width: Some(Points(320.0)),
                height: Some(Points(280.0)),
            },
        ))
        .unwrap();
        assert_eq!(req_json["op"], "request");
        assert_eq!(req_json["windowId"], 42);
        assert_eq!(req_json["action"], "setContentSize");
        assert_eq!(req_json["width"], 320.0);
        assert_eq!(req_json["height"], 280.0);

        let display_id = DisplayId::from_name(b"display-1");
        let mut open_with_display = open.clone();
        open_with_display.options.display = Some(display_id);
        let open_disp_cmd = wire_open_sub_window_for(43, &open_with_display, (320.0, 440.0), false);
        assert!(matches!(
            &open_disp_cmd,
            WireCommand::OpenSubWindow { display: Some(hex), .. }
                if *hex == format!("{:016x}", display_id.0)
        ));
        let open_disp_json = serde_json::to_value(open_disp_cmd).unwrap();
        assert_eq!(open_disp_json["display"], format!("{:016x}", display_id.0));

        let mut open_with_placement = open_with_display.clone();
        let mut placement = WindowPlacement::default();
        placement.bounds = Bounds::new(
            Point::new(Points(140.0), Points(180.0)),
            Size::new(Points(320.0), Points(440.0)),
        );
        open_with_placement.placement = Some(placement);
        let open_placed_cmd =
            wire_open_sub_window_for(44, &open_with_placement, (320.0, 440.0), false);
        assert!(matches!(
            &open_placed_cmd,
            WireCommand::OpenSubWindow { display: None, .. }
        ));
        let open_placed_json = serde_json::to_value(open_placed_cmd).unwrap();
        assert!(open_placed_json.get("display").is_none());
        assert_eq!(open_placed_json["position"], "at");
        assert_eq!(open_placed_json["x"], 140.0);
        assert_eq!(open_placed_json["y"], 180.0);

        let center_json = serde_json::to_value(wire_request_for(
            Some(42),
            &WindowRequest::Center {
                display: Some(display_id),
            },
        ))
        .unwrap();
        assert_eq!(center_json["op"], "request");
        assert_eq!(center_json["windowId"], 42);
        assert_eq!(center_json["action"], "center");
        assert_eq!(center_json["display"], format!("{:016x}", display_id.0));
    }

    #[test]
    fn main_window_launch_and_state_respect_options_and_kept_placement() {
        let mut options = MainWindowOptions::default();
        // When no launch overrides are configured, let HarmonyOS pick the system default geometry.
        assert_eq!(wire_main_window_launch(&options, None), None);

        options.default_size = Some(Size::new(Points(720.0), Points(500.0)));
        options.attributes.max_size = Some(Some(Size::new(Points(640.0), Points(480.0))));
        let clamped_json =
            serde_json::to_value(wire_main_window_launch(&options, None).unwrap()).unwrap();
        assert_eq!(clamped_json["width"], 640.0);
        assert_eq!(clamped_json["height"], 480.0);
        assert_eq!(clamped_json["contentSized"], true);
        options.attributes.max_size = None;

        options.attributes.min_size = Some(Some(Size::new(Points(800.0), Points(600.0))));
        let min_json =
            serde_json::to_value(wire_main_window_launch(&options, None).unwrap()).unwrap();
        assert_eq!(min_json["width"], 800.0);
        assert_eq!(min_json["height"], 600.0);
        options.attributes.min_size = None;

        options.default_position = Some(WindowPosition::Center);
        let cmd = wire_main_window_launch(&options, None).unwrap();
        let json = serde_json::to_value(cmd).unwrap();
        assert_eq!(json["op"], "applyMainWindowLaunch");
        assert_eq!(json["width"], 720.0);
        assert_eq!(json["height"], 500.0);
        assert_eq!(json["contentSized"], true);
        assert_eq!(json["position"], "center");
        assert!(json.get("visible").is_none());

        let mut kept = WindowPlacement::default();
        kept.bounds = Bounds::new(
            Point::new(Points(100.0), Points(120.0)),
            Size::new(Points(900.0), Points(640.0)),
        );
        kept.mode = WindowMode::Maximized;
        let kept_json =
            serde_json::to_value(wire_main_window_launch(&options, Some(kept)).unwrap()).unwrap();
        assert_eq!(kept_json["x"], 100.0);
        assert_eq!(kept_json["y"], 120.0);
        assert_eq!(kept_json["width"], 900.0);
        assert_eq!(kept_json["height"], 640.0);
        assert_eq!(kept_json["contentSized"], false);
        assert_eq!(kept_json["mode"], "maximized");

        // Primary window model v2 OpenWindow converts into main-window launch overrides only when set.
        let mut implicit_open = OpenWindow::default();
        implicit_open.implicit = true;
        assert_eq!(wire_open_main_window_launch(&implicit_open), None);
        implicit_open.options.default_size = Some(Size::new(Points(960.0), Points(640.0)));
        implicit_open.options.default_position = Some(WindowPosition::Center);
        let open_main_json =
            serde_json::to_value(wire_open_main_window_launch(&implicit_open).unwrap()).unwrap();
        assert_eq!(open_main_json["op"], "applyMainWindowLaunch");
        assert_eq!(open_main_json["width"], 960.0);
        assert_eq!(open_main_json["height"], 640.0);
        assert_eq!(open_main_json["position"], "center");

        // Subwindow clamping respects explicit min/max without imposing a 120x80 floor.
        let mut small_attrs = WindowAttributes::default();
        assert_eq!(clamp_window_size((48.0, 32.0), &small_attrs), (48.0, 32.0));
        small_attrs.min_size = Some(Some(Size::new(Points(64.0), Points(40.0))));
        assert_eq!(clamp_window_size((48.0, 32.0), &small_attrs), (64.0, 40.0));

        let mut main_state = MainWindowState::default();
        assert!(main_state.can_resize(WindowMode::Normal));
        let mut attrs = WindowAttributes::default();
        attrs.resizable = Some(false);
        attrs.movable = Some(false);
        attrs.maximizable = Some(false);
        attrs.frame = Some(WindowFrameStyle::None);
        main_state.apply_attributes(&attrs);
        assert!(!main_state.can_resize(WindowMode::Normal));
        assert!(!main_state.movable);
        assert!(!main_state.maximizable);
        assert!(main_state.frame_none);
    }

    #[test]
    fn sub_window_events_parse_round_trip() {
        let state_event = parse_desktop_event(
            "sub-window-state",
            r#"{"windowId":42,"state":{"mode":"normal","minimized":false,"visible":true,"focused":true,"bounds":{"x":120,"y":80,"width":640,"height":520},"contentBounds":{"x":120,"y":124,"width":640,"height":476},"displayName":"display-0","scaleFactor":1.9}}"#,
        )
        .unwrap();
        let DesktopEvent::SubWindowState { window_id, state } = state_event else {
            panic!("expected sub-window-state");
        };
        assert_eq!(window_id, 42);
        assert_eq!(state.bounds.origin.x, Points(120.0));
        assert_eq!(state.content_bounds.size.height, Points(476.0));
        assert!(state.focused && state.visible);

        assert_eq!(
            parse_desktop_event(
                "sub-window-title-bar",
                r#"{"windowId":42,"top":40,"right":120,"bottom":0,"left":0}"#,
            ),
            Some(DesktopEvent::SubWindowTitleBar {
                window_id: 42,
                edges: Edges {
                    top: Points(40.0),
                    right: Points(120.0),
                    bottom: Points::ZERO,
                    left: Points::ZERO,
                },
            })
        );
        assert_eq!(
            parse_desktop_event(
                "sub-window-close-press",
                r#"{"windowId":42,"reason":"closeButton"}"#,
            ),
            Some(DesktopEvent::SubWindowClosePress {
                window_id: 42,
                reason: CloseReason::CloseButton,
            })
        );
        assert_eq!(
            parse_desktop_event("sub-window-blur", r#"{"windowId":42}"#),
            Some(DesktopEvent::SubWindowBlur { window_id: 42 })
        );
        assert_eq!(
            parse_desktop_event("sub-window-destroyed", r#"{"windowId":42}"#),
            Some(DesktopEvent::SubWindowDestroyed { window_id: 42 })
        );
    }

    #[test]
    fn park_and_unpark_main_window_and_parent_mapping_serialize_cleanly() {
        let park_with_subs = serde_json::to_value(WireCommand::ParkMainWindow {
            has_open_sub_windows: true,
        })
        .unwrap();
        assert_eq!(park_with_subs["op"], "parkMainWindow");
        assert_eq!(park_with_subs["hasOpenSubWindows"], true);

        let park_alone = serde_json::to_value(WireCommand::ParkMainWindow {
            has_open_sub_windows: false,
        })
        .unwrap();
        assert_eq!(park_alone["op"], "parkMainWindow");
        assert_eq!(park_alone["hasOpenSubWindows"], false);

        let unpark = serde_json::to_value(WireCommand::UnparkMainWindow).unwrap();
        assert_eq!(unpark["op"], "unparkMainWindow");

        let mut open = OpenWindow::default();
        open.parent = Some(10);
        // When logical parent 10 is hosted in the OS main window, wire parentWindowId is omitted
        // so NativeDesktop anchors to mainWindow rather than looking up subwindow 10.
        let main_parent =
            serde_json::to_value(wire_open_sub_window_for(20, &open, (400.0, 300.0), true))
                .unwrap();
        assert!(main_parent.get("parentWindowId").is_none());

        // When logical parent 10 is itself a subwindow, wire parentWindowId is preserved.
        let sub_parent =
            serde_json::to_value(wire_open_sub_window_for(21, &open, (400.0, 300.0), false))
                .unwrap();
        assert_eq!(sub_parent["parentWindowId"], 10);
    }

    #[test]
    fn window_requests_and_hidden_state_preserve_visibility_semantics() {
        for (request, expected_action) in [
            (WindowRequest::Show, "show"),
            (WindowRequest::Hide, "hide"),
            (WindowRequest::Focus, "focus"),
            (WindowRequest::Minimize, "minimize"),
            (WindowRequest::Restore, "restore"),
        ] {
            let wire = serde_json::to_value(wire_request(&request)).unwrap();
            assert_eq!(wire["op"], "request");
            assert_eq!(wire["action"], expected_action);
            assert!(wire.get("windowId").is_none());
        }

        let DesktopEvent::WindowState(hidden) = parse_desktop_event(
            "window-state",
            r#"{"mode":"normal","minimized":false,"visible":false,"focused":false,"bounds":{"x":0,"y":0,"width":900,"height":600},"displayName":"display-0","scaleFactor":2.0}"#,
        )
        .unwrap() else {
            panic!("expected window-state");
        };
        assert!(!hidden.minimized);
        assert!(!hidden.visible);
        assert!(!hidden.focused);

        let DesktopEvent::WindowState(minimized) = parse_desktop_event(
            "window-state",
            r#"{"mode":"maximized","minimized":true,"visible":true,"focused":true,"bounds":{"x":0,"y":0,"width":900,"height":600},"displayName":"display-0","scaleFactor":2.0}"#,
        )
        .unwrap() else {
            panic!("expected window-state");
        };
        assert_eq!(minimized.mode, WindowMode::Maximized);
        assert!(minimized.minimized);
        assert!(!minimized.visible);
        assert!(!minimized.focused);
    }

    #[test]
    fn application_menu_completes_standard_items_and_omits_macos_only_roles() {
        let role_action = |id: u32, role: MenuRole| {
            MenuItem::Action(MenuAction {
                id,
                label: String::new(),
                shortcut: None,
                enabled: true,
                checked: None,
                role: Some(role),
                when: When::Always,
                icon: None,
                symbol: None,
                subtitle: None,
                destructive: false,
            })
        };
        let items = vec![MenuItem::Submenu {
            label: "File".into(),
            enabled: true,
            inline: false,
            icon: None,
            symbol: None,
            items: vec![
                role_action(10, MenuRole::About),
                MenuItem::Separator,
                role_action(11, MenuRole::HideOthers),
                role_action(12, MenuRole::ShowAll),
            ],
        }];
        let labels = MenuLabels::default();
        let completed = complete_application_menu(&items, &labels);
        let wire = serialize_menu_items(&completed, &labels);
        assert!(wire.len() >= 2, "synthesized Edit submenu should be added");
        let file = &wire[0];
        assert_eq!(file.label, "File");
        // About stays, HideOthers/ShowAll are omitted, and trailing separator is trimmed.
        assert!(
            file.items
                .iter()
                .any(|i| i.role.as_deref() == Some("about"))
        );
        assert!(
            file.items
                .iter()
                .all(|i| { !matches!(i.role.as_deref(), Some("hideOthers" | "showAll")) })
        );
        assert!(file.items.last().is_some_and(|i| i.kind != "separator"));
        // Completed bar includes synthesized Quit action.
        let has_quit = wire
            .iter()
            .flat_map(|s| s.items.iter())
            .any(|i| i.role.as_deref() == Some("quit"));
        assert!(has_quit);
    }

    #[test]
    fn aspect_ratio_clamping_resizing_and_box_none_wire_commands() {
        let mut attrs = WindowAttributes::default();
        attrs.min_size = Some(Some(Size::new(Points(300.0), Points(300.0))));
        attrs.aspect_ratio = Some(Some(2.0));
        attrs.pointer_events = Some(WindowPointerEvents::BoxNone);
        assert_eq!(clamp_window_size((400.0, 400.0), &attrs), (600.0, 300.0));

        let wire_attrs = serde_json::to_value(wire_attributes(&attrs)).unwrap();
        assert_eq!(wire_attrs["aspectRatio"], 2.0);
        assert_eq!(wire_attrs["pointerEvents"], "box-none");

        // Dragging right edge keeps ratio 2:1 and respects min_h = 300 -> min_w = 600.
        let (origin, size) = apply_resize_delta(
            ResizeEdge::Right,
            (100.0, 50.0),
            (800.0, 400.0),
            -600.0,
            0.0,
            (300.0, 300.0),
            (None, None),
            Some(2.0),
        );
        assert_eq!(origin, (100.0, 50.0));
        assert_eq!(size, (600.0, 300.0));

        // Dragging top edge anchors bottom edge (50 + 400 = 450).
        let (origin, size) = apply_resize_delta(
            ResizeEdge::Top,
            (100.0, 50.0),
            (800.0, 400.0),
            0.0,
            100.0,
            (1.0, 1.0),
            (None, None),
            Some(2.0),
        );
        assert_eq!(origin, (100.0, 150.0));
        assert_eq!(size, (600.0, 300.0));

        let touchable = serde_json::to_value(WireCommand::SetTouchableAreas {
            window_id: Some(7),
            touchable: true,
            rects: vec![WireBounds {
                x: 10.0,
                y: 20.0,
                width: 100.0,
                height: 40.0,
            }],
        })
        .unwrap();
        assert_eq!(touchable["op"], "setTouchableAreas");
        assert_eq!(touchable["windowId"], 7);
        assert_eq!(touchable["touchable"], true);
        assert_eq!(touchable["rects"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn quit_requests_user_listening_and_cancel() {
        let mut qr = QuitRequests::default();
        assert!(!qr.intercepts_system());
        assert_eq!(qr.ask_user(), QuitAskOutcome::Proceed);

        // Start listening without system option: every user request notifies.
        assert!(!qr.set_quit_on_request(false));
        assert!(!qr.intercepts_system());
        assert_eq!(qr.ask_user(), QuitAskOutcome::Notify);
        assert_eq!(qr.ask_user(), QuitAskOutcome::Notify);
        assert!(qr.cancel().is_empty());

        // Stop listening: returns to immediate quit.
        assert!(!qr.set_quit_on_request(true));
        assert_eq!(qr.ask_user(), QuitAskOutcome::Proceed);
    }

    #[test]
    fn quit_requests_system_option_and_shared_confirmation() {
        let mut qr = QuitRequests::default();
        assert!(!qr.set_quit_on_request(false));
        // System request ignored until options.system is enabled.
        assert_eq!(qr.ask_system(1), QuitAskOutcome::Proceed);

        let (changed, decisions) = qr.set_options(QuitRequestOptions::default().system(true));
        assert!(changed);
        assert!(decisions.is_empty());
        assert!(qr.intercepts_system());

        // User asks first -> notifies; duplicate user request joins; system request joins and upgrades.
        assert_eq!(qr.ask_user(), QuitAskOutcome::Notify);
        assert_eq!(qr.ask_user(), QuitAskOutcome::Joined);
        assert_eq!(qr.ask_system(42), QuitAskOutcome::Joined);

        // Cancel declines the held system token and clears pending state.
        assert_eq!(
            qr.cancel(),
            vec![SystemQuitDecision {
                token: 42,
                allow: false
            }]
        );

        // Next system request notifies again, and approve settles it with allow=true.
        assert_eq!(qr.ask_system(43), QuitAskOutcome::Notify);
        assert_eq!(qr.ask_user(), QuitAskOutcome::Joined);
        assert_eq!(
            qr.approve(),
            vec![SystemQuitDecision {
                token: 43,
                allow: true
            }]
        );
    }

    #[test]
    fn quit_requests_deferred_cancel_on_same_batch_quit_vs_unanswered() {
        let mut qr = QuitRequests::default();
        qr.set_quit_on_request(false);
        qr.set_options(QuitRequestOptions::default().system(true));

        // Same-batch unsubscribe (`SetQuitOnRequest(true)`) + `Quit` approves the held token.
        assert_eq!(qr.ask_system(7), QuitAskOutcome::Notify);
        assert!(qr.set_quit_on_request(true));
        assert_eq!(
            qr.approve(),
            vec![SystemQuitDecision {
                token: 7,
                allow: true
            }]
        );
        assert!(qr.finish_batch().is_empty());

        // Unsubscribe without `Quit` cancels the held token when the batch finishes.
        assert!(qr.set_quit_on_request(false));
        assert_eq!(qr.ask_system(8), QuitAskOutcome::Notify);
        assert!(qr.set_quit_on_request(true));
        assert_eq!(
            qr.finish_batch(),
            vec![SystemQuitDecision {
                token: 8,
                allow: false
            }]
        );
    }

    #[test]
    fn quit_requests_timeout_options_change_and_reset() {
        let mut qr = QuitRequests::default();
        qr.set_quit_on_request(false);
        qr.set_options(QuitRequestOptions::default().system(true));

        // Timeout clears the pending system request so later requests notify again.
        assert_eq!(qr.ask_system(11), QuitAskOutcome::Notify);
        assert!(qr.system_timeout(11));
        assert!(!qr.system_timeout(11));
        assert_eq!(qr.ask_system(12), QuitAskOutcome::Notify);

        // Changing options cancels any pending request and toggles interception.
        let (changed, decisions) = qr.set_options(QuitRequestOptions::default().system(false));
        assert!(changed);
        assert_eq!(
            decisions,
            vec![SystemQuitDecision {
                token: 12,
                allow: false
            }]
        );
        assert!(!qr.intercepts_system());

        // Reset cancels pending system tokens and clears options/listening.
        qr.set_options(QuitRequestOptions::default().system(true));
        assert_eq!(qr.ask_system(13), QuitAskOutcome::Notify);
        let (was_intercepting, decisions) = qr.reset();
        assert!(was_intercepting);
        assert_eq!(
            decisions,
            vec![SystemQuitDecision {
                token: 13,
                allow: false
            }]
        );
        assert!(!qr.intercepts_system());
        assert_eq!(qr.ask_user(), QuitAskOutcome::Proceed);
    }

    #[test]
    fn system_quit_wire_roundtrip() {
        let intercept =
            serde_json::to_value(WireCommand::SetSystemQuitInterception { enabled: true }).unwrap();
        assert_eq!(intercept["op"], "setSystemQuitInterception");
        assert_eq!(intercept["enabled"], true);

        let resolve = serde_json::to_value(WireCommand::ResolveSystemQuit {
            token: 9,
            allow: false,
        })
        .unwrap();
        assert_eq!(resolve["op"], "resolveSystemQuit");
        assert_eq!(resolve["token"], 9);
        assert_eq!(resolve["allow"], false);

        assert_eq!(
            parse_desktop_event("system-quit-request", r#"{"token":5}"#),
            Some(DesktopEvent::SystemQuitRequest { token: 5 })
        );
        assert_eq!(
            parse_desktop_event("system-quit-timeout", r#"{"token":5}"#),
            Some(DesktopEvent::SystemQuitTimeout { token: 5 })
        );
    }

    #[test]
    fn find_wire_menu_item_by_path_resolves_nested_actions_and_reports_missing_labels() {
        let items = vec![
            WireMenuItem {
                kind: "item".into(),
                id: 10,
                label: "Copy".into(),
                enabled: true,
                checked: None,
                shortcut: None,
                role: Some("copy".into()),
                destructive: false,
                icon: None,
                items: Vec::new(),
            },
            WireMenuItem {
                kind: "submenu".into(),
                id: 0,
                label: "Share".into(),
                enabled: true,
                checked: None,
                shortcut: None,
                role: None,
                destructive: false,
                icon: None,
                items: vec![WireMenuItem {
                    kind: "item".into(),
                    id: 22,
                    label: "Mail".into(),
                    enabled: true,
                    checked: None,
                    shortcut: None,
                    role: None,
                    destructive: false,
                    icon: None,
                    items: Vec::new(),
                }],
            },
        ];
        assert_eq!(
            find_wire_menu_item_by_path(&items, &["Copy".into()]),
            Ok((10, Some(MenuRole::Copy)))
        );
        assert_eq!(
            find_wire_menu_item_by_path(&items, &["Share".into(), "Mail".into()]),
            Ok((22, None))
        );
        let err = find_wire_menu_item_by_path(&items, &["Missing".into()]).unwrap_err();
        assert!(err.contains("Copy, Share"), "err={err}");
    }

    #[test]
    fn edit_menu_role_keystrokes_match_linux_keymap_bindings_and_serialize_action_icons() {
        for (role, keys) in [
            (MenuRole::Copy, "mod+c"),
            (MenuRole::Cut, "mod+x"),
            (MenuRole::Paste, "mod+v"),
            (MenuRole::SelectAll, "mod+a"),
            (MenuRole::Undo, "mod+z"),
            (MenuRole::Redo, "ctrl+y"),
        ] {
            let bound = Keystroke::parse(keys, Os::Linux).unwrap();
            assert_eq!(menu_role_keystroke(role), Some(bound), "{role:?}");
        }
        assert_eq!(menu_role_keystroke(MenuRole::About), None);
        assert_eq!(
            parse_desktop_event("menu-will-open", "{}"),
            Some(DesktopEvent::MenuWillOpen)
        );

        let mut main = MainWindowState::default();
        assert!(!main.close_on_escape);
        let mut attrs = WindowAttributes::default();
        attrs.close_on_escape = Some(true);
        main.apply_attributes(&attrs);
        assert!(main.close_on_escape);

        let items = vec![MenuItem::Action(MenuAction {
            id: 42,
            label: "Export".into(),
            subtitle: None,
            shortcut: None,
            enabled: true,
            checked: None,
            role: None,
            when: When::Always,
            icon: Some(nsh_core::ImageSource {
                uri: "asset:/icon.svg".into(),
                size: None,
                scales: Default::default(),
                data: None,
            }),
            symbol: None,
            destructive: false,
        })];
        let wire = serialize_menu_items_with_icons(&items, &MenuLabels::default(), &mut |src| {
            Some(WireTrayIcon {
                format: "rgba".into(),
                width: Some(48),
                height: Some(48),
                white_base64: Some(src.uri.to_string()),
                black_base64: Some(src.uri.to_string()),
                data_base64: None,
            })
        });
        assert_eq!(wire.len(), 1);
        assert_eq!(
            wire[0]
                .icon
                .as_ref()
                .and_then(|i| i.white_base64.as_deref()),
            Some("asset:/icon.svg")
        );

        let src = |uri: &str| {
            Some(nsh_core::ImageSource {
                uri: uri.into(),
                size: None,
                scales: Default::default(),
                data: None,
            })
        };
        let nested = vec![MenuItem::Submenu {
            label: "File".into(),
            enabled: true,
            icon: src("asset:/top.svg"),
            symbol: None,
            inline: false,
            items: vec![MenuItem::Submenu {
                label: "Share".into(),
                enabled: true,
                icon: src("asset:/share.svg"),
                symbol: None,
                inline: false,
                items: Vec::new(),
            }],
        }];
        let resolve = |s: &nsh_core::ImageSource| {
            Some(WireTrayIcon {
                format: "rgba".into(),
                width: Some(48),
                height: Some(48),
                white_base64: Some(s.uri.to_string()),
                black_base64: Some(s.uri.to_string()),
                data_base64: None,
            })
        };
        let popup_wire =
            serialize_menu_items_with_icons(&nested, &MenuLabels::default(), &mut |s| resolve(s));
        assert_eq!(
            popup_wire[0]
                .icon
                .as_ref()
                .and_then(|i| i.white_base64.as_deref()),
            Some("asset:/top.svg")
        );
        assert_eq!(
            popup_wire[0].items[0]
                .icon
                .as_ref()
                .and_then(|i| i.white_base64.as_deref()),
            Some("asset:/share.svg")
        );
        let bar_wire =
            serialize_menu_bar_items_with_icons(&nested, &MenuLabels::default(), &mut |s| {
                resolve(s)
            });
        assert_eq!(bar_wire[0].icon, None);
        assert_eq!(
            bar_wire[0].items[0]
                .icon
                .as_ref()
                .and_then(|i| i.white_base64.as_deref()),
            Some("asset:/share.svg")
        );

        let held = parse_hold_modifiers("mod+shift+alt+super").unwrap();
        assert!(held.ctrl && held.shift && held.alt && held.cmd);
        let single = parse_hold_modifiers(" Shift ").unwrap();
        assert!(single.shift && !single.ctrl && !single.alt && !single.cmd);
        let bad = parse_hold_modifiers("shift+a").unwrap_err();
        assert!(bad.contains("`a` is no modifier key"), "bad={bad}");
        assert!(parse_hold_modifiers("").is_err());
    }

    #[test]
    fn mixed_dpi_and_stacked_display_layouts_and_fallback_resolution() {
        let pd = |id, is_primary, px_x, px_y, px_w, px_h, scale| PhysicalDisplay {
            id,
            is_primary,
            px_x,
            px_y,
            px_w,
            px_h,
            scale,
        };
        let check = |layouts: &[LogicalDisplayLayout]| {
            for (i, a) in layouts.iter().enumerate() {
                for b in &layouts[i + 1..] {
                    assert!(!rects_overlap(
                        [a.lx, a.ly, a.lw, a.lh],
                        [b.lx, b.ly, b.lw, b.lh]
                    ));
                }
            }
        };
        let rect = |d: LogicalDisplayLayout| (d.lx, d.ly, d.lw, d.lh);

        let dual = compute_logical_display_layouts(&[
            pd(0, true, 0.0, 0.0, 1920.0, 1080.0, 1.0),
            pd(1, false, 1920.0, 0.0, 3840.0, 2160.0, 2.0),
        ]);
        check(&dual);
        assert_eq!(rect(dual[0]), (0.0, 0.0, 1920.0, 1080.0));
        assert_eq!(rect(dual[1]), (1920.0, 0.0, 1920.0, 1080.0));

        let left = compute_logical_display_layouts(&[
            pd(10, true, 0.0, 0.0, 1920.0, 1080.0, 1.0),
            pd(20, false, -3840.0, 0.0, 3840.0, 2160.0, 2.0),
        ]);
        check(&left);
        assert_eq!(rect(left[1]), (-1920.0, 0.0, 1920.0, 1080.0));

        let stacked = compute_logical_display_layouts(&[
            pd(0, true, 0.0, 0.0, 3840.0, 2160.0, 2.0),
            pd(1, false, 3840.0, 0.0, 1920.0, 1080.0, 1.0),
            pd(2, false, 3840.0, 1080.0, 1920.0, 1080.0, 1.0),
        ]);
        check(&stacked);
        assert_eq!((stacked[2].lx, stacked[2].ly), (1920.0, 1080.0));

        assert_eq!(
            select_primary_display_id(&[4, 1], Some(0), Some(1)),
            Some(1)
        );
        assert_eq!(
            select_primary_display_id(&[4, 1], Some(4), Some(1)),
            Some(4)
        );
        assert_eq!(
            select_primary_display_id(&[4, 1], Some(0), Some(9)),
            Some(4)
        );
        assert_eq!(select_primary_display_id(&[], Some(0), Some(1)), None);

        let recovered = enumerate_displays_with_fallback(
            || Ok::<Vec<u32>, &str>(Vec::new()),
            || Err::<u32, _>("no primary"),
            || Ok::<u64, &str>(7),
            Ok::<u32, &str>,
        );
        let d7 = DisplayId::from_name(b"display-7");
        assert_eq!(
            resolve_display_numeric_id(&recovered, d7, |&id| u64::from(id)),
            Some(7)
        );

        let d0 = DisplayId::from_name(b"display-0");
        assert_eq!(
            resolve_test_window_display_id(true, Some(Some(1)), Some(d0), |_| Some(0)),
            Ok(Some(1))
        );
        assert!(resolve_test_window_display_id(true, Some(None), Some(d0), |_| Some(0)).is_err());
        assert!(resolve_test_window_display_id(true, None, None, |_| Some(0)).is_err());
        assert_eq!(
            resolve_test_window_display_id(false, Some(None), None, |_| None),
            Ok(None)
        );
    }

    #[test]
    fn wire_attributes_and_sub_window_serialize_capture_flag() {
        let mut attrs = WindowAttributes::default();
        let default_json = serde_json::to_value(wire_attributes(&attrs)).unwrap();
        assert!(default_json.get("capture").is_none());

        attrs.capture = Some(false);
        let private_json = serde_json::to_value(wire_attributes(&attrs)).unwrap();
        assert_eq!(private_json["capture"], false);

        let mut open = OpenWindow::default();
        open.options.attributes.capture = Some(false);
        let open_json =
            serde_json::to_value(wire_open_sub_window(42, &open, (640.0, 480.0))).unwrap();
        assert_eq!(open_json["capture"], false);
    }
}
