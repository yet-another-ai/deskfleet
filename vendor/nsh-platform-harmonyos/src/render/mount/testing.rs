//! Native geometry and system-control bridges for the computer-side test agent.
//! Selectors come from the model; positions come from the views that have actually been mounted.

use super::Mounter;
use nsh_dev::protocol::{SceneQuery, TestStep};
use serde_json::{Value, json};

const MENU_PATH_SEP: char = '\u{1f}';
type WindowGeometry = ([f32; 4], [f32; 2]);

#[derive(serde::Serialize)]
struct WindowSnapshotWire {
    pixels: [f32; 4],
    logical: [f32; 2],
    display_id: Option<u64>,
    desktop: bool,
    display_count: usize,
    primary_display_id: Option<u64>,
}

impl Mounter {
    fn focused_input(&self) -> Option<(std::rc::Rc<crate::input::editor::Input>, u32)> {
        self.nodes.values().find_map(|node| {
            let input = node.input.borrow().as_ref()?.clone();
            input.is_focused().then_some((input, node.id))
        })
    }

    pub(crate) fn test_type(&self, text: &str) -> Result<(), String> {
        if let Some((input, _)) = self.focused_input() {
            input.test_type(text);
            self.flush_arkui().map_err(|e| e.to_string())?;
        } else if let Some(focused) = self.key_focus.borrow().upgrade()
            && focused.visible_in_tree()
            && !focused.accessibility_state.spec.borrow().state.disabled
            && focused
                .interaction
                .mask()
                .contains(nsh_core::EventKind::TextInput)
            && !text.is_empty()
        {
            self.control.dispatch_event(
                focused.id,
                nsh_core::EventKind::TextInput,
                nsh_core::EventPayload::Map(vec![(
                    "text",
                    nsh_core::PayloadValue::Str(text.to_owned()),
                )]),
            );
            self.flush_arkui().map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn test_compose(&self, text: &str) -> Result<(), String> {
        let Some((input, _)) = self.focused_input() else {
            return Err("no input has the focus".into());
        };
        input.test_compose(text);
        self.flush_arkui().map_err(|e| e.to_string())?;
        Ok(())
    }

    pub(crate) fn test_key(&self, kind: &str) -> Result<(), String> {
        if let Some(raw_codes) = kind.strip_prefix("codes:") {
            let codes: Vec<u32> = raw_codes
                .split(',')
                .filter_map(|part| part.trim().parse::<u32>().ok())
                .collect();
            if codes.is_empty() {
                return Err("empty hardware key sequence".into());
            }
            let ctrl = codes.contains(&2072);
            let shift = codes.contains(&2047);
            let alt = codes.contains(&2045);
            let cmd = codes.contains(&2076);
            let primary = codes
                .iter()
                .copied()
                .rfind(|c| !matches!(c, 2072 | 2047 | 2045 | 2076))
                .unwrap_or(codes[codes.len() - 1]);
            let focused_input = self.focused_input();
            if let Some((input, _)) = &focused_input
                && crate::input::editor_state::should_suppress_synthetic_return(
                    primary,
                    input.is_composing(),
                )
            {
                return Ok(());
            }
            let (surface, from_editor) = if let Some((_, input_id)) = &focused_input
                && let Ok(input_node) = self.node(*input_id)
            {
                (input_node.key_surface_root(), true)
            } else if let Some(sub_id) = self.focused_desktop_modal().and_then(|m| m.node_id())
                && let Ok(sub_node) = self.node(sub_id)
            {
                (sub_node.clone(), false)
            } else {
                (self.test_window_hit_root(nsh_core::ROOT_ID)?, false)
            };
            let (ctrl, alt, shift, cmd) =
                surface.host.effective_test_modifiers(ctrl, alt, shift, cmd);
            let consumed = if let Some(route) = self.dispatcher.upgrade() {
                surface.host.test_key_stroke(
                    primary as i32,
                    ctrl,
                    alt,
                    shift,
                    cmd,
                    from_editor,
                    &route,
                    &surface,
                )
            } else {
                false
            };
            if !consumed
                && from_editor
                && let Some((input, _input_id)) = focused_input
            {
                if ctrl && !alt && !shift && !cmd && primary == 2038 {
                    input
                        .paste_from_clipboard_for_test()
                        .map_err(|e| e.to_string())?;
                } else {
                    input.test_key_unconsumed(primary, ctrl, alt, shift, cmd);
                }
            }
            self.flush_arkui().map_err(|e| e.to_string())?;
            return Ok(());
        }
        if let Some((input, _)) = self.focused_input() {
            if kind == "return" && input.is_composing() {
                return Ok(());
            }
            input.test_key(kind);
            self.flush_arkui().map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn test_paste(&self, content: nsh_core::PasteEvent) -> Result<(), String> {
        if let Some((input, _)) = self.focused_input() {
            input.test_paste(content).map_err(|e| e.to_string())?;
            self.flush_arkui().map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(crate) fn test_step(&mut self, step: TestStep) -> Result<Value, String> {
        match step {
            TestStep::Menu => Ok(json!(self.test_mobile_menu_open())),
            TestStep::ChooseMenuItem { label } => {
                let path: Vec<String> = if label.contains(MENU_PATH_SEP) {
                    label.split(MENU_PATH_SEP).map(str::to_owned).collect()
                } else if label.contains(" > ") {
                    label.split(" > ").map(str::to_owned).collect()
                } else {
                    vec![label]
                };
                self.test_choose_menu_item(&path)?;
                Ok(Value::Null)
            }
            TestStep::CloseMenu => {
                self.test_close_menu()?;
                Ok(Value::Null)
            }
            TestStep::WindowState { id } => {
                let window_id: u32 = if id == "main" {
                    nsh_core::ROOT_ID
                } else {
                    id.parse()
                        .map_err(|_| format!("invalid window id {id:?}"))?
                };
                let state = self.test_window_state(window_id)?;
                Ok(encode_window_state_json(state.as_ref()))
            }
            TestStep::PressWindowClose { id } => {
                let window_id: u32 = if id == "main" {
                    nsh_core::ROOT_ID
                } else {
                    id.parse()
                        .map_err(|_| format!("invalid window id {id:?}"))?
                };
                self.test_press_window_close(window_id)?;
                Ok(Value::Null)
            }
            TestStep::Hover { selector } => {
                let coords: Vec<f32> = selector
                    .split(',')
                    .filter_map(|p| p.trim().parse::<f32>().ok())
                    .collect();
                let [window_raw, x, y] = coords.as_slice() else {
                    return Err("invalid hover coordinates".into());
                };
                self.test_hover_at(*window_raw as u32, *x, *y)?;
                Ok(Value::Null)
            }
            TestStep::RightClick { selector } => {
                let coords: Vec<f32> = selector
                    .split(',')
                    .filter_map(|p| p.trim().parse::<f32>().ok())
                    .collect();
                let [window_raw, x, y] = coords.as_slice() else {
                    return Err("invalid right-click coordinates".into());
                };
                self.test_right_click_at(*window_raw as u32, *x, *y)?;
                Ok(Value::Null)
            }
            TestStep::HoldKeys { keys, down } => {
                let mods = crate::services::desktop::parse_hold_modifiers(&keys)?;
                self.host.test_hold_modifiers(mods, down);
                Ok(Value::Null)
            }
            TestStep::SetViewport { width, height } => {
                if !self.platform.get().os.is_desktop() {
                    return Err(
                        "ERR_NSH_TEST_UNSUPPORTED: a HarmonyOS test fills the device screen".into(),
                    );
                }
                if !(width.is_finite() && height.is_finite() && width > 0.0 && height > 0.0) {
                    return Err(format!("invalid viewport size: {width}x{height}"));
                }
                let req = crate::services::desktop::wire_request(
                    &nsh_core::desktop::WindowRequest::SetContentSize {
                        width: Some(nsh_core::Points(width)),
                        height: Some(nsh_core::Points(height)),
                    },
                );
                self.host.desktop_command(&req).map_err(|e| e.to_string())?;
                Ok(Value::Null)
            }
            TestStep::DropFiles { selector, uris } => {
                let coords: Vec<f32> = selector
                    .split(',')
                    .filter_map(|p| p.trim().parse::<f32>().ok())
                    .collect();
                let [window_raw, x, y] = coords.as_slice() else {
                    return Err("invalid drop coordinates".into());
                };
                self.test_drop_files(*window_raw as u32, *x, *y, uris)?;
                Ok(Value::Null)
            }
            TestStep::Press { selector } if selector.starts_with("__nsh_test__:") => {
                self.test_extension_query(&selector["__nsh_test__:".len()..])
            }
            _ => Err("this surface answers scene queries; test input is injected by hdc".into()),
        }
    }

    fn test_extension_query(&self, spec: &str) -> Result<Value, String> {
        if spec == "is_desktop" {
            return Ok(json!(self.platform.get().os.is_desktop()));
        }
        if spec == "opening" {
            return Ok(json!(self.test_opening()));
        }
        if spec == "changing" {
            return Ok(json!([self.test_animating(), self.test_opening()]));
        }
        if let Some(rest) = spec.strip_prefix("did_settle:") {
            let ms: f64 = rest
                .parse()
                .map_err(|_| format!("invalid settle duration {rest:?}"))?;
            self.touches.borrow_mut().test_adjust_click_time(ms);
            return Ok(Value::Null);
        }
        if let Some(rest) = spec.strip_prefix("press_bezel:") {
            let coords: Vec<f32> = rest
                .split(',')
                .filter_map(|p| p.trim().parse::<f32>().ok())
                .collect();
            let [window_raw, x, y] = coords.as_slice() else {
                return Err("invalid bezel press coordinates".into());
            };
            self.test_press_at(*window_raw as u32, *x, *y)?;
            return Ok(Value::Null);
        }
        if let Some(rest) = spec.strip_prefix("window_snapshot:") {
            let window: u32 = rest
                .parse()
                .map_err(|_| format!("invalid window id {rest:?}"))?;
            return Ok(json!(self.test_window_snapshot(window)?));
        }
        if let Some(rest) = spec.strip_prefix("window_geom:") {
            let window: u32 = rest
                .parse()
                .map_err(|_| format!("invalid window id {rest:?}"))?;
            return Ok(json!(self.test_window_geometry(window)?));
        }
        if let Some(rest) = spec.strip_prefix("window_display:") {
            let window: u32 = rest
                .parse()
                .map_err(|_| format!("invalid window id {rest:?}"))?;
            return Ok(json!(self.test_window_display_id(window)));
        }
        if let Some(rest) = spec.strip_prefix("bounds_in:") {
            let mut parts = rest.splitn(2, ':');
            let window: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid window id")?;
            let id: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid node id")?;
            return Ok(json!(self.test_bounds_in_window(window, id)));
        }
        if let Some(rest) = spec.strip_prefix("text_bounds_in:") {
            let mut parts = rest.splitn(4, ':');
            let window: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid window id")?;
            let id: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid node id")?;
            let start: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid start offset")?;
            let end: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid end offset")?;
            return Ok(json!(
                self.test_text_bounds_in_window(window, id, start, end)
            ));
        }
        if let Some(rest) = spec.strip_prefix("scroll_room:") {
            let mut parts = rest.splitn(2, ':');
            let id: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid scroll id")?;
            let horizontal = parts.next() == Some("1");
            let room = self
                .node(id)
                .ok()
                .and_then(|n| n.scroll.borrow().as_ref()?.test_scroll_room(horizontal));
            return Ok(json!(room));
        }
        if let Some(rest) = spec.strip_prefix("scroll_insets:") {
            let mut parts = rest.splitn(2, ':');
            let id: u32 = parts
                .next()
                .and_then(|s| s.parse().ok())
                .ok_or("invalid scroll id")?;
            let horizontal = parts.next() == Some("1");
            return Ok(json!(self.test_scroll_insets(id, horizontal)));
        }
        if let Some(rest) = spec.strip_prefix("sys_ctrl:id:") {
            return Ok(json!(self.test_system_control(Some(rest), None)));
        }
        if let Some(rest) = spec.strip_prefix("sys_ctrl:label:") {
            return Ok(json!(self.test_system_control(None, Some(rest))));
        }
        Err(format!("unknown test extension query: {spec}"))
    }

    fn test_mobile_menu_open(&self) -> bool {
        self.desktop.system_popup_open
            || self.nodes.values().any(|node| {
                node.component
                    .borrow()
                    .as_ref()
                    .is_some_and(|comp| comp.test_menu_open())
            })
    }

    fn test_choose_menu_item(&mut self, path: &[String]) -> Result<(), String> {
        for node in self.nodes.values() {
            let outcome = node
                .component
                .borrow()
                .as_ref()
                .and_then(|comp| comp.test_choose_menu_item(path));
            if let Some(result) = outcome {
                return result;
            }
        }
        if self.desktop.popup_open || self.desktop.system_popup_open {
            let (id, role) = crate::services::desktop::find_wire_menu_item_by_path(
                &self.desktop.popup_items,
                path,
            )?;
            self.desktop.popup_open = false;
            self.desktop.system_popup_open = false;
            self.desktop.popup_items.clear();
            self.desktop.popup_closing_until.set(Some(
                std::time::Instant::now() + std::time::Duration::from_millis(240),
            ));
            let _ = self
                .host
                .desktop_command(&crate::services::desktop::WireCommand::ClosePopupMenu);
            self.desktop_menu_action(id, role)
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        Err("no context menu is open".into())
    }

    fn test_close_menu(&mut self) -> Result<(), String> {
        for node in self.nodes.values() {
            let closed = node
                .component
                .borrow()
                .as_ref()
                .is_some_and(|comp| comp.test_close_menu());
            if closed {
                return Ok(());
            }
        }
        if self.desktop.popup_open || self.desktop.system_popup_open {
            let was_app_popup = self.desktop.popup_open;
            self.desktop.popup_open = false;
            self.desktop.system_popup_open = false;
            self.desktop.selection_menu_target = None;
            self.desktop.edit_menu_target = None;
            self.desktop.popup_items.clear();
            self.desktop.popup_closing_until.set(Some(
                std::time::Instant::now() + std::time::Duration::from_millis(240),
            ));
            let _ = self
                .host
                .desktop_command(&crate::services::desktop::WireCommand::ClosePopupMenu);
            if was_app_popup {
                let (kind, payload) = crate::services::desktop::menu_closed_payload();
                self.control
                    .dispatch_event(nsh_core::ROOT_ID, kind, payload);
            }
            return Ok(());
        }
        Err("no context menu is open".into())
    }

    fn test_system_control(&self, test_id: Option<&str>, label: Option<&str>) -> Option<[f32; 4]> {
        for node in self.nodes.values() {
            if node.pending_delete.get() || !node.visible_in_tree() {
                continue;
            }
            let matches = {
                let comp_ref = node.component.borrow();
                let Some(comp) = comp_ref.as_ref() else {
                    continue;
                };
                if comp.component_name() != nsh_core::platform::MENU_BUTTON_COMPONENT
                    || comp.is_disabled()
                {
                    continue;
                }
                if let Some(expected_label) = label {
                    comp.accessibility_label().as_deref() == Some(expected_label)
                } else if let Some(expected_id) = test_id {
                    let mut found = node.interaction.test_id().as_deref() == Some(expected_id);
                    let mut parent = node.parent_node.borrow().upgrade();
                    while !found && let Some(anc) = parent {
                        if anc.interaction.test_id().as_deref() == Some(expected_id) {
                            found = true;
                            break;
                        }
                        parent = anc.parent_node.borrow().upgrade();
                    }
                    found
                } else {
                    false
                }
            };
            if matches && let Some(bounds) = self.test_bounds(node.id) {
                return Some(bounds);
            }
        }
        None
    }

    fn test_scroll_insets(&self, id: u32, horizontal: bool) -> [f32; 2] {
        let Ok(node) = self.node(id) else {
            return [0.0, 0.0];
        };
        let Some(scroll) = node.scroll.borrow().as_ref().cloned() else {
            return [0.0, 0.0];
        };
        let [mut start, end] = scroll.test_scroll_insets(horizontal);
        if !horizontal && !self.platform.get().os.is_desktop() {
            let mut parent = node.parent_node.borrow().upgrade();
            while let Some(anc) = parent {
                if let Some(screen) = anc.screen.borrow().as_ref() {
                    let cfg = screen.config.borrow();
                    if cfg.header_visible && cfg.header_transparent {
                        let header_h = 52.0 + anc.safe_area_overlap().top.0;
                        start = start.max(header_h);
                    }
                    break;
                }
                parent = anc.parent_node.borrow().upgrade();
            }
        }
        [start, end]
    }

    fn test_animating(&self) -> bool {
        self.animator.test_animating()
            || self.keyboard_pan_animating()
            || self.dialogs.animating()
            || self.shaders.animating()
            || self.leaving_nodes.get() > 0
            || self
                .desktop
                .popup_closing_until
                .get()
                .is_some_and(|until| std::time::Instant::now() < until)
            || self.nodes.values().any(|node| {
                node.scroll
                    .borrow()
                    .as_ref()
                    .is_some_and(|scroll| scroll.test_animating())
                    || node
                        .screen
                        .borrow()
                        .as_ref()
                        .is_some_and(|screen| screen.test_animating())
                    || node
                        .modal
                        .borrow()
                        .as_ref()
                        .is_some_and(|modal| modal.test_animating())
                    || node
                        .component
                        .borrow()
                        .as_ref()
                        .is_some_and(|comp| comp.test_menu_animating())
            })
    }

    fn test_opening(&self) -> bool {
        self.nodes.values().any(|node| {
            node.modal
                .borrow()
                .as_ref()
                .is_some_and(|m| m.test_desktop_opening())
        })
    }

    fn test_window_state(
        &self,
        window: u32,
    ) -> Result<Option<nsh_core::desktop::WindowState>, String> {
        if !self.platform.get().os.is_desktop() {
            return Err("this platform runs in mobile mode without desktop window state".into());
        }
        if window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window) {
            if self.desktop.main_window_parked {
                return Ok(None);
            }
            return Ok(self.platform.get().window_state);
        }
        let Ok(node) = self.node(window) else {
            return Ok(None);
        };
        let modal = node.modal.borrow();
        Ok(modal.as_ref().and_then(|m| m.test_desktop_window_state()))
    }

    fn test_press_window_close(&mut self, window: u32) -> Result<(), String> {
        if !self.platform.get().os.is_desktop() {
            return Err("this platform runs in mobile mode without window close buttons".into());
        }
        if window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window) {
            return self
                .desktop_event(crate::services::desktop::DesktopEvent::ClosePress(
                    nsh_core::desktop::CloseReason::CloseButton,
                ))
                .map_err(|e| e.to_string());
        }
        let node = self
            .node(window)
            .map_err(|_| "window is not open".to_owned())?;
        let modal = node
            .modal
            .borrow()
            .as_ref()
            .cloned()
            .ok_or_else(|| "window is not open".to_owned())?;
        modal.test_press_desktop_close()
    }

    fn test_window_geometry(&self, window: u32) -> Result<Option<WindowGeometry>, String> {
        if window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window) {
            let pixels = self.main_surface_pixel_bounds();
            let logical = self.node(nsh_core::ROOT_ID).ok().and_then(|root| {
                let frame = root.frame.get();
                (frame.width > 0.0 && frame.height > 0.0).then_some([frame.width, frame.height])
            });
            return Ok(pixels.zip(logical));
        }
        if !self.platform.get().os.is_desktop() {
            return Err(
                "this platform's test agent acts in the main window only: views in windows of the app's own cannot be reached yet"
                    .into(),
            );
        }
        let Ok(node) = self.node(window) else {
            return Err("target window is not open".into());
        };
        let modal = node
            .modal
            .borrow()
            .as_ref()
            .cloned()
            .ok_or_else(|| "target window is not open".to_owned())?;
        if !modal.is_desktop_window() {
            return Err("target node is not a window".into());
        }
        Ok(modal.test_sub_window_screen_geometry())
    }

    fn test_window_snapshot(&self, window: u32) -> Result<Option<WindowSnapshotWire>, String> {
        let Some((pixels, logical)) = self.test_window_geometry(window)? else {
            return Ok(None);
        };
        let desktop = self.platform.get().os.is_desktop();
        let (display_count, primary_display_id) =
            crate::services::desktop::native_display_topology();
        let require_display_id = desktop && display_count != 1;
        let display_id = self.test_window_display_id_checked(window, require_display_id)?;
        Ok(Some(WindowSnapshotWire {
            pixels,
            logical,
            display_id,
            desktop,
            display_count,
            primary_display_id,
        }))
    }

    fn test_window_display_id_checked(
        &self,
        window: u32,
        is_desktop: bool,
    ) -> Result<Option<u64>, String> {
        let is_main =
            window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window);
        let (live_query, state_display) = if is_main {
            (
                self.host.query_live_window_display_id(&self.env, 0),
                self.platform.get().window_state.and_then(|s| s.display),
            )
        } else {
            let Ok(node) = self.node(window) else {
                return crate::services::desktop::resolve_test_window_display_id(
                    is_desktop,
                    Some(None),
                    None,
                    crate::services::desktop::resolve_native_display_id,
                );
            };
            let modal = node.modal.borrow();
            let Some(modal) = modal.as_ref() else {
                return crate::services::desktop::resolve_test_window_display_id(
                    is_desktop,
                    Some(None),
                    None,
                    crate::services::desktop::resolve_native_display_id,
                );
            };
            let live = match modal.platform_window_id() {
                Some(pid) => self.host.query_live_window_display_id(&self.env, pid),
                None => self.host.has_live_window_display_query().then_some(None),
            };
            (
                live,
                modal.test_desktop_window_state().and_then(|s| s.display),
            )
        };
        crate::services::desktop::resolve_test_window_display_id(
            is_desktop,
            live_query,
            state_display,
            crate::services::desktop::resolve_native_display_id,
        )
    }

    fn test_window_display_id(&self, window: u32) -> Option<u64> {
        self.test_window_display_id_checked(window, false)
            .ok()
            .flatten()
    }

    fn test_window_hit_root(
        &self,
        window: u32,
    ) -> Result<std::rc::Rc<crate::render::node::Node>, String> {
        if window != nsh_core::ROOT_ID && self.desktop.hosted_main_window != Some(window) {
            return self.node(window).cloned().map_err(|e| e.to_string());
        }
        if let Some(hosted_id) = self.desktop.hosted_main_window
            && let Ok(hosted) = self.node(hosted_id)
            && !hosted.children.borrow().is_empty()
        {
            return Ok(hosted.clone());
        }
        self.node(nsh_core::ROOT_ID)
            .cloned()
            .map_err(|e| e.to_string())
    }

    fn test_deepest_node_at(
        &self,
        window: u32,
        x: f32,
        y: f32,
        predicate: impl Fn(&crate::render::node::Node) -> bool,
    ) -> Option<(std::rc::Rc<crate::render::node::Node>, [f32; 4])> {
        let target_key_win = if self.desktop.hosted_main_window == Some(window) {
            nsh_core::ROOT_ID
        } else {
            window
        };
        let mut best: Option<(usize, std::rc::Rc<crate::render::node::Node>, [f32; 4])> = None;
        for node in self.nodes.values() {
            if node.pending_delete.get()
                || node.id == nsh_core::ROOT_ID
                || node.kind == nsh_core::ViewKind::Modal
                || !node.visible_in_tree()
                || node.key_window_id() != target_key_win
                || !predicate(node)
            {
                continue;
            }
            let Some(bounds @ [bx, by, bw, bh]) = self.test_bounds_in_window(window, node.id)
            else {
                continue;
            };
            if x >= bx - 0.5 && x <= bx + bw + 0.5 && y >= by - 0.5 && y <= by + bh + 0.5 {
                let mut depth = 0usize;
                let mut cur = node.parent_node.borrow().upgrade();
                while let Some(p) = cur {
                    depth += 1;
                    cur = p.parent_node.borrow().upgrade();
                }
                if best.as_ref().is_none_or(|(d, _, _)| depth >= *d) {
                    best = Some((depth, node.clone(), bounds));
                }
            }
        }
        best.map(|(_, node, bounds)| (node, bounds))
    }

    fn test_hover_at(&self, window: u32, x: f32, y: f32) -> Result<(), String> {
        let root = self.test_window_hit_root(window)?;
        let desktop = self.platform.get().os.is_desktop();
        let is_main =
            window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window);
        let wy = if is_main {
            y + self.desktop.menu_bar_inset.get()
        } else {
            y
        };
        let fallback = self
            .test_deepest_node_at(window, x, y, |_| true)
            .map(|(n, [bx, by, ..])| (n, x - bx, y - by));
        let all_nodes: Vec<_> = self.nodes.values().cloned().collect();
        crate::input::events::test_hover(
            &root,
            fallback,
            all_nodes.into_iter(),
            (x, y),
            (x, wy),
            desktop,
        )
        .map_err(|e| e.to_string())
    }

    fn test_press_at(&self, window: u32, x: f32, y: f32) -> Result<(), String> {
        let root = self.test_window_hit_root(window)?;
        root.control
            .set_input_modality(nsh_core::platform::InputModality::Pointer);
        let is_main =
            window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window);
        let wy = if is_main {
            y + self.desktop.menu_bar_inset.get()
        } else {
            y
        };
        let now_ns = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos().min(i64::MAX as u128) as i64);
        {
            let mut touches = self.touches.borrow_mut();
            touches.record_pointer_for(root.key_window_id(), (x, wy));
            let _ = touches.record_mouse_press(now_ns, (x, wy));
        }
        if let Some((node, [bx, by, ..])) = self.test_deepest_node_at(window, x, y, |node| {
            node.interaction.mask().contains(nsh_core::EventKind::Press)
                || node
                    .interaction
                    .mask()
                    .contains(nsh_core::EventKind::PressDown)
                || node.text_listens(nsh_core::EventKind::Press)
                || node.input.borrow().is_some()
        }) {
            let lx = x - bx;
            let ly = y - by;
            if let Some(input) = node.input.borrow().as_ref() {
                let _ = input.focus(true);
            }
            if node
                .interaction
                .mask()
                .contains(nsh_core::EventKind::PressDown)
            {
                node.press(nsh_core::EventKind::PressDown, lx, ly);
            }
            if node.interaction.mask().contains(nsh_core::EventKind::Press)
                || node.text_listens(nsh_core::EventKind::Press)
            {
                node.press(nsh_core::EventKind::Press, lx, ly);
            }
        }
        self.flush_arkui().map_err(|e| e.to_string())
    }

