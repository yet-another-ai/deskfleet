//! HarmonyOS desktop runtime bindings (`2in1` / PC).
//! Pure protocol conversions, menu expansion, and quit-request state live in [`core`].

mod core;

#[allow(unused_imports)]
pub(crate) use self::core::*;

mod ohos {
    use std::sync::{Arc, Weak, atomic::Ordering};

    use nsh_core::{
        Bounds, Point, Points, Size,
        desktop::{Display, DisplayId, MenuBarMode, MenuItem, MenuLabels, Shortcut},
    };
    use ohos_display_binding::{
        DisplayListener, all_displays, default_display_id, display_available_area, display_by_id,
        display_position, on_available_area_change, on_display_add, on_display_change,
        on_display_remove, primary_display,
    };
    use ohos_multi_modal_input_binding::{HotkeyMonitor, HotkeySpec};
    use rustc_hash::FxHashMap;

    #[cfg(feature = "dev")]
    use super::core::resolve_display_numeric_id;
    use super::core::{
        DesktopEvent, PhysicalDisplay, TRAY_MENU_GENERATION, WireTrayIcon,
        compute_logical_display_layouts, enumerate_displays_with_fallback, ohos_hotkey,
        select_primary_display_id,
    };
    use crate::app::runtime::{Dispatcher, Message};

    fn enumerate_native_display_infos() -> Vec<ohos_display_binding::DisplayInfo> {
        enumerate_displays_with_fallback(
            all_displays,
            primary_display,
            default_display_id,
            display_by_id,
        )
    }

    /// Queries connected displays natively via `ohos-display-binding` (API 14/20).
    pub(crate) fn read_native_displays() -> Vec<Display> {
        let screens = enumerate_native_display_infos();
        if screens.is_empty() {
            return Vec::new();
        }
        let screen_ids: Vec<u64> = screens.iter().map(|s| u64::from(s.id)).collect();
        let primary_id = primary_display().ok().map(|d| u64::from(d.id));
        let default_id = default_display_id().ok();
        let chosen_primary = select_primary_display_id(&screen_ids, primary_id, default_id);

        let physicals: Vec<PhysicalDisplay> = screens
            .iter()
            .map(|info| {
                let scale = if info.density_pixels.is_finite() && info.density_pixels > 0.0 {
                    (info.density_pixels * 10_000.0).round() / 10_000.0
                } else {
                    1.0
                };
                let (raw_x, raw_y) = display_position(u64::from(info.id)).unwrap_or((0, 0));
                let id = u64::from(info.id);
                let is_primary = Some(id) == chosen_primary;
                PhysicalDisplay {
                    id,
                    is_primary,
                    px_x: raw_x as f32,
                    px_y: raw_y as f32,
                    px_w: info.width.max(0) as f32,
                    px_h: info.height.max(0) as f32,
                    scale,
                }
            })
            .collect();
        let layouts = compute_logical_display_layouts(&physicals);

        screens
            .into_iter()
            .zip(layouts)
            .enumerate()
            .map(|(index, (info, layout))| {
                let scale = layout.scale;
                let bounds = Bounds::new(
                    Point::new(Points(layout.lx), Points(layout.ly)),
                    Size::new(Points(layout.lw), Points(layout.lh)),
                );
                let visible_bounds = match display_available_area(u64::from(info.id)) {
                    Ok(a) if a.width > 0 && a.height > 0 => Bounds::new(
                        Point::new(
                            Points(layout.lx + a.left as f32 / scale),
                            Points(layout.ly + a.top as f32 / scale),
                        ),
                        Size::new(
                            Points(a.width as f32 / scale),
                            Points(a.height as f32 / scale),
                        ),
                    ),
                    _ => bounds,
                };
                let is_primary = layout.is_primary;
                let id = DisplayId::from_name(format!("display-{}", info.id).as_bytes());
                let trimmed = info.name.trim();
                let label = if !trimmed.is_empty() && !trimmed.eq_ignore_ascii_case("UNKNOWN") {
                    trimmed.to_owned()
                } else if is_primary {
                    "Built-in Display".to_owned()
                } else {
                    format!("Display {}", index + 1)
                };
                let mut display = Display::new(id, bounds, visible_bounds, is_primary);
                display.name = label;
                display.scale_factor = scale;
                display.refresh_rate = (info.refresh_rate > 0).then_some(info.refresh_rate as f32);
                display
            })
            .collect()
    }

    /// Resolves a `DisplayId` (hashed from `"display-<id>"`) back to its numeric HarmonyOS display ID.
    #[cfg(feature = "dev")]
    pub(crate) fn resolve_native_display_id(target: DisplayId) -> Option<u64> {
        let screens = enumerate_native_display_infos();
        resolve_display_numeric_id(&screens, target, |info| u64::from(info.id))
    }