    fn test_right_click_at(&self, window: u32, x: f32, y: f32) -> Result<(), String> {
        let root = self.test_window_hit_root(window)?;
        let desktop = self.platform.get().os.is_desktop();
        let is_main =
            window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window);
        let wy = if is_main {
            y + self.desktop.menu_bar_inset.get()
        } else {
            y
        };
        let fallback = self
            .test_deepest_node_at(window, x, y, |_| true)
            .map(|(n, [bx, by, ..])| (n, x - bx, y - by));
        crate::input::events::test_right_click(&root, fallback, x, y, x, wy, desktop)
            .map_err(|e| e.to_string())
    }

    fn test_drop_files(
        &self,
        window: u32,
        x: f32,
        y: f32,
        uris: Vec<String>,
    ) -> Result<(), String> {
        let root = self.test_window_hit_root(window)?;
        let target = find_file_drop_target(&root, &root, x, y).or_else(|| {
            self.test_deepest_node_at(window, x, y, |node| {
                node.interaction
                    .mask()
                    .contains(nsh_core::EventKind::FileDrop)
            })
            .map(|(n, _)| n)
        });
        let Some(target) = target else {
            return Err("no view there listens to `onFileDrop`".into());
        };
        let (file_uris, links) = nsh_core::platform::split_dropped_urls(uris)?;
        let page_position = nsh_core::Point::new(nsh_core::Points(x), nsh_core::Points(y));
        let payload = if links.is_empty() {
            nsh_core::EventPayload::FileDropAt {
                uris: file_uris,
                page_position,
                modifiers: nsh_core::keymap::Modifiers::default(),
            }
        } else {
            nsh_core::EventPayload::FileContents(Box::new(
                nsh_core::FileContents::new(Vec::new(), Vec::new(), Some(page_position))
                    .with_uris(file_uris)
                    .with_links(links),
            ))
        };
        target.emit(nsh_core::EventKind::FileDrop, payload);
        Ok(())
    }

    fn main_surface_pixel_bounds(&self) -> Option<[f32; 4]> {
        let root = self.node(nsh_core::ROOT_ID).ok()?;
        let frame = root.frame.get();
        if frame.width <= 0.0 || frame.height <= 0.0 {
            return None;
        }
        let env = self.platform.get();
        if !crate::input::intercept::desktop_surface_ready_for_input(
            env.os.is_desktop(),
            env.window_state,
            self.desktop.main_window_activated.get(),
        ) {
            return None;
        }
        if env
            .window_state
            .is_some_and(|state| state.visible && state.focused)
        {
            self.desktop.main_window_activated.set(true);
        }
        let scale = self.scale.get();
        if let Ok(root_origin) = root.mounted().borrow().layout_position_in_screen() {
            return Some([
                root_origin.x as f32,
                root_origin.y as f32,
                frame.width * scale,
                frame.height * scale,
            ]);
        }
        let origin = self
            .mount
            .parent
            .upgrade()
            .and_then(|parent| parent.borrow().layout_position_in_screen().ok())?;
        let inset = self.desktop.menu_bar_inset.get();
        Some([
            origin.x as f32,
            origin.y as f32 + inset * scale,
            frame.width * scale,
            frame.height * scale,
        ])
    }

    pub(crate) fn test_query(&self, query: SceneQuery) -> Result<Value, String> {
        match query {
            SceneQuery::Viewport => {
                let size = self.node(nsh_core::ROOT_ID).ok().and_then(|root| {
                    let frame = root.frame.get();
                    (frame.width > 0.0 && frame.height > 0.0).then_some([frame.width, frame.height])
                });
                Ok(json!(size))
            }
            SceneQuery::Bounds { id: u32::MAX } => Ok(json!(self.main_surface_pixel_bounds())),
            SceneQuery::Bounds { id } => Ok(json!(self.test_bounds(id))),
            SceneQuery::TextBounds { id, start, end } => Ok(json!(
                self.test_text_bounds_in_window(nsh_core::ROOT_ID, id, start, end)
            )),
            SceneQuery::InputText { id: u32::MAX } => {
                Ok(json!(self.focused_input().map(|(_, id)| id.to_string())))
            }
            SceneQuery::InputText { id } => {
                Ok(json!(self.node(id).ok().and_then(|node| {
                    node.input.borrow().as_ref().map(|input| input.test_text())
                })))
            }
            SceneQuery::Animating => Ok(json!(self.test_animating())),
            SceneQuery::DialogPoint { button } => {
                Ok(json!(self.dialogs.test_point(button.as_deref())?))
            }
            _ => Err("this query belongs to the test model".into()),
        }
    }

    fn test_text_bounds_in_window(
        &self,
        window: u32,
        id: u32,
        start: u32,
        end: u32,
    ) -> Option<[f32; 4]> {
        let node = self.node(id).ok()?;
        let layout = node.raster.borrow();
        let text = layout
            .as_ref()?
            .0
            .downcast_ref::<crate::text::typography::NativeText>()?;
        let region = text
            .selection_layout(&self.context.fonts)
            .and_then(|selection| {
                selection
                    .rectangles(selection.clusters(start..end))
                    .next()
                    .map(|r| r.bounds)
            })
            .or_else(|| {
                text.links
                    .iter()
                    .find(|(link, _)| link.start <= start && link.end >= end)
                    .and_then(|(_, boxes)| boxes.first().copied())
            })?;
        self.test_rect_in_window(window, id, region)
    }

    fn test_bounds(&self, id: u32) -> Option<[f32; 4]> {
        self.test_bounds_in_window(nsh_core::ROOT_ID, id)
    }

    fn test_bounds_in_window(&self, window: u32, id: u32) -> Option<[f32; 4]> {
        let node = self.node(id).ok()?;
        if node.pending_delete.get() || node.desired_visibility() != 0 {
            return None;
        }
        let frame = node.frame.get();
        self.test_rect_in_window(window, id, [0.0, 0.0, frame.width, frame.height])
    }

    fn test_rect_in_window(&self, window: u32, id: u32, rect: [f32; 4]) -> Option<[f32; 4]> {
        let node = self.node(id).ok()?;
        let target_root =
            if window == nsh_core::ROOT_ID || self.desktop.hosted_main_window == Some(window) {
                self.node(nsh_core::ROOT_ID).ok()?
            } else {
                self.node(window).ok()?
            };
        let mut plane = node.clone();
        while plane.id != target_root.id
            && plane.id != nsh_core::ROOT_ID
            && plane.kind != nsh_core::ViewKind::Modal
        {
            let parent = plane.parent_node.borrow().upgrade()?;
            plane = parent;
        }
        let mut matrix = node.input_in_root(&plane).ok()??;
        let plane_transform = plane.input_transform.get();
        if plane_transform != nsh_core::Matrix::IDENTITY {
            matrix = matrix.mul(&plane_transform);
        }
        if plane.id != target_root.id && plane.kind == nsh_core::ViewKind::Modal {
            if plane
                .modal
                .borrow()
                .as_ref()
                .is_some_and(|m| m.is_desktop_window())
            {
                return None;
            }
            let position = plane.mounted().borrow().layout_position_in_screen().ok()?;
            let origin = target_root
                .mounted()
                .borrow()
                .layout_position_in_screen()
                .ok()?;
            let scale = node.effective_scale();
            use nsh_core::{Matrix, TransformKind};
            matrix = matrix
                .mul(&Matrix::of(
                    TransformKind::TranslateX,
                    (position.x - origin.x) as f64 / scale as f64,
                ))
                .mul(&Matrix::of(
                    TransformKind::TranslateY,
                    (position.y - origin.y) as f64 / scale as f64,
                ));
        }
        let [x, y, right, bottom] = crate::render::composition::geometry::Bounds(rect)
            .transformed(matrix)?
            .0;
        Some([x, y, right - x, bottom - y])
    }
}