    /// Returns `(connected_display_count, primary_display_id)` from OpenHarmony's display manager.
    #[cfg(feature = "dev")]
    pub(crate) fn native_display_topology() -> (usize, Option<u64>) {
        let screens = enumerate_native_display_infos();
        let screen_ids: Vec<u64> = screens.iter().map(|s| u64::from(s.id)).collect();
        let primary_id = primary_display().ok().map(|d| u64::from(d.id));
        let default_id = default_display_id().ok();
        let primary = select_primary_display_id(&screen_ids, primary_id, default_id);
        (screens.len(), primary)
    }

    /// RAII owner for native display hotplug/metrics listeners.
    pub(crate) struct DisplayWatcher {
        _listeners: Vec<DisplayListener>,
    }

    impl DisplayWatcher {
        pub(crate) fn start<F: Fn() + Send + Sync + 'static>(on_change: F) -> Self {
            let cb: Arc<dyn Fn() + Send + Sync> = Arc::new(on_change);
            let listeners = [
                {
                    let c = cb.clone();
                    on_display_change(move |_| c())
                },
                {
                    let c = cb.clone();
                    on_display_add(move |_| c())
                },
                {
                    let c = cb.clone();
                    on_display_remove(move |_| c())
                },
                on_available_area_change(move |_| cb()),
            ]
            .into_iter()
            .flatten()
            .collect();
            Self {
                _listeners: listeners,
            }
        }
    }

    /// Encodes a tray icon `ImageSource` into a wire payload for `NativeDesktop.ets`.
    /// SVGs are rasterized as 48×48 premultiplied RGBA white/black templates so the status bar
    /// icon stays crisp against both dark and light desktop wallpapers.
    pub(crate) fn build_tray_icon(
        source: Option<&nsh_core::ImageSource>,
        assets: &dyn nsh_engine::Assets,
    ) -> Option<WireTrayIcon> {
        use base64::Engine as _;
        const TRAY_SIDE: u32 = 48;
        const MAX_ENCODED_BYTES: usize = 2 << 20;

        let source = source?;
        let bytes: Vec<u8> = if let Some(data) = &source.data {
            data.as_ref().to_vec()
        } else if source.uri.starts_with("asset:/") {
            assets.read(&source.uri).ok()?
        } else if let Some(rest) = source.uri.strip_prefix("file://") {
            let decoded = percent_encoding::percent_decode_str(rest).decode_utf8_lossy();
            std::fs::read(decoded.as_ref()).ok()?
        } else if source.uri.starts_with('/') {
            std::fs::read(source.uri.as_ref()).ok()?
        } else {
            return None;
        };
        if bytes.is_empty() || bytes.len() > MAX_ENCODED_BYTES {
            return None;
        }

        if nsh_core::svg::sniff(&bytes) {
            let raster = nsh_core::svg::rasterize(&bytes, TRAY_SIDE).ok()?;
            let fitted = nsh_core::desktop::menu_icon::canvas(
                &raster.pixels,
                raster.width,
                raster.height,
                TRAY_SIDE,
            );
            let mut white = vec![0u8; fitted.len()];
            let mut black = vec![0u8; fitted.len()];
            for (idx, chunk) in fitted.as_chunks::<4>().0.iter().enumerate() {
                let a = chunk[3];
                let offset = idx * 4;
                white[offset..offset + 4].fill(a);
                black[offset + 3] = a;
            }
            return Some(WireTrayIcon {
                format: "rgba".into(),
                width: Some(TRAY_SIDE),
                height: Some(TRAY_SIDE),
                white_base64: Some(base64::engine::general_purpose::STANDARD.encode(white)),
                black_base64: Some(base64::engine::general_purpose::STANDARD.encode(black)),
                data_base64: None,
            });
        }

        Some(WireTrayIcon {
            format: "encoded".into(),
            width: None,
            height: None,
            white_base64: None,
            black_base64: None,
            data_base64: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
        })
    }

    pub(crate) struct DesktopState {
        pub(crate) labels: MenuLabels,
        pub(crate) menu_source: Option<std::sync::Arc<[MenuItem]>>,
        pub(crate) menu: Option<std::sync::Arc<[MenuItem]>>,
        pub(crate) menu_bar_mode: MenuBarMode,
        pub(crate) menu_bar_alt_shown: bool,
        pub(crate) menu_bar_inset: std::cell::Cell<f32>,
        pub(crate) menu_bar_host: Option<(
            crate::render::node::NativeNode,
            crate::interop::attachment::NativeAttachment,
        )>,
        pub(crate) quit_requests: super::core::QuitRequests,
        pub(crate) popup_generation: u32,
        pub(crate) popup_open: bool,
        pub(crate) system_popup_open: bool,
        #[cfg(feature = "dev")]
        pub(crate) popup_items: Vec<super::core::WireMenuItem>,
        #[cfg(feature = "dev")]
        pub(crate) popup_closing_until: std::cell::Cell<Option<std::time::Instant>>,
        pub(crate) close_on_press: bool,
        pub(crate) selection_menu_target: Option<nsh_core::NodeId>,
        pub(crate) edit_menu_target: Option<nsh_core::NodeId>,
        pub(crate) saved_key_focus: std::rc::Weak<crate::render::node::Node>,
        pub(crate) saved_input: Option<nsh_core::NodeId>,
        pub(crate) hosted_main_window: Option<nsh_core::NodeId>,
        pub(crate) pending_park_main: bool,
        pub(crate) main_window_parked: bool,
        pub(crate) main_window_launch_applied: bool,
        pub(crate) main_window_activated: std::cell::Cell<bool>,
        pub(crate) main_touchable_areas: Option<(bool, Vec<super::core::WireBounds>)>,
        pub(crate) sub_touchable_areas: FxHashMap<u32, (bool, Vec<super::core::WireBounds>)>,
        pub(crate) hotkeys: FxHashMap<u32, HotkeyMonitor>,
    }

    impl Default for DesktopState {
        fn default() -> Self {
            Self {
                labels: MenuLabels::default(),
                menu_source: None,
                menu: None,
                menu_bar_mode: MenuBarMode::Shown,
                menu_bar_alt_shown: false,
                menu_bar_inset: std::cell::Cell::new(0.0),
                menu_bar_host: None,
                quit_requests: super::core::QuitRequests::default(),
                popup_generation: 0,
                popup_open: false,
                system_popup_open: false,
                #[cfg(feature = "dev")]
                popup_items: Vec::new(),
                #[cfg(feature = "dev")]
                popup_closing_until: std::cell::Cell::new(None),
                close_on_press: true,
                selection_menu_target: None,
                edit_menu_target: None,
                saved_key_focus: std::rc::Weak::new(),
                saved_input: None,
                hosted_main_window: None,
                pending_park_main: false,
                main_window_parked: false,
                main_window_launch_applied: false,
                main_window_activated: std::cell::Cell::new(false),
                main_touchable_areas: None,
                sub_touchable_areas: FxHashMap::default(),
                hotkeys: FxHashMap::default(),
            }
        }
    }

    impl DesktopState {
        fn advance_popup_generation(&mut self) -> u32 {
            let mut next = self.popup_generation.wrapping_add(1);
            if next == 0 || next == TRAY_MENU_GENERATION {
                next = 1;
            }
            self.popup_generation = next;
            next
        }

        pub(crate) fn next_popup_generation(&mut self) -> u32 {
            let generation = self.advance_popup_generation();
            self.popup_open = true;
            self.system_popup_open = false;
            self.selection_menu_target = None;
            self.edit_menu_target = None;
            generation
        }

        pub(crate) fn next_system_popup_generation(&mut self) -> u32 {
            let generation = self.advance_popup_generation();
            self.popup_open = false;
            self.system_popup_open = true;
            generation
        }

        /// Registers a global hotkey natively via `ohos-multi-modal-input-binding`.
        pub(crate) fn register_global_shortcut(
            &mut self,
            id: u32,
            shortcut: Shortcut,
            route: Weak<Dispatcher>,
        ) -> bool {
            self.hotkeys.remove(&id);
            let Some((pre_keys, final_key)) = (id != 0).then(|| ohos_hotkey(shortcut)).flatten()
            else {
                return false;
            };
            let spec = HotkeySpec::new(pre_keys, final_key);
            match HotkeyMonitor::register(&spec, move |_| {
                if let Some(d) = route.upgrade().filter(|d| d.live.load(Ordering::Acquire)) {
                    d.send(Message::HostDesktop(DesktopEvent::GlobalShortcutTrigger {
                        id,
                    }));
                }
            }) {
                Ok(monitor) => {
                    self.hotkeys.insert(id, monitor);
                    true
                }
                Err(error) => {
                    log::warn!(
                        "OHOS native global shortcut registration failed (id={id}): {error}"
                    );
                    false
                }
            }
        }

        pub(crate) fn unregister_global_shortcut(&mut self, id: u32) {
            self.hotkeys.remove(&id);
        }

        pub(crate) fn clear_hotkeys(&mut self) {
            self.hotkeys.clear();
        }
    }
}

pub(crate) use ohos::{DesktopState, DisplayWatcher, build_tray_icon, read_native_displays};
#[cfg(feature = "dev")]
pub(crate) use ohos::{native_display_topology, resolve_native_display_id};