fn find_file_drop_target(
    node: &std::rc::Rc<crate::render::node::Node>,
    plane: &std::rc::Rc<crate::render::node::Node>,
    x: f32,
    y: f32,
) -> Option<std::rc::Rc<crate::render::node::Node>> {
    if node.pending_delete.get() || !node.visible_in_tree() {
        return None;
    }
    let children: Vec<_> = node
        .children
        .borrow()
        .iter()
        .filter_map(std::rc::Weak::upgrade)
        .collect();
    for child in children.into_iter().rev() {
        if child.kind == nsh_core::ViewKind::Modal
            && !child
                .modal
                .borrow()
                .as_ref()
                .is_some_and(|m| m.is_main_window_host())
        {
            continue;
        }
        if let Some(found) = find_file_drop_target(&child, plane, x, y) {
            return Some(found);
        }
    }
    if !node
        .interaction
        .mask()
        .contains(nsh_core::EventKind::FileDrop)
    {
        return None;
    }
    let matrix = node.input_in_root(plane).ok()??;
    let frame = node.frame.get();
    let [left, top, right, bottom] =
        crate::render::composition::geometry::Bounds([0.0, 0.0, frame.width, frame.height])
            .transformed(matrix)?
            .0;
    (x >= left && x <= right && y >= top && y <= bottom).then(|| node.clone())
}

fn encode_window_state_json(state: Option<&nsh_core::desktop::WindowState>) -> Value {
    let Some(s) = state else {
        return Value::Null;
    };
    let mode = match s.mode {
        nsh_core::desktop::WindowMode::Maximized => "maximized",
        nsh_core::desktop::WindowMode::FullScreen => "fullscreen",
        _ => "normal",
    };
    let rect = |b: nsh_core::Bounds<nsh_core::Points>| {
        json!({
            "x": b.origin.x.0,
            "y": b.origin.y.0,
            "width": b.size.width.0,
            "height": b.size.height.0,
        })
    };
    json!({
        "mode": mode,
        "minimized": s.minimized,
        "visible": s.visible,
        "focused": s.focused,
        "bounds": rect(s.bounds),
        "contentBounds": rect(s.content_bounds),
        "normalBounds": rect(s.placement.bounds),
        "display": s.display.map(|d| format!("{:016x}", d.0)),
        "scaleFactor": s.scale_factor,
    })
}
