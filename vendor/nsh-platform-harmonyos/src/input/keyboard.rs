//! Focus-scoped ArkUI key events; mounted bindings decide consumption before JS runs.
use std::sync::{Arc, Mutex};

use nsh_core::{
    NodeId,
    keymap::{Key, Keymap, Keystroke, Modifiers},
};
use ohos_arkui_binding::{
    component::attribute::{ArkUICommonAttribute, ArkUIEvent},
    event::{KeyCode as N, KeyEvent, KeyEventType},
};

const KEY_SCROLL_LINE_STEP_VP: f32 = 40.0;

impl crate::render::node::Node {
    pub(crate) fn dismiss_keyboard(&self) -> crate::render::node::Result<()> {
        let mut root_rc = self.parent_node.borrow().upgrade();
        while let Some(parent) = root_rc
            .as_ref()
            .and_then(|node| node.parent_node.borrow().upgrade())
        {
            root_rc = Some(parent);
        }
        let root = root_rc.as_deref().unwrap_or(self);
        let Some(route) = root.dispatcher.upgrade() else {
            return Ok(());
        };
        let Some(id) = route.keyboard.lock().unwrap().input else {
            if let Some(focused) = root.key_focus.borrow().upgrade()
                && is_custom_text_input_target(root, &route, &focused)
            {
                let surface_id = crate::app::session::dispatcher_surface_id(&route);
                end_custom_ime_composition(root, &route, None);
                route.keyboard.lock().unwrap().custom_ime_dismissed = Some(focused.id);
                root.host.sync_custom_ime_detach(surface_id, false);
            }
            return Ok(());
        };
        let input = root.find_input(id);
        if let Some(input) = input {
            input.focus(false)?;
        }
        Ok(())
    }
    pub(crate) fn effective_scale(&self) -> f32 {
        if let Some(modal) = self.modal.borrow().as_ref() {
            if let Some(scale) = modal.desktop_scale_factor() {
                return scale;
            }
            if let Some(scale) = modal.host_sub_window_scale_factor() {
                return scale;
            }
        }
        let mut parent = self.parent_node.borrow().upgrade();
        while let Some(node) = parent {
            if let Some(modal) = node.modal.borrow().as_ref() {
                if let Some(scale) = modal.desktop_scale_factor() {
                    return scale;
                }
                if let Some(scale) = modal.host_sub_window_scale_factor() {
                    return scale;
                }
            }
            parent = node.parent_node.borrow().upgrade();
        }
        self.scale.get().max(1.0)
    }
    pub(crate) fn key_window_id(&self) -> NodeId {
        if let Some(modal) = self.modal.borrow().as_ref() {
            if modal.is_desktop_window() {
                return self.id;
            }
            if let Some(host_id) = modal.host_sub_window_id() {
                return host_id;
            }
        }
        let mut parent = self.parent_node.borrow().upgrade();
        while let Some(node) = parent {
            if let Some(modal) = node.modal.borrow().as_ref() {
                if modal.is_desktop_window() {
                    return node.id;
                }
                if let Some(host_id) = modal.host_sub_window_id() {
                    return host_id;
                }
            }
            parent = node.parent_node.borrow().upgrade();
        }
        nsh_core::ROOT_ID
    }
    pub(crate) fn key_surface_root(self: &std::rc::Rc<Self>) -> std::rc::Rc<Self> {
        let mut node = self.clone();
        loop {
            if node.id == nsh_core::ROOT_ID || node.kind == nsh_core::ViewKind::Modal {
                return node;
            }
            let Some(parent) = node.parent_node.borrow().upgrade() else {
                return node;
            };
            node = parent;
        }
    }
    fn find_input(&self, id: NodeId) -> Option<std::rc::Rc<crate::input::editor::Input>> {
        if self.id == id {
            return self.input.borrow().clone();
        }
        self.children
            .borrow()
            .iter()
            .filter_map(std::rc::Weak::upgrade)
            .find_map(|node| node.find_input(id))
    }
}
pub(crate) struct Snapshot {
    pub(crate) map: Arc<Keymap>,
    pub(crate) menu: Option<Arc<[nsh_core::desktop::MenuItem]>>,
    pub(crate) menu_labels: nsh_core::desktop::MenuLabels,
    pub(crate) menu_bar_mode: nsh_core::desktop::MenuBarMode,
    pub(crate) menu_bar_available: bool,
    pub(crate) menu_bar_revealed: bool,
    pub(crate) desktop: bool,
    pub(crate) focused: Option<NodeId>,
    pub(crate) input: Option<NodeId>,
    pub(crate) selection: Option<NodeId>,
    pub(crate) selection_anchor: Option<NodeId>,
    pub(crate) hosted_main_window: Option<NodeId>,
    pub(crate) composing: bool,
    pub(crate) native_composing: Option<NodeId>,
    pub(crate) custom_ime_composing: Option<NodeId>,
    pub(crate) custom_ime_composing_token: u64,
    pub(crate) custom_ime_preview: String,
    pub(crate) custom_ime_dismissed: Option<NodeId>,
    pub(crate) custom_ime_attach_failed: Option<NodeId>,
}
impl Snapshot {
    pub(crate) fn keymap_window(&self, window: NodeId) -> NodeId {
        if window == nsh_core::ROOT_ID {
            self.hosted_main_window.unwrap_or(nsh_core::ROOT_ID)
        } else {
            window
        }
    }
    pub(crate) fn sync_composing(&mut self) {
        self.composing = self.native_composing.is_some() || self.custom_ime_composing.is_some();
    }
    pub(crate) fn set_native_composing(&mut self, node_id: NodeId, active: bool) -> bool {
        crate::input::custom_ime::set_native_composing(
            &mut self.native_composing,
            self.custom_ime_composing,
            &mut self.composing,
            node_id,
            active,
        )
    }
}

impl Default for Snapshot {
    fn default() -> Self {
        Self {
            map: Default::default(),
            menu: None,
            menu_labels: Default::default(),
            menu_bar_mode: nsh_core::desktop::MenuBarMode::Shown,
            menu_bar_available: false,
            menu_bar_revealed: false,
            desktop: false,
            focused: None,
            input: None,
            selection: None,
            selection_anchor: None,
            hosted_main_window: None,
            composing: false,
            native_composing: None,
            custom_ime_composing: None,
            custom_ime_composing_token: 0,
            custom_ime_preview: String::new(),
            custom_ime_dismissed: None,
            custom_ime_attach_failed: None,
        }
    }
}
#[derive(Default)]
struct Held {
    keys: Vec<(N, bool)>,
    last_editor_key: Option<(i64, i32, N)>,
    alt_armed: bool,
    alt_synthesized: bool,
}

struct KeyInput<'a> {
    action: i32,
    code: N,
    unicode: u32,
    caps_lock: Option<bool>,
    key_text: &'a str,
    pressed_keys: Option<&'a [i32]>,
    explicit_modifiers: Option<Modifiers>,
    timestamp: i64,
    from_editor: bool,
    from_ime: bool,
}

/// Per-window modifier bookkeeping, with no window-global native registration.
pub(crate) struct KeyboardWindow {
    id: i32,
    held: Mutex<Held>,
}
impl KeyboardWindow {
    pub(crate) fn id(&self) -> i32 {
        self.id
    }
    pub(crate) fn clear(&self) {
        let mut held = self.held.lock().unwrap();
        held.keys.clear();
        held.last_editor_key = None;
        held.alt_armed = false;
        held.alt_synthesized = false;
    }
    pub(crate) fn modifiers(&self) -> Modifiers {
        self.held.lock().unwrap().modifiers()
    }
    pub(crate) fn new(id: i32) -> Self {
        Self {
            id,
            held: Mutex::default(),
        }
    }

    pub(crate) fn event(
        &self,
        event: KeyEvent<'_>,
        route: &crate::app::runtime::Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        let action = match event.event_type() {
            KeyEventType::Down => 1,
            KeyEventType::Up => 2,
            _ => return false,
        };
        let mut pressed = [0; 64];
        let pressed_keys = event
            .pressed_keys(&mut pressed)
            .ok()
            .map(|count| &pressed[..count.min(pressed.len())]);
        let key_text = event.key_text();
        self.dispatch(
            KeyInput {
                action,
                code: event.key_code(),
                unicode: event.unicode(),
                caps_lock: event.caps_lock_on().ok(),
                key_text: &key_text,
                pressed_keys,
                explicit_modifiers: None,
                timestamp: event.event_time(),
                from_editor: false,
                from_ime: false,
            },
            route,
            owner,
        )
    }

    #[cfg(feature = "dev")]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn test_key_stroke(
        &self,
        key_code: i32,
        ctrl: bool,
        alt: bool,
        shift: bool,
        cmd: bool,
        from_editor: bool,
        route: &crate::app::runtime::Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        let code = N::try_from_raw(key_code).unwrap_or(N::Unknown);
        let modifiers = Modifiers {
            ctrl,
            alt,
            shift,
            cmd,
            ..Modifiers::default()
        };
        let up_modifiers = test_key_up_modifiers(code, modifiers);
        let down = self.dispatch(
            KeyInput {
                action: 1,
                code,
                unicode: 0,
                caps_lock: None,
                key_text: "",
                pressed_keys: None,
                explicit_modifiers: Some(modifiers),
                timestamp: 0,
                from_editor,
                from_ime: false,
            },
            route,
            owner,
        );
        let _ = self.dispatch(
            KeyInput {
                action: 2,
                code,
                unicode: 0,
                caps_lock: None,
                key_text: "",
                pressed_keys: None,
                explicit_modifiers: Some(up_modifiers),
                timestamp: 1_000_000,
                from_editor,
                from_ime: false,
            },
            route,
            owner,
        );
        self.held
            .lock()
            .unwrap()
            .sync_modifiers(N::Unknown, Modifiers::default());
        down
    }

    pub(crate) fn synthetic_key(
        &self,
        code: N,
        route: &crate::app::runtime::Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        let (_, down_handled) = self.dispatch_with_interest(
            KeyInput {
                action: 1,
                code,
                unicode: 0,
                caps_lock: None,
                key_text: "",
                pressed_keys: None,
                explicit_modifiers: None,
                timestamp: 0,
                from_editor: false,
                from_ime: true,
            },
            route,
            owner,
        );
        let (_, up_handled) = self.dispatch_with_interest(
            KeyInput {
                action: 2,
                code,
                unicode: 0,
                caps_lock: None,
                key_text: "",
                pressed_keys: None,
                explicit_modifiers: None,
                timestamp: 0,
                from_editor: false,
                from_ime: true,
            },
            route,
            owner,
        );
        down_handled || up_handled
    }

    pub(crate) fn editor_event(
        &self,
        event: &crate::interop::sdk::EditorKeyEvent,
        route: &crate::app::runtime::Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        if event.action != 1 && event.action != 2 {
            return false;
        }
        let code = N::try_from_raw(event.key_code).unwrap_or(N::Unknown);
        self.dispatch(
            KeyInput {
                action: event.action,
                code,
                unicode: event.unicode,
                caps_lock: event.caps_lock,
                key_text: &event.key_text,
                pressed_keys: None,
                explicit_modifiers: Some(Modifiers {
                    ctrl: event.ctrl,
                    alt: event.alt,
                    shift: event.shift,
                    cmd: event.cmd,
                    ..Modifiers::default()
                }),
                timestamp: event.timestamp,
                from_editor: true,
                from_ime: false,
            },
            route,
            owner,
        )
    }

    fn dispatch(
        &self,
        input: KeyInput<'_>,
        route: &crate::app::runtime::Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        self.dispatch_with_interest(input, route, owner).0
    }

    fn dispatch_with_interest(
        &self,
        input: KeyInput<'_>,
        route: &crate::app::runtime::Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> (bool, bool) {
        let action = input.action;
        let code = input.code;
        let mut held = self.held.lock().unwrap();
        if input.from_editor {
            held.last_editor_key = Some((input.timestamp, action, code));
        } else if held.last_editor_key.take() == Some((input.timestamp, action, code)) {
            if let Some(keys) = input.pressed_keys {
                held.sync_pressed_keys(code, keys);
            }
            return (false, false);
        }
        // Focus may have entered while modifiers were held in the host. Sync from
        // the event's pressed set or modifier state instead of relying solely on
        // prior keydowns inside our tree.
        if let Some(keys) = input.pressed_keys {
            held.sync_pressed_keys(code, keys);
        } else if let Some(modifiers) = input.explicit_modifiers {
            held.sync_modifiers(code, modifiers);
        }
        let held_before = held.keys.iter().any(|(old, _)| *old == code);
        let mapped_key = key(code);
        let mut modifiers = held.modifiers();
        if action == 1 {
            modifiers.alt_graph = input
                .explicit_modifiers
                .is_some_and(|explicit| explicit.alt_graph)
                || crate::input::intercept::resolve_alt_graph(
                    mapped_key,
                    input.unicode,
                    (!input.key_text.is_empty()).then_some(input.key_text),
                    modifiers,
                    held.has_key(N::AltRight) || (input.from_editor && held.alt_synthesized),
                );
        }
        if action == 1
            && !input.from_ime
            && !input.from_editor
            && let Some(route_arc) = owner.dispatcher.upgrade()
            && is_surface_custom_ime_active(owner, &route_arc)
        {
            let surface_id = crate::app::session::dispatcher_surface_id(&route_arc);
            owner.host.claim_custom_ime_surface(surface_id, &route_arc);
        }
        let is_modifier_key = matches!(
            code,
            N::ShiftLeft
                | N::ShiftRight
                | N::CtrlLeft
                | N::CtrlRight
                | N::AltLeft
                | N::AltRight
                | N::MetaLeft
                | N::MetaRight
        );
        // Use the synced modifiers from this event. A shortcut such as Ctrl+C
        // preserves the previous focus modality, while AltGr text entry
        // (`modifiers.alt_graph`) switches to keyboard modality. Software IMF
        // editing keys on touch devices do not switch to keyboard modality.
        if (!input.from_ime || owner.platform.get().os.is_desktop())
            && crate::input::intercept::switches_to_keyboard_modality(
                action,
                is_modifier_key,
                modifiers,
            )
        {
            owner
                .control
                .set_input_modality(nsh_core::platform::InputModality::Keyboard);
        }
        let stroke = mapped_key.map(|key| Keystroke { key, modifiers });
        let repeat = action == 1 && held_before;
        let kind = if action == 1 {
            nsh_core::EventKind::KeyDown
        } else {
            nsh_core::EventKind::KeyUp
        };
        let window = owner.key_window_id();
        let focus = owner
            .key_focus
            .borrow()
            .upgrade()
            .filter(|node| node.visible_in_tree() && node.key_window_id() == window);
        let scope_modal = owner.focus_scope_modal(window);
        let covered = scope_modal.as_ref().is_some_and(|modal| {
            focus
                .as_ref()
                .is_some_and(|node| !node.is_descendant_of(modal.id))
        });
        let (composing, snapshot_editing) = {
            let snapshot = route.keyboard.lock().unwrap();
            let editing_in_window = snapshot.focused.is_some_and(|id| {
                owner
                    .node_by_id(id)
                    .is_none_or(|node| node.key_window_id() == window)
            });
            (snapshot.composing, editing_in_window)
        };
        let editing = input.from_editor
            || (!covered
                && (focus.as_ref().is_some_and(|node| native_owns(node)) || snapshot_editing));
        // Let the shared input policy pass Tab and function keys to ancestor
        // handlers. Native editors retain editing keys, including IME input.
        let passes_key = !covered
            && !composing
            && focus.as_ref().is_some_and(|node| {
                node.input
                    .borrow()
                    .as_ref()
                    .is_some_and(|editor| editor.passes_key(stroke.as_ref()))
            });
        let native_owned = editing && !passes_key;
        let text_input_target = (!native_owned && !covered)
            .then(|| {
                focus.as_ref().filter(|node| {
                    !native_owns(node)
                        && !node.accessibility_state.spec.borrow().state.disabled
                        && node
                            .interaction
                            .mask()
                            .contains(nsh_core::EventKind::TextInput)
                })
            })
            .flatten()
            .cloned();
        let text_editing = text_input_target.is_some();
        let focused_control = (!native_owned && !covered)
            .then(|| {
                focus.as_ref().filter(|node| {
                    !native_owns(node)
                        && !node.accessibility_state.spec.borrow().state.disabled
                        && node.interaction.mask().contains(nsh_core::EventKind::Press)
                })
            })
            .flatten()
            .cloned();
        let mut key_focus = nsh_core::keymap::KeyFocus::default();
        key_focus.editing = editing || text_editing;
        key_focus.control = focused_control.is_some();
        key_focus.covered = covered;

        let raw_target = if native_owned {
            None
        } else if covered {
            Some(key_start(scope_modal.as_ref().unwrap_or(owner), window))
        } else {
            Some(key_start(focus.as_ref().unwrap_or(owner), window))
        };

        let build_key_event = |default_prevented: bool, held: &Held| {
            let mut details = nsh_core::KeyEvent::default();
            details.key = logical_key(
                code,
                input.unicode,
                modifiers.shift,
                input.caps_lock,
                input.key_text,
            )
            .into();
            details.code = physical_code(code).into();
            details.modifiers = modifiers;
            match code {
                N::ShiftLeft | N::ShiftRight => {
                    details.modifiers.shift = action == 1
                        || held
                            .keys
                            .iter()
                            .any(|(k, _)| *k != code && matches!(k, N::ShiftLeft | N::ShiftRight))
                }
                N::CtrlLeft | N::CtrlRight => {
                    details.modifiers.ctrl = action == 1
                        || held
                            .keys
                            .iter()
                            .any(|(k, _)| *k != code && matches!(k, N::CtrlLeft | N::CtrlRight))
                }
                N::AltLeft | N::AltRight => {
                    details.modifiers.alt = action == 1
                        || held
                            .keys
                            .iter()
                            .any(|(k, _)| *k != code && matches!(k, N::AltLeft | N::AltRight))
                }
                N::MetaLeft | N::MetaRight => {
                    details.modifiers.cmd = action == 1
                        || held
                            .keys
                            .iter()
                            .any(|(k, _)| *k != code && matches!(k, N::MetaLeft | N::MetaRight))
                }
                _ => {}
            }
            details.is_composing = composing;
            details.repeat = repeat;
            details.default_prevented = default_prevented;
            details.timestamp = input.timestamp as f64 / 1_000_000.0;
            details
        };

        let alt_released_alone = held.track_alt_alone(action, code, held_before);

        if action == 2 {
            let (mut observes, mut captures) = (false, false);
            if !composing && let Some(target) = &raw_target {
                walk_keyboard_ancestors(
                    target.clone(),
                    |node| keyboard_parent(node, window),
                    |node| {
                        let (listens, prevents) =
                            node.interaction.key_interest(kind, stroke.as_ref());
                        observes |= listens;
                        captures |= prevents;
                        false
                    },
                );
                if observes || captures {
                    let details = build_key_event(captures, &held);
                    target.control.dispatch_event(
                        target.id,
                        kind,
                        nsh_core::EventPayload::Key(details),
                    );
                } else {
                    captures = false;
                }
            }
            let down_consumed = held.release(code);
            if alt_released_alone && !captures && window == nsh_core::ROOT_ID {
                let snapshot = route.keyboard.lock().unwrap();
                if snapshot.desktop
                    && snapshot.menu_bar_available
                    && !snapshot.composing
                    && snapshot.menu_bar_mode == nsh_core::desktop::MenuBarMode::AutoHide
                    && snapshot.menu.as_ref().is_some_and(|menu| !menu.is_empty())
                {
                    route.send(crate::app::runtime::Message::DesktopMenuBar(
                        crate::services::desktop::MenuBarKeyAction::ToggleAlt,
                    ));
                    return (true, true);
                }
            }
            return (
                down_consumed || captures,
                down_consumed || captures || observes,
            );
        }

        let mut consumed = false;
        let mut handled = false;
        let mut observes = false;
        let mut captures = false;

        if !composing {
            let is_modifier_or_lock = matches!(
                code,
                N::ShiftLeft
                    | N::ShiftRight
                    | N::CtrlLeft
                    | N::CtrlRight
                    | N::AltLeft
                    | N::AltRight
                    | N::MetaLeft
                    | N::MetaRight
                    | N::CapsLock
                    | N::NumLock
                    | N::ScrollLock
            );

            // 1. App/system bindings (`Keymap::find_with`, menu bar toggles, text selection).
            let mut keystroke_match = nsh_core::keymap::KeyMatch::None;
            let mut fired_key_command: Option<u32> = None;
            if let Some(stroke) = stroke {
                let snapshot = route.keyboard.lock().unwrap();
                let (window_selection, window_selection_anchor) =
                    selection_for_window(snapshot.selection, snapshot.selection_anchor, |id| {
                        owner.node_by_id(id).is_some_and(|node| {
                            node.visible_in_tree() && node.key_window_id() == window
                        })
                    });
                if !repeat
                    && snapshot.desktop
                    && window == nsh_core::ROOT_ID
                    && stroke.key == Key::Escape
                    && stroke.modifiers == Modifiers::default()
                    && snapshot.menu_bar_mode == nsh_core::desktop::MenuBarMode::AutoHide
                    && snapshot.menu_bar_revealed
                {
                    route.send(crate::app::runtime::Message::DesktopMenuBar(
                        crate::services::desktop::MenuBarKeyAction::Hide,
                    ));
                    consumed = true;
                } else if !repeat
                    && snapshot.desktop
                    && snapshot.menu_bar_available
                    && window == nsh_core::ROOT_ID
                    && stroke.key == Key::F(10)
                    && stroke.modifiers == Modifiers::default()
                    && snapshot.menu.as_ref().is_some_and(|menu| !menu.is_empty())
                {
                    route.send(crate::app::runtime::Message::DesktopMenuBar(
                        crate::services::desktop::MenuBarKeyAction::ToggleF10,
                    ));
                    consumed = true;
                } else if !(editing || text_editing)
                    && !covered
                    && (window_selection.is_some() || window_selection_anchor.is_some())
                {
                    use crate::text::selection::controller::Command;
                    use nsh_core::selection::{Direction, Movement};
                    let (target_id, command, repeatable) = match stroke.key {
                        Key::Escape if stroke.modifiers == Modifiers::default() => {
                            (window_selection, Some(Command::Clear), false)
                        }
                        Key::Char('c') | Key::Insert
                            if stroke.modifiers.ctrl
                                && !stroke.modifiers.alt
                                && !stroke.modifiers.shift
                                && !stroke.modifiers.cmd =>
                        {
                            (window_selection, Some(Command::Copy), false)
                        }
                        Key::Char('a')
                            if stroke.modifiers.ctrl
                                && !stroke.modifiers.alt
                                && !stroke.modifiers.shift
                                && !stroke.modifiers.cmd =>
                        {
                            (
                                window_selection.or(window_selection_anchor),
                                Some(Command::SelectAll),
                                false,
                            )
                        }
                        key if stroke.modifiers.shift
                            && !stroke.modifiers.alt
                            && !stroke.modifiers.cmd =>
                        {
                            let ext = match (key, stroke.modifiers.ctrl) {
                                (Key::Left, false) => {
                                    Some((Movement::Character, Direction::Backward))
                                }
                                (Key::Right, false) => {
                                    Some((Movement::Character, Direction::Forward))
                                }
                                (Key::Left, true) => Some((Movement::Word, Direction::Backward)),
                                (Key::Right, true) => Some((Movement::Word, Direction::Forward)),
                                (Key::Home, false) => {
                                    Some((Movement::LineEdge, Direction::Backward))
                                }
                                (Key::End, false) => Some((Movement::LineEdge, Direction::Forward)),
                                (Key::Home, true) => {
                                    Some((Movement::Document, Direction::Backward))
                                }
                                (Key::End, true) => Some((Movement::Document, Direction::Forward)),
                                (Key::Up, false) => Some((Movement::Line, Direction::Backward)),
                                (Key::Down, false) => Some((Movement::Line, Direction::Forward)),
                                (Key::Up, true) => Some((Movement::Paragraph, Direction::Backward)),
                                (Key::Down, true) => {
                                    Some((Movement::Paragraph, Direction::Forward))
                                }
                                _ => None,
                            };
                            (
                                window_selection.or(window_selection_anchor),
                                ext.map(|(m, d)| Command::Extend(m, d)),
                                true,
                            )
                        }
                        _ => (None, None, false),
                    };
                    if let (Some(id), Some(command)) = (target_id, command) {
                        if !repeat || repeatable {
                            route.send(crate::app::runtime::Message::TextSelection(id, command));
                        }
                        consumed = true;
                    }
                }
                if !consumed {
                    let keymap_window = snapshot.keymap_window(window);
                    let matched = snapshot
                        .map
                        .find_with(keymap_window, stroke, key_focus, repeat);
                    keystroke_match = matched;
                    if let Some(id) = matched.fired() {
                        handled = true;
                        fired_key_command = Some(id);
                    }
                    if matched.consumed() {
                        consumed = true;
                    }
                }
            }
            if let Some(id) = fired_key_command {
                owner.control.dispatch_event(
                    nsh_core::ROOT_ID,
                    nsh_core::EventKind::KeyCommand,
                    nsh_core::EventPayload::Value(nsh_core::PayloadValue::Number(id as f64)),
                );
            }

            if !consumed && !is_modifier_or_lock {
                let typed = {
                    let snapshot = route.keyboard.lock().unwrap();
                    let keymap_window = snapshot.keymap_window(window);
                    crate::input::intercept::match_typed_keymap(
                        &snapshot.map,
                        keystroke_match,
                        keymap_window,
                        stroke.map(|s| s.key),
                        input.unicode,
                        modifiers,
                        input.caps_lock,
                        (!input.key_text.is_empty()).then_some(input.key_text),
                        key_focus,
                        repeat,
                    )
                };
                if let Some((matched, text)) = typed {
                    if let Some(id) = matched.fired() {
                        handled = true;
                        owner.control.dispatch_event(
                            nsh_core::ROOT_ID,
                            nsh_core::EventKind::KeyCommand,
                            nsh_core::keymap::typed_payload(id, &text),
                        );
                    }
                    if matched.consumed() {
                        consumed = true;
                    }
                }
            }

            // 2. Raw key listeners & `captureKeys` on non-native views (following `key_parent`).
            if !consumed && let Some(target) = &raw_target {
                walk_keyboard_ancestors(
                    target.clone(),
                    |node| keyboard_parent(node, window),
                    |node| {
                        let (listens, prevents) =
                            node.interaction.key_interest(kind, stroke.as_ref());
                        observes |= listens;
                        captures |= prevents;
                        false
                    },
                );
                if observes || captures {
                    let details = build_key_event(captures, &held);
                    target.control.dispatch_event(
                        target.id,
                        kind,
                        nsh_core::EventPayload::Key(details),
                    );
                } else {
                    captures = false;
                }
                if captures {
                    consumed = true;
                }
            }

            // 2.5. `onTextInput` on a focused non-native view (after keymap &
            // `captureKeys`, before Space activates a control or scrolls).
            if !consumed
                && !is_modifier_or_lock
                && let Some(target) = &text_input_target
                && let Some(text) = crate::input::intercept::text_input_for_key(
                    stroke.as_ref().map(|s| s.key),
                    input.unicode,
                    modifiers,
                    input.caps_lock,
                    (!input.key_text.is_empty()).then_some(input.key_text),
                )
            {
                target.control.dispatch_event(
                    target.id,
                    nsh_core::EventKind::TextInput,
                    nsh_core::EventPayload::Map(vec![("text", nsh_core::PayloadValue::Str(text))]),
                );
                consumed = true;
            }

            // 3. Return/Space press on a focused control, or Shift+F10 / Menu key
            // for its context menu (once keymap & captureKeys passed).
            if !consumed
                && !repeat
                && let Some(control) = &focused_control
                && let Some(stroke) = stroke
                && nsh_core::input::presses_focused_control(stroke.key, stroke.modifiers)
            {
                control.control.dispatch_event(
                    control.id,
                    nsh_core::EventKind::Press,
                    nsh_core::EventPayload::None,
                );
                consumed = true;
            }
            if !consumed
                && !repeat
                && !native_owned
                && !covered
                && let Some(focused) = &focus
                && nsh_core::input::opens_context_menu(
                    code == N::Menu,
                    stroke.map(|s| s.key),
                    modifiers,
                )
                && dispatch_keyboard_context_menu(focused, window, modifiers)
            {
                consumed = true;
            }

            // 4. Desktop menu shortcuts, Back navigation, and keyboard scrolling.
            if !consumed && let Some(stroke) = stroke {
                let allow_key_scroll = !observes
                    && focus
                        .as_ref()
                        .is_none_or(|node| node.scroll.borrow().is_some());
                let snapshot = route.keyboard.lock().unwrap();
                if !repeat
                    && snapshot.desktop
                    && let Some(menu) = snapshot.menu.as_deref()
                    && let Some(shortcut) =
                        crate::services::desktop::shortcut_from_keystroke(stroke)
                    && let Some(action) =
                        nsh_core::desktop::MenuItem::find_shortcut(menu, &shortcut)
                    && (!(editing || text_editing) || action.fires_while_editing())
                {
                    route.send(crate::app::runtime::Message::DesktopMenuAction {
                        id: action.id,
                        role: action.role,
                    });
                    consumed = true;
                } else if !repeat
                    && snapshot.desktop
                    && snapshot.menu_bar_available
                    && window == nsh_core::ROOT_ID
                    && !(editing || text_editing)
                    && stroke.modifiers
                        == (Modifiers {
                            alt: true,
                            ..Modifiers::default()
                        })
                    && let Key::Char(ch) = stroke.key
                    && ch.is_ascii_alphabetic()
                    && let Some(menu) = snapshot.menu.as_deref()
                    && crate::services::desktop::menu_bar_has_initial(
                        menu,
                        ch,
                        &snapshot.menu_labels,
                    )
                {
                    route.send(crate::app::runtime::Message::DesktopMenuBar(
                        crate::services::desktop::MenuBarKeyAction::OpenInitial(ch),
                    ));
                    consumed = true;
                } else if !repeat
                    && snapshot.desktop
                    && stroke.key == Key::Char('q')
                    && stroke.modifiers
                        == (Modifiers {
                            ctrl: true,
                            ..Modifiers::default()
                        })
                {
                    route.send(crate::app::runtime::Message::DesktopMenuAction {
                        id: 0,
                        role: Some(nsh_core::desktop::MenuRole::Quit),
                    });
                    consumed = true;
                } else if !repeat
                    && snapshot.desktop
                    && !(editing || text_editing)
                    && stroke.key == Key::Char('w')
                    && stroke.modifiers
                        == (Modifiers {
                            ctrl: true,
                            ..Modifiers::default()
                        })
                {
                    route.send(crate::app::runtime::Message::DesktopMenuAction {
                        id: 0,
                        role: Some(nsh_core::desktop::MenuRole::Close),
                    });
                    consumed = true;
                } else if !repeat
                    && stroke.key == Key::Escape
                    && stroke.modifiers == Modifiers::default()
                {
                    if snapshot.input.is_some() && !snapshot.desktop {
                        route.send(crate::app::runtime::Message::DismissKeyboard);
                        consumed = true;
                    } else {
                        drop(snapshot);
                        consumed = back(route);
                    }
                } else if !repeat
                    && !(editing || text_editing)
                    && ((stroke.key == Key::Left
                        && stroke.modifiers
                            == Modifiers {
                                alt: true,
                                ..Modifiers::default()
                            })
                        || (stroke.key == Key::Char('[')
                            && stroke.modifiers
                                == Modifiers {
                                    cmd: true,
                                    ..Modifiers::default()
                                }))
                {
                    drop(snapshot);
                    consumed = back(route);
                } else if stroke.key == Key::Tab
                    && (stroke.modifiers == Modifiers::default()
                        || stroke.modifiers
                            == (Modifiers {
                                shift: true,
                                ..Modifiers::default()
                            }))
                {
                    let current = snapshot
                        .focused
                        .and_then(|id| owner.node_by_id(id))
                        .filter(|node| node.visible_in_tree() && node.key_window_id() == window)
                        .or_else(|| (!covered).then(|| focus.clone()).flatten());
                    drop(snapshot);
                    let tab_root = scope_modal.as_ref().unwrap_or(owner);
                    consumed =
                        advance_tab_focus(tab_root, current.as_ref(), stroke.modifiers.shift);
                } else if snapshot.desktop
                    && !(editing || text_editing)
                    && !covered
                    && selection_for_window(snapshot.selection, None, |id| {
                        owner.node_by_id(id).is_some_and(|node| {
                            node.visible_in_tree() && node.key_window_id() == window
                        })
                    })
                    .0
                    .is_none()
                    && allow_key_scroll
                {
                    use nsh_core::scroll::KeyMove;
                    let scroll_move = if stroke.modifiers == Modifiers::default() {
                        match stroke.key {
                            Key::PageUp => Some((KeyMove::Pages(-1.0), false)),
                            Key::PageDown => Some((KeyMove::Pages(1.0), false)),
                            Key::Home => Some((KeyMove::Start, false)),
                            Key::End => Some((KeyMove::End, false)),
                            Key::Up => Some((
                                KeyMove::Points(nsh_core::Points(-KEY_SCROLL_LINE_STEP_VP)),
                                false,
                            )),
                            Key::Down => Some((
                                KeyMove::Points(nsh_core::Points(KEY_SCROLL_LINE_STEP_VP)),
                                false,
                            )),
                            Key::Char(' ') => Some((KeyMove::Pages(1.0), false)),
                            _ => None,
                        }
                    } else if stroke.modifiers
                        == (Modifiers {
                            shift: true,
                            ..Modifiers::default()
                        })
                        && stroke.key == Key::Char(' ')
                    {
                        Some((KeyMove::Pages(-1.0), false))
                    } else {
                        None
                    };
                    if let Some((key_move, horizontal)) = scroll_move {
                        route.send(crate::app::runtime::Message::KeyScroll {
                            window,
                            key_move,
                            horizontal,
                        });
                        consumed = true;
                    }
                }
            }

            // 5. `captureKeys="text"` typing redirect into the first enabled Input.
            if !consumed
                && !is_modifier_or_lock
                && let Some(target) = &raw_target
                && let Some(container) = text_capture_container(target, window)
                && let Some(text) = crate::input::intercept::typing_text(
                    stroke.as_ref().map(|s| s.key),
                    input.unicode,
                    modifiers,
                    input.caps_lock,
                    (!input.key_text.is_empty()).then_some(input.key_text),
                )
                && let Some(dest_input) = first_enabled_input(&container)
            {
                let _ = dest_input.focus(true);
                let _ = dest_input.insert_text(text);
                consumed = true;
            }
        }

        held.record_down(code, consumed);
        handled |= consumed || observes || captures;
        (consumed, handled)
    }
}

fn advance_tab_focus(
    root: &std::rc::Rc<crate::render::node::Node>,
    current: Option<&std::rc::Rc<crate::render::node::Node>>,
    backwards: bool,
) -> bool {
    let ordered = nsh_core::input::tab_order(
        root.clone(),
        |node| {
            node.children
                .borrow()
                .iter()
                .filter_map(std::rc::Weak::upgrade)
                .filter(|child| {
                    child.visible_in_tree()
                        && !child.accessibility_state.spec.borrow().state.disabled
                        && (child.kind != nsh_core::ViewKind::Modal
                            || child.is_main_surface_modal())
                })
                .collect()
        },
        |node| node.id,
        |node| node.interaction.tab_after(),
    );
    let stops: Vec<_> = ordered
        .into_iter()
        .filter(|node| {
            if node.id == nsh_core::ROOT_ID
                || node.kind == nsh_core::ViewKind::Modal
                || node.accessibility_state.spec.borrow().state.disabled
            {
                return false;
            }
            match node.kind {
                nsh_core::ViewKind::Input => {
                    node.input.borrow().is_some()
                        && node.interaction.focusable_prop() != Some(false)
                }
                nsh_core::ViewKind::WebView => {
                    node.web.borrow().is_some() && node.interaction.focusable_prop() != Some(false)
                }
                _ => node.interaction.is_focus_stop(),
            }
        })
        .collect();
    if stops.is_empty() {
        return false;
    }
    let next_idx = match current.and_then(|cur| stops.iter().position(|stop| stop.id == cur.id)) {
        Some(idx) => {
            if backwards {
                if idx == 0 { stops.len() - 1 } else { idx - 1 }
            } else {
                (idx + 1) % stops.len()
            }
        }
        None => {
            if backwards {
                stops.len() - 1
            } else {
                0
            }
        }
    };
    let target = &stops[next_idx];
    if let Some(prev) = current
        && prev.id != target.id
        && target.kind != nsh_core::ViewKind::Input
        && let Some(prev_input) = prev.input.borrow().as_ref()
    {
        let _ = prev_input.focus(false);
        let _ = prev.flush_arkui();
    }
    match target.kind {
        nsh_core::ViewKind::Input => {
            if let Some(input) = target.input.borrow().as_ref() {
                let _ = input.focus(true);
                let _ = target.flush_arkui();
                return true;
            }
            false
        }
        nsh_core::ViewKind::WebView => {
            if let Some(web) = target.web.borrow().as_ref() {
                return request_node_focus(&web.native().borrow()).is_ok();
            }
            false
        }
        _ => {
            let _ = target.interaction.command_focus(target, true);
            let _ = target.flush_arkui();
            true
        }
    }
}

fn native_owns(node: &crate::render::node::Node) -> bool {
    matches!(
        node.kind,
        nsh_core::ViewKind::Input
            | nsh_core::ViewKind::WebView
            | nsh_core::ViewKind::Native
            | nsh_core::ViewKind::Video
    )
}

fn is_custom_text_input_target(
    root: &crate::render::node::Node,
    route: &crate::app::runtime::Dispatcher,
    node: &crate::render::node::Node,
) -> bool {
    if !node.visible_in_tree()
        || native_owns(node)
        || node.accessibility_state.spec.borrow().state.disabled
        || !node
            .interaction
            .mask()
            .contains(nsh_core::EventKind::TextInput)
    {
        return false;
    }
    let window = node.key_window_id();
    if window == nsh_core::ROOT_ID {
        if !route
            .main_surface_visible
            .load(std::sync::atomic::Ordering::Acquire)
        {
            return false;
        }
    } else if !root.node_by_id(window).is_some_and(|w| {
        w.modal.borrow().as_ref().is_some_and(|m| {
            if m.is_desktop_window() {
                m.is_desktop_visible()
            } else {
                m.is_visible() && !m.closing()
            }
        })
    }) {
        return false;
    }
    !root
        .focus_scope_modal(window)
        .is_some_and(|modal| !node.is_descendant_of(modal.id))
}

fn end_custom_ime_composition(
    root: &crate::render::node::Node,
    route: &crate::app::runtime::Dispatcher,
    expected: Option<NodeId>,
) {
    let ended = {
        let mut keyboard = route.keyboard.lock().unwrap();
        let native = keyboard.native_composing;
        let kb = &mut *keyboard;
        crate::input::custom_ime::end_composition(
            native,
            &mut kb.composing,
            &mut kb.custom_ime_composing,
            &mut kb.custom_ime_composing_token,
            &mut kb.custom_ime_preview,
            expected,
        )
    };
    if let Some(id) = ended {
        root.control.dispatch_event(
            id,
            nsh_core::EventKind::CompositionChange,
            nsh_core::EventPayload::Map(vec![
                ("composing", nsh_core::PayloadValue::Bool(false)),
                ("text", nsh_core::PayloadValue::Str(String::new())),
            ]),
        );
    }
}

pub(crate) fn is_surface_custom_ime_active(
    root: &crate::render::node::Node,
    route: &crate::app::runtime::Dispatcher,
) -> bool {
    root.platform.get().lifecycle == nsh_engine::Lifecycle::Active
        && route
            .custom_ime_eligible
            .load(std::sync::atomic::Ordering::Acquire)
}

impl crate::render::node::Node {
    pub(crate) fn clear_custom_ime_attach_failed(&self) {
        let mut root_rc = self.parent_node.borrow().upgrade();
        while let Some(parent) = root_rc
            .as_ref()
            .and_then(|node| node.parent_node.borrow().upgrade())
        {
            root_rc = Some(parent);
        }
        let root = root_rc.as_deref().unwrap_or(self);
        if let Some(route) = root.dispatcher.upgrade() {
            route.keyboard.lock().unwrap().custom_ime_attach_failed = None;
        }
    }

    pub(crate) fn sync_custom_ime(&self) {
        let mut root_rc = self.parent_node.borrow().upgrade();
        while let Some(parent) = root_rc
            .as_ref()
            .and_then(|node| node.parent_node.borrow().upgrade())
        {
            root_rc = Some(parent);
        }
        let root = root_rc.as_deref().unwrap_or(self);
        let Some(route) = root.dispatcher.upgrade() else {
            return;
        };
        let surface_id = crate::app::session::dispatcher_surface_id(&route);
        if !is_surface_custom_ime_active(root, &route) {
            end_custom_ime_composition(root, &route, None);
            root.host.sync_custom_ime_detach(surface_id, false);
            return;
        }
        let focused = root.key_focus.borrow().upgrade();
        let focused_id = focused.as_ref().map(|node| node.id);
        {
            let mut keyboard = route.keyboard.lock().unwrap();
            crate::input::custom_ime::sync_dismissed(
                &mut keyboard.custom_ime_dismissed,
                focused_id,
            );
            crate::input::custom_ime::sync_attach_failed(
                &mut keyboard.custom_ime_attach_failed,
                focused_id,
            );
        }
        if let Some(node) = focused.as_ref()
            && is_custom_text_input_target(root, &route, node)
        {
            let (suppressed, attach_failed) = {
                let keyboard = route.keyboard.lock().unwrap();
                (
                    crate::input::custom_ime::is_dismissed_suppressed(
                        root.platform.get().os.is_desktop(),
                        keyboard.custom_ime_dismissed,
                        node.id,
                    ),
                    keyboard.custom_ime_attach_failed == Some(node.id),
                )
            };
            if suppressed {
                end_custom_ime_composition(root, &route, None);
                root.host.sync_custom_ime_detach(surface_id, false);
                return;
            }
            if attach_failed {
                return;
            }
            let stale = route
                .keyboard
                .lock()
                .unwrap()
                .custom_ime_composing
                .filter(|&id| id != node.id);
            if let Some(old_id) = stale {
                end_custom_ime_composition(root, &route, Some(old_id));
            }
            let (left, top) = node
                .mounted()
                .borrow()
                .layout_position_in_screen()
                .ok()
                .map_or((0, 0), |origin| (origin.x, origin.y));
            let window_id = root.host.platform_window_id_for(node.key_window_id());
            let show_keyboard = !root.platform.get().os.is_desktop();
            if let Some(new_token) = root.host.sync_custom_ime_attach(
                surface_id,
                &route,
                node.id,
                window_id,
                show_keyboard,
                [left, top, 1, 1],
            ) {
                let stale_token = {
                    let keyboard = route.keyboard.lock().unwrap();
                    keyboard.custom_ime_composing.is_some()
                        && keyboard.custom_ime_composing_token != new_token
                };
                if stale_token {
                    end_custom_ime_composition(root, &route, None);
                }
            }
        } else {
            end_custom_ime_composition(root, &route, None);
            let abandon = focused.as_ref().is_some_and(|node| native_owns(node));
            root.host.sync_custom_ime_detach(surface_id, abandon);
        }
    }

    pub(crate) fn cancel_custom_ime(&self) {
        let mut root_rc = self.parent_node.borrow().upgrade();
        while let Some(parent) = root_rc
            .as_ref()
            .and_then(|node| node.parent_node.borrow().upgrade())
        {
            root_rc = Some(parent);
        }
        let root = root_rc.as_deref().unwrap_or(self);
        if let Some(route) = root.dispatcher.upgrade() {
            let surface_id = crate::app::session::dispatcher_surface_id(&route);
            end_custom_ime_composition(root, &route, None);
            root.host.sync_custom_ime_detach(surface_id, false);
        }
    }

    pub(crate) fn request_custom_ime_keyboard(&self) {
        let mut root_rc = self.parent_node.borrow().upgrade();
        while let Some(parent) = root_rc
            .as_ref()
            .and_then(|node| node.parent_node.borrow().upgrade())
        {
            root_rc = Some(parent);
        }
        let root = root_rc.as_deref().unwrap_or(self);
        let Some(route) = root.dispatcher.upgrade() else {
            return;
        };
        {
            let mut keyboard = route.keyboard.lock().unwrap();
            if keyboard.custom_ime_dismissed == Some(self.id) {
                keyboard.custom_ime_dismissed = None;
            }
            if keyboard.custom_ime_attach_failed == Some(self.id) {
                keyboard.custom_ime_attach_failed = None;
            }
        }
        if !is_surface_custom_ime_active(root, &route) {
            return;
        }
        let is_focused_target = root.key_focus.borrow().upgrade().is_some_and(|focused| {
            focused.id == self.id && is_custom_text_input_target(root, &route, &focused)
        });
        if !is_focused_target {
            return;
        }
        let surface_id = crate::app::session::dispatcher_surface_id(&route);
        let was_attached = root.host.is_custom_ime_attached(surface_id, self.id);
        root.host.claim_custom_ime_surface(surface_id, &route);
        root.sync_custom_ime();
        if !root.platform.get().os.is_desktop() && was_attached {
            root.host.show_custom_ime_keyboard(surface_id, self.id);
        }
    }

    pub(crate) fn handle_custom_ime(
        self: &std::rc::Rc<Self>,
        event: crate::app::session::CustomImeEvent,
    ) {
        let Some(route) = self.dispatcher.upgrade() else {
            return;
        };
        let surface_id = crate::app::session::dispatcher_surface_id(&route);
        if event.kind == "attach-failed" {
            let cleared_slot =
                self.host
                    .clear_custom_ime_if_token_matches(surface_id, event.token, event.node_id);
            let matches_composing = {
                let mut keyboard = route.keyboard.lock().unwrap();
                if cleared_slot {
                    keyboard.custom_ime_attach_failed = Some(event.node_id);
                }
                keyboard.custom_ime_composing == Some(event.node_id)
                    && keyboard.custom_ime_composing_token == event.token
            };
            if cleared_slot || matches_composing {
                end_custom_ime_composition(self, &route, Some(event.node_id));
            }
            return;
        }
        if !is_surface_custom_ime_active(self, &route) {
            end_custom_ime_composition(self, &route, None);
            return;
        }
        if !self
            .host
            .is_custom_ime_token_active(surface_id, event.token, event.node_id)
        {
            return;
        }
        let suppressed = crate::input::custom_ime::is_dismissed_suppressed(
            self.platform.get().os.is_desktop(),
            route.keyboard.lock().unwrap().custom_ime_dismissed,
            event.node_id,
        );
        if suppressed {
            return;
        }
        if event.kind == "finish-preview" {
            let prev_preview =
                std::mem::take(&mut route.keyboard.lock().unwrap().custom_ime_preview);
            let committed = if !event.text.is_empty() {
                event.text
            } else {
                prev_preview
            };
            if !committed.is_empty()
                && let Some(focused) = self.key_focus.borrow().upgrade()
                && focused.id == event.node_id
                && is_custom_text_input_target(self, &route, &focused)
            {
                if self.platform.get().os.is_desktop() {
                    self.control
                        .set_input_modality(nsh_core::platform::InputModality::Keyboard);
                }
                focused.control.dispatch_event(
                    focused.id,
                    nsh_core::EventKind::TextInput,
                    nsh_core::EventPayload::Map(vec![(
                        "text",
                        nsh_core::PayloadValue::Str(committed),
                    )]),
                );
            }
            end_custom_ime_composition(self, &route, Some(event.node_id));
            return;
        }
        let Some(focused) = self.key_focus.borrow().upgrade() else {
            return;
        };
        if focused.id != event.node_id || !is_custom_text_input_target(self, &route, &focused) {
            return;
        }
        match event.kind.as_str() {
            "insert" => {
                route.keyboard.lock().unwrap().custom_ime_preview.clear();
                if !event.text.is_empty() {
                    if self.platform.get().os.is_desktop() {
                        self.control
                            .set_input_modality(nsh_core::platform::InputModality::Keyboard);
                    }
                    focused.control.dispatch_event(
                        focused.id,
                        nsh_core::EventKind::TextInput,
                        nsh_core::EventPayload::Map(vec![(
                            "text",
                            nsh_core::PayloadValue::Str(event.text),
                        )]),
                    );
                }
                end_custom_ime_composition(self, &route, Some(focused.id));
            }
            "preview" => {
                let change = {
                    let mut keyboard = route.keyboard.lock().unwrap();
                    let native = keyboard.native_composing;
                    let kb = &mut *keyboard;
                    crate::input::custom_ime::apply_preview(
                        native,
                        &mut kb.composing,
                        &mut kb.custom_ime_composing,
                        &mut kb.custom_ime_composing_token,
                        &mut kb.custom_ime_preview,
                        event.token,
                        focused.id,
                        &event.text,
                    )
                };
                if let Some(composing) = change {
                    if composing && self.platform.get().os.is_desktop() {
                        self.control
                            .set_input_modality(nsh_core::platform::InputModality::Keyboard);
                    }
                    focused.control.dispatch_event(
                        focused.id,
                        nsh_core::EventKind::CompositionChange,
                        nsh_core::EventPayload::Map(vec![
                            ("composing", nsh_core::PayloadValue::Bool(composing)),
                            ("text", nsh_core::PayloadValue::Str(event.text)),
                        ]),
                    );
                }
            }
            "delete-left" | "delete-right" => {
                let count = event.count.clamp(0, 128);
                if count <= 0 {
                    return;
                }
                let window_id = focused.key_window_id();
                let key_owner = if window_id == nsh_core::ROOT_ID {
                    self.clone()
                } else {
                    self.node_by_id(window_id).unwrap_or_else(|| self.clone())
                };
                let code = if event.kind == "delete-right" {
                    N::ForwardDel
                } else {
                    N::Del
                };
                for _ in 0..count {
                    if self
                        .key_focus
                        .borrow()
                        .upgrade()
                        .is_none_or(|n| n.id != focused.id)
                        || !is_surface_custom_ime_active(self, &route)
                        || !self.host.is_custom_ime_token_active(
                            surface_id,
                            event.token,
                            event.node_id,
                        )
                    {
                        break;
                    }
                    if !self.host.ime_synthetic_key(code, &route, &key_owner) {
                        break;
                    }
                }
            }
            "enter" | "move-cursor" => {
                let window_id = focused.key_window_id();
                let key_owner = if window_id == nsh_core::ROOT_ID {
                    self.clone()
                } else {
                    self.node_by_id(window_id).unwrap_or_else(|| self.clone())
                };
                match event.kind.as_str() {
                    "enter" => {
                        self.host.ime_synthetic_key(N::Enter, &route, &key_owner);
                    }
                    "move-cursor" => {
                        let code = match event.count {
                            1 => Some(N::DpadUp),
                            2 => Some(N::DpadDown),
                            3 => Some(N::DpadLeft),
                            4 => Some(N::DpadRight),
                            _ => None,
                        };
                        if let Some(code) = code {
                            self.host.ime_synthetic_key(code, &route, &key_owner);
                        }
                    }
                    _ => unreachable!(),
                }
            }
            _ => {}
        }
    }
}

fn key_start(
    node: &std::rc::Rc<crate::render::node::Node>,
    window: NodeId,
) -> std::rc::Rc<crate::render::node::Node> {
    node.interaction
        .key_content()
        .and_then(|id| node.node_by_id(id))
        .filter(|content| content.key_window_id() == window)
        .unwrap_or_else(|| node.clone())
}

fn keyboard_parent(
    node: &std::rc::Rc<crate::render::node::Node>,
    window: NodeId,
) -> Option<std::rc::Rc<crate::render::node::Node>> {
    if let Some(id) = node.interaction.key_parent() {
        return node
            .node_by_id(id)
            .filter(|parent| parent.id != node.id && parent.key_window_id() == window);
    }
    if node.kind == nsh_core::ViewKind::Modal && !node.is_main_surface_modal() {
        return None;
    }
    node.parent_node
        .borrow()
        .upgrade()
        .filter(|parent| parent.key_window_id() == window)
}

fn walk_keyboard_ancestors<T>(
    start: T,
    mut parent: impl FnMut(&T) -> Option<T>,
    mut visit: impl FnMut(&T) -> bool,
) -> Option<T> {
    let mut current = Some(start);
    for _ in 0..1024 {
        let node = current?;
        if visit(&node) {
            return Some(node);
        }
        current = parent(&node);
    }
    None
}

fn back(route: &crate::app::runtime::Dispatcher) -> bool {
    if route.wants_back.load(std::sync::atomic::Ordering::Acquire) {
        route.send(crate::app::runtime::Message::Back);
        true
    } else {
        false
    }
}

fn dispatch_keyboard_context_menu(
    focused: &std::rc::Rc<crate::render::node::Node>,
    window: NodeId,
    modifiers: Modifiers,
) -> bool {
    let mut views = Vec::new();
    walk_keyboard_ancestors(
        focused.clone(),
        |node| keyboard_parent(node, window),
        |node| {
            views.push(node.clone());
            false
        },
    );
    let target = if let Some((root, inner)) = views.split_last()
        && root
            .interaction
            .mask()
            .contains(nsh_core::EventKind::PressOutside)
        && !inner.iter().any(|node| {
            node.interaction
                .mask()
                .contains(nsh_core::EventKind::PressOutside)
        }) {
        Some(root)
    } else {
        views.iter().find(|node| {
            node.interaction
                .mask()
                .contains(nsh_core::EventKind::ContextMenu)
        })
    };
    let Some(target) = target else {
        return false;
    };
    let frame = target.frame.get();
    let size = nsh_core::geometry::Size::new(
        nsh_core::geometry::Points(frame.width.max(0.0)),
        nsh_core::geometry::Points(frame.height.max(0.0)),
    );
    let anchor = nsh_core::input::context_menu_anchor(size, target.platform.get().rtl);
    let (position, page_position) = target.pointer_positions(anchor.x.0, anchor.y.0);
    let event = nsh_core::ContextMenuEvent::new(position, page_position, modifiers, None);
    target.control.dispatch_event(
        target.id,
        nsh_core::EventKind::ContextMenu,
        nsh_core::EventPayload::ContextMenu(event),
    );
    true
}

fn text_capture_container(
    target: &std::rc::Rc<crate::render::node::Node>,
    window: NodeId,
) -> Option<std::rc::Rc<crate::render::node::Node>> {
    if native_owns(target) || target.input.borrow().is_some() {
        return None;
    }
    walk_keyboard_ancestors(
        target.clone(),
        |node| keyboard_parent(node, window),
        |node| node.interaction.types_into_input(),
    )
}

fn first_enabled_input(
    root: &std::rc::Rc<crate::render::node::Node>,
) -> Option<std::rc::Rc<crate::input::editor::Input>> {
    fn visit(
        node: &std::rc::Rc<crate::render::node::Node>,
        is_root: bool,
    ) -> Option<std::rc::Rc<crate::input::editor::Input>> {
        if !node.visible_in_tree() || node.accessibility_state.spec.borrow().state.disabled {
            return None;
        }
        if !is_root && node.kind == nsh_core::ViewKind::Modal && !node.is_main_surface_modal() {
            return None;
        }
        if node.kind == nsh_core::ViewKind::Input
            && let Some(input) = node.input.borrow().as_ref()
            && input.is_editable()
        {
            return Some(input.clone());
        }
        let children = node.children.borrow();
        for weak in children.iter() {
            if let Some(child) = weak.upgrade()
                && let Some(found) = visit(&child, false)
            {
                return Some(found);
            }
        }
        None
    }
    visit(root, true)
}

/// Requests ArkUI focus for a live native node without going through
/// `ohos_arkui_binding::ArkUINode::request_focus()`, whose `ArkUIErrorCode`
/// conversion panics on ArkUI focus status codes (`150001..=150003`, e.g.
/// when a node is not yet attached to a window tree or its window is inactive).
pub(crate) fn request_node_focus(
    node: &ohos_arkui_binding::common::node::ArkUINode,
) -> std::result::Result<(), i32> {
    unsafe extern "C" {
        fn OH_ArkUI_FocusRequest(node: *mut std::ffi::c_void) -> i32;
    }
    let raw = node.raw_handle();
    if raw.is_null() {
        return Err(-1);
    }
    // SAFETY: `raw` is a live ArkUI node handle borrowed on the UI thread.
    let status = unsafe { OH_ArkUI_FocusRequest(raw.cast()) };
    if status == 0 { Ok(()) } else { Err(status) }
}

/// Root and native dialog boundaries receive bubbling keys only from their own
/// focus subtree. ArkUI retires the handler with its node on the UI thread.
pub(crate) fn install(
    owner: &std::rc::Rc<crate::render::node::Node>,
) -> crate::render::node::Result<()> {
    owner.native.borrow().set_focusable(true)?;
    if owner.platform.get().os.is_desktop() {
        // ArkUI delegates focus requested on a container to its first focusable
        // leaf descendant (e.g. a search TextInput), while a childless Stack
        // (`FocusType::SCOPE`) cannot hold focus itself. Use an invisible
        // `FocusType::NODE` leaf (`Image` has no built-in Enter/Space/IME
        // handlers) inside `owner.native` so surface-level focus stays inside
        // this window/modal and keys bubble cleanly to `owner.native`.
        let sink = ohos_arkui_binding::component::built_in_component::Image::new()?.into_node();
        {
            use ohos_arkui_binding::{
                common::attribute::ArkUINodeAttributeNumber,
                types::{
                    advanced::LengthMetricUnit,
                    attribute::ArkUINodeAttributeType as A,
                    view::{AccessibilityMode, HitTestMode},
                },
            };
            let node = sink.borrow();
            node.set_length_metric_unit(LengthMetricUnit::Vp)?;
            node.width(1.0)?;
            node.height(1.0)?;
            node.opacity(0.0)?;
            node.set_i32_attribute(A::HitTestBehavior, HitTestMode::None.into())?;
            node.set_i32_attribute(
                A::AccessibilityMode,
                AccessibilityMode::DisabledForDescendants.into(),
            )?;
            node.set_focusable(true)?;
            let _ = node.set_default_focus(true);
            let _ = node.set_focus_box([
                ArkUINodeAttributeNumber::Float(0.0),
                ArkUINodeAttributeNumber::Float(0.0),
                ArkUINodeAttributeNumber::Uint(0),
            ]);
        }
        owner.native.borrow_mut().insert_child(sink.clone(), 0)?;
        *owner.focus_sink.borrow_mut() = Some(sink);
    }
    let weak = std::rc::Rc::downgrade(owner);
    // Use post-IME key delivery so active IMEs (including desktop candidate
    // windows that do not populate PreviewText) consume editing and navigation
    // keys while composing. Focused editors route post-IME keys before ArkUI's
    // built-in TextArea/TextInput handler via `nsh_editor_key_event`.
    owner.native.borrow_mut().on_key_event(move |event| {
        if let Some(owner) = weak.upgrade()
            && let Some(event) = event.key_event()
            && let Some(route) = owner.dispatcher.upgrade()
            && owner.host.key_event(event, &route, &owner)
        {
            event.set_consumed(true);
            event.stop_propagation(true);
        }
    });
    Ok(())
}

#[cfg(any(feature = "dev", test))]
fn test_key_up_modifiers(code: N, mut modifiers: Modifiers) -> Modifiers {
    match code {
        N::ShiftLeft | N::ShiftRight => modifiers.shift = false,
        N::CtrlLeft | N::CtrlRight => modifiers.ctrl = false,
        N::AltLeft | N::AltRight => modifiers.alt = false,
        N::MetaLeft | N::MetaRight => modifiers.cmd = false,
        _ => {}
    }
    modifiers
}

fn selection_for_window(
    selection: Option<NodeId>,
    selection_anchor: Option<NodeId>,
    in_window: impl Fn(NodeId) -> bool,
) -> (Option<NodeId>, Option<NodeId>) {
    (
        selection.filter(|&id| in_window(id)),
        selection_anchor.filter(|&id| in_window(id)),
    )
}

impl Held {
    fn sync_pressed_keys(&mut self, code: N, keys: &[i32]) {
        self.keys.retain(|(key, _)| {
            *key == code || keys.iter().any(|raw| N::try_from_raw(*raw) == Some(*key))
        });
        for raw in keys {
            if let Some(key) = N::try_from_raw(*raw)
                && key != code
                && !self.keys.iter().any(|(old, _)| *old == key)
            {
                self.keys.push((key, false));
            }
        }
        self.alt_synthesized = false;
    }
    fn sync_modifiers(&mut self, code: N, modifiers: Modifiers) {
        if matches!(code, N::AltLeft | N::AltRight) {
            self.alt_synthesized = false;
        }
        let mut sync = |left: N, right: N, active: bool| -> bool {
            if active {
                if code != left && code != right && !self.has(left, right) {
                    self.keys.push((left, false));
                    return true;
                }
            } else {
                self.keys.retain(|(held_code, _)| {
                    *held_code == code || (*held_code != left && *held_code != right)
                });
            }
            false
        };
        sync(N::CtrlLeft, N::CtrlRight, modifiers.ctrl);
        let alt_pushed = sync(N::AltLeft, N::AltRight, modifiers.alt);
        sync(N::ShiftLeft, N::ShiftRight, modifiers.shift);
        sync(N::MetaLeft, N::MetaRight, modifiers.cmd);
        if alt_pushed {
            self.alt_synthesized = true;
        } else if !modifiers.alt {
            self.alt_synthesized = false;
        }
    }
    fn modifiers(&self) -> Modifiers {
        Modifiers {
            ctrl: self.has(N::CtrlLeft, N::CtrlRight),
            alt: self.has(N::AltLeft, N::AltRight),
            shift: self.has(N::ShiftLeft, N::ShiftRight),
            cmd: self.has(N::MetaLeft, N::MetaRight),
            ..Modifiers::default()
        }
    }
    #[cfg(test)]
    fn cancel(&mut self, action: i32) -> bool {
        if action == 0 {
            self.keys.clear();
            self.last_editor_key = None;
            self.alt_armed = false;
            self.alt_synthesized = false;
            true
        } else {
            false
        }
    }
    fn track_alt_alone(&mut self, action: i32, code: N, held_before: bool) -> bool {
        let is_alt = matches!(code, N::AltLeft | N::AltRight);
        match action {
            1 => {
                if is_alt {
                    let modifiers = self.modifiers();
                    let others = modifiers.ctrl || modifiers.shift || modifiers.cmd;
                    if !held_before && !others && self.keys.is_empty() {
                        self.alt_armed = true;
                    } else if others {
                        self.alt_armed = false;
                    }
                } else {
                    self.alt_armed = false;
                }
                false
            }
            2 => {
                if is_alt {
                    let armed = std::mem::replace(&mut self.alt_armed, false);
                    let modifiers = self.modifiers();
                    let other_alt = self
                        .keys
                        .iter()
                        .any(|(k, _)| *k != code && matches!(k, N::AltLeft | N::AltRight));
                    armed && !other_alt && !modifiers.ctrl && !modifiers.shift && !modifiers.cmd
                } else {
                    false
                }
            }
            _ => {
                self.alt_armed = false;
                false
            }
        }
    }
    fn record_down(&mut self, code: N, consumed: bool) {
        if matches!(code, N::AltLeft | N::AltRight) {
            self.alt_synthesized = false;
        }
        if let Some(index) = self
            .keys
            .iter()
            .position(|(held_code, _)| *held_code == code)
        {
            self.keys[index].1 |= consumed;
        } else {
            self.keys.push((code, consumed));
        }
    }
    fn release(&mut self, code: N) -> bool {
        if matches!(code, N::AltLeft | N::AltRight) {
            self.alt_synthesized = false;
        }
        self.keys
            .iter()
            .position(|(held_code, _)| *held_code == code)
            .is_some_and(|index| self.keys.swap_remove(index).1)
    }
    #[cfg(test)]
    fn event(
        &mut self,
        action: i32,
        code: N,
        captured: bool,
        fire: impl FnOnce(Keystroke, bool) -> bool,
    ) -> bool {
        if self.cancel(action) {
            return false;
        }
        let old = self
            .keys
            .iter()
            .position(|(held_code, _)| *held_code == code);
        if action == 2 {
            return old.is_some_and(|index| self.keys.swap_remove(index).1);
        }
        if action != 1 {
            return false;
        }
        let modifiers = self.modifiers();
        let consumed = captured
            || key(code).is_some_and(|key| fire(Keystroke { key, modifiers }, old.is_some()));
        self.record_down(code, consumed);
        consumed
    }
    fn has(&self, left: N, right: N) -> bool {
        self.keys
            .iter()
            .any(|(code, _)| *code == left || *code == right)
    }
    fn has_key(&self, target: N) -> bool {
        self.keys.iter().any(|(code, _)| *code == target)
    }
}
fn logical_key(
    code: N,
    unicode: u32,
    shift: bool,
    caps_lock: Option<bool>,
    key_text: &str,
) -> String {
    let named = match code {
        N::Sysrq => "PrintScreen",
        N::ShiftLeft | N::ShiftRight => "Shift",
        N::AltLeft | N::AltRight => "Alt",
        N::CtrlLeft | N::CtrlRight => "Control",
        N::MetaLeft | N::MetaRight => "Meta",
        N::DpadLeft => "ArrowLeft",
        N::DpadRight => "ArrowRight",
        N::DpadDown => "ArrowDown",
        N::DpadUp => "ArrowUp",
        N::MoveHome => "Home",
        N::MoveEnd => "End",
        N::Del => "Backspace",
        N::ForwardDel => "Delete",
        N::Enter | N::NumpadEnter => "Enter",
        N::Escape => "Escape",
        N::Tab => "Tab",
        N::Space => " ",
        N::PageUp => "PageUp",
        N::PageDown => "PageDown",
        N::Insert => "Insert",
        N::Menu => "ContextMenu",
        _ => "",
    };
    if !named.is_empty() {
        return named.to_owned();
    }
    let mapped = key(code);
    if let Some(ch) = char::from_u32(unicode).filter(|ch| !ch.is_control()) {
        let ch = match mapped {
            Some(Key::Char(base))
                if base.is_ascii_alphabetic() && ch.eq_ignore_ascii_case(&base) =>
            {
                if let Some(caps_lock) = caps_lock {
                    if shift ^ caps_lock {
                        base.to_ascii_uppercase()
                    } else {
                        base.to_ascii_lowercase()
                    }
                } else {
                    // When Caps Lock state is unavailable, preserve the OS-produced
                    // character case rather than forcing lowercase.
                    ch
                }
            }
            _ => ch,
        };
        return ch.to_string();
    }
    let uppercase = shift ^ caps_lock.unwrap_or(false);
    if let Some(mapped) = mapped {
        match mapped {
            Key::Char(ch) => {
                let ch = if ch.is_ascii_alphabetic() {
                    if uppercase {
                        ch.to_ascii_uppercase()
                    } else {
                        ch.to_ascii_lowercase()
                    }
                } else {
                    ch
                };
                return ch.to_string();
            }
            Key::F(n) => return format!("F{n}"),
            _ => {}
        }
    }
    if key_text.is_empty() || key_text.starts_with("KEYCODE_") {
        "Unidentified".into()
    } else {
        key_text.to_owned()
    }
}

fn physical_code(code: N) -> &'static str {
    match code {
        N::A => "KeyA",
        N::B => "KeyB",
        N::C => "KeyC",
        N::D => "KeyD",
        N::E => "KeyE",
        N::F => "KeyF",
        N::G => "KeyG",
        N::H => "KeyH",
        N::I => "KeyI",
        N::J => "KeyJ",
        N::K => "KeyK",
        N::L => "KeyL",
        N::M => "KeyM",
        N::N => "KeyN",
        N::O => "KeyO",
        N::P => "KeyP",
        N::Q => "KeyQ",
        N::R => "KeyR",
        N::S => "KeyS",
        N::T => "KeyT",
        N::U => "KeyU",
        N::V => "KeyV",
        N::W => "KeyW",
        N::X => "KeyX",
        N::Y => "KeyY",
        N::Z => "KeyZ",
        N::Digit0 => "Digit0",
        N::Digit1 => "Digit1",
        N::Digit2 => "Digit2",
        N::Digit3 => "Digit3",
        N::Digit4 => "Digit4",
        N::Digit5 => "Digit5",
        N::Digit6 => "Digit6",
        N::Digit7 => "Digit7",
        N::Digit8 => "Digit8",
        N::Digit9 => "Digit9",
        N::F1 => "F1",
        N::F2 => "F2",
        N::F3 => "F3",
        N::F4 => "F4",
        N::F5 => "F5",
        N::F6 => "F6",
        N::F7 => "F7",
        N::F8 => "F8",
        N::F9 => "F9",
        N::F10 => "F10",
        N::F11 => "F11",
        N::F12 => "F12",
        N::Numpad0 => "Numpad0",
        N::Numpad1 => "Numpad1",
        N::Numpad2 => "Numpad2",
        N::Numpad3 => "Numpad3",
        N::Numpad4 => "Numpad4",
        N::Numpad5 => "Numpad5",
        N::Numpad6 => "Numpad6",
        N::Numpad7 => "Numpad7",
        N::Numpad8 => "Numpad8",
        N::Numpad9 => "Numpad9",
        N::NumpadDivide => "NumpadDivide",
        N::NumpadMultiply => "NumpadMultiply",
        N::NumpadSubtract => "NumpadSubtract",
        N::NumpadAdd => "NumpadAdd",
        N::NumpadDot => "NumpadDecimal",
        N::NumpadComma => "NumpadComma",
        N::NumpadEnter => "NumpadEnter",
        N::NumpadEquals => "NumpadEqual",
        N::NumpadLeftParen => "NumpadParenLeft",
        N::NumpadRightParen => "NumpadParenRight",
        N::ShiftLeft => "ShiftLeft",
        N::ShiftRight => "ShiftRight",
        N::CtrlLeft => "ControlLeft",
        N::CtrlRight => "ControlRight",
        N::AltLeft => "AltLeft",
        N::AltRight => "AltRight",
        N::MetaLeft => "MetaLeft",
        N::MetaRight => "MetaRight",
        N::CapsLock => "CapsLock",
        N::NumLock => "NumLock",
        N::Sysrq => "PrintScreen",
        N::ScrollLock => "ScrollLock",
        N::Enter => "Enter",
        N::Escape => "Escape",
        N::Tab => "Tab",
        N::Space => "Space",
        N::Del => "Backspace",
        N::ForwardDel => "Delete",
        N::Insert => "Insert",
        N::DpadUp => "ArrowUp",
        N::DpadDown => "ArrowDown",
        N::DpadLeft => "ArrowLeft",
        N::DpadRight => "ArrowRight",
        N::MoveHome => "Home",
        N::MoveEnd => "End",
        N::PageUp => "PageUp",
        N::PageDown => "PageDown",
        N::Menu => "ContextMenu",
        N::Comma => "Comma",
        N::Period => "Period",
        N::Grave => "Backquote",
        N::Minus => "Minus",
        N::Equals => "Equal",
        N::LeftBracket => "BracketLeft",
        N::RightBracket => "BracketRight",
        N::Backslash => "Backslash",
        N::Semicolon => "Semicolon",
        N::Apostrophe => "Quote",
        N::Slash => "Slash",
        _ => "",
    }
}

fn key(code: N) -> Option<Key> {
    use Key as K;
    Some(match code {
        N::A => K::Char('a'),
        N::B => K::Char('b'),
        N::C => K::Char('c'),
        N::D => K::Char('d'),
        N::E => K::Char('e'),
        N::F => K::Char('f'),
        N::G => K::Char('g'),
        N::H => K::Char('h'),
        N::I => K::Char('i'),
        N::J => K::Char('j'),
        N::K => K::Char('k'),
        N::L => K::Char('l'),
        N::M => K::Char('m'),
        N::N => K::Char('n'),
        N::O => K::Char('o'),
        N::P => K::Char('p'),
        N::Q => K::Char('q'),
        N::R => K::Char('r'),
        N::S => K::Char('s'),
        N::T => K::Char('t'),
        N::U => K::Char('u'),
        N::V => K::Char('v'),
        N::W => K::Char('w'),
        N::X => K::Char('x'),
        N::Y => K::Char('y'),
        N::Z => K::Char('z'),
        N::Digit0 | N::Numpad0 => K::Char('0'),
        N::Digit1 | N::Numpad1 => K::Char('1'),
        N::Digit2 | N::Numpad2 => K::Char('2'),
        N::Digit3 | N::Numpad3 => K::Char('3'),
        N::Digit4 | N::Numpad4 => K::Char('4'),
        N::Digit5 | N::Numpad5 => K::Char('5'),
        N::Digit6 | N::Numpad6 => K::Char('6'),
        N::Digit7 | N::Numpad7 => K::Char('7'),
        N::Digit8 | N::Numpad8 => K::Char('8'),
        N::Digit9 | N::Numpad9 => K::Char('9'),
        N::F1 => K::F(1),
        N::F2 => K::F(2),
        N::F3 => K::F(3),
        N::F4 => K::F(4),
        N::F5 => K::F(5),
        N::F6 => K::F(6),
        N::F7 => K::F(7),
        N::F8 => K::F(8),
        N::F9 => K::F(9),
        N::F10 => K::F(10),
        N::F11 => K::F(11),
        N::F12 => K::F(12),
        N::Enter | N::NumpadEnter => K::Enter,
        N::Escape => K::Escape,
        N::Tab => K::Tab,
        N::Space => K::Char(' '),
        N::Del => K::Backspace,
        N::ForwardDel => K::Delete,
        N::Insert => K::Insert,
        N::DpadUp => K::Up,
        N::DpadDown => K::Down,
        N::DpadLeft => K::Left,
        N::DpadRight => K::Right,
        N::MoveHome => K::Home,
        N::MoveEnd => K::End,
        N::PageUp => K::PageUp,
        N::PageDown => K::PageDown,
        N::Comma | N::NumpadComma => K::Char(','),
        N::Period | N::NumpadDot => K::Char('.'),
        N::Grave => K::Char('`'),
        N::Minus | N::NumpadSubtract => K::Char('-'),
        N::Equals | N::NumpadEquals => K::Char('='),
        N::NumpadAdd => K::Char('+'),
        N::NumpadMultiply => K::Char('*'),
        N::NumpadDivide => K::Char('/'),
        N::NumpadLeftParen => K::Char('('),
        N::NumpadRightParen => K::Char(')'),
        N::LeftBracket => K::Char('['),
        N::RightBracket => K::Char(']'),
        N::Backslash => K::Char('\\'),
        N::Semicolon => K::Char(';'),
        N::Apostrophe => K::Char('\''),
        N::Slash => K::Char('/'),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeat_and_consumed_release_survive_callback_borrowing() {
        let mut held = Held::default();
        assert!(held.event(1, N::A, false, |_, repeat| {
            assert!(!repeat);
            true
        }));
        assert!(!held.event(1, N::A, false, |_, repeat| {
            assert!(repeat);
            false
        }));
        assert!(held.event(2, N::A, false, |_, _| panic!("up must not dispatch")));
        assert!(!held.event(2, N::A, false, |_, _| false));
    }
    #[test]
    fn captured_key_down_consumes_matching_release() {
        let mut held = Held::default();
        assert!(held.event(1, N::Enter, true, |_, _| panic!(
            "captured key must not run shortcut callback"
        )));
        assert!(held.event(2, N::Enter, false, |_, _| false));
        assert!(!held.event(2, N::Enter, false, |_, _| false));
    }
    #[test]
    fn right_modifier_release_clears_externally_synced_left_modifier() {
        let mut held = Held::default();
        held.sync_modifiers(
            N::A,
            Modifiers {
                shift: true,
                ..Modifiers::default()
            },
        );
        assert!(held.modifiers().shift);
        held.sync_modifiers(N::ShiftRight, Modifiers::default());
        assert!(!held.modifiers().shift);
    }
    #[test]
    fn cancellation_does_not_require_a_decodable_key_code() {
        let mut held = Held::default();
        held.event(1, N::CtrlLeft, false, |_, _| false);
        assert!(held.cancel(0));
        assert!(held.keys.is_empty());
    }
    #[test]
    fn modifier_state_and_cancel_are_native_only() {
        let mut held = Held::default();
        held.event(1, N::CtrlLeft, false, |_, _| false);
        held.event(1, N::C, false, |stroke, _| {
            assert!(stroke.modifiers.ctrl);
            false
        });
        held.event(0, N::C, false, |_, _| false);
        held.event(1, N::C, false, |stroke, _| {
            assert!(!stroke.modifiers.ctrl);
            false
        });
    }
    #[test]
    fn physical_codes_and_numpad_keys_follow_dom_spellings() {
        assert_eq!(physical_code(N::A), "KeyA");
        assert_eq!(physical_code(N::Digit7), "Digit7");
        assert_eq!(physical_code(N::NumpadEnter), "NumpadEnter");
        assert_eq!(physical_code(N::NumpadDot), "NumpadDecimal");
        assert_eq!(physical_code(N::CtrlLeft), "ControlLeft");
        assert_eq!(physical_code(N::DpadLeft), "ArrowLeft");
        assert_eq!(physical_code(N::Unknown), "");
        assert_eq!(key(N::Numpad5), Some(Key::Char('5')));
        assert_eq!(key(N::NumpadAdd), Some(Key::Char('+')));
        assert_eq!(key(N::NumpadDivide), Some(Key::Char('/')));
        assert_eq!(
            logical_key(N::Numpad3, 0, false, Some(false), "KEYCODE_NUMPAD_3"),
            "3"
        );
    }

    #[test]
    fn logical_key_maps_space_and_letters_when_unicode_is_zero() {
        assert_eq!(
            logical_key(N::Space, 0, true, Some(false), "KEYCODE_SPACE"),
            " "
        );
        assert_eq!(logical_key(N::A, 0, false, Some(false), "KEYCODE_A"), "a");
        assert_eq!(logical_key(N::A, 0, true, Some(false), "KEYCODE_A"), "A");
        assert_eq!(
            logical_key(N::A, 'A' as u32, false, Some(false), "KEYCODE_A"),
            "a"
        );
        assert_eq!(
            logical_key(N::A, 'A' as u32, false, Some(true), "KEYCODE_A"),
            "A"
        );
        assert_eq!(
            logical_key(N::A, 'A' as u32, true, Some(true), "KEYCODE_A"),
            "a"
        );
        // When Caps Lock state is unavailable, preserve the OS-produced case.
        assert_eq!(logical_key(N::A, 'A' as u32, false, None, "KEYCODE_A"), "A");
        assert_eq!(logical_key(N::A, 'a' as u32, true, None, "KEYCODE_A"), "a");
        assert_eq!(
            logical_key(N::F5, 0, false, Some(false), "KEYCODE_F5"),
            "F5"
        );
        assert_eq!(
            logical_key(N::A, 'ä' as u32, false, Some(false), "KEYCODE_A"),
            "ä"
        );
        assert_eq!(
            logical_key(N::NumpadEnter, 0, false, Some(false), ""),
            "Enter"
        );
    }
    #[test]
    fn walk_keyboard_ancestors_follows_override_and_breaks_cycles() {
        // Portal node 5 mounts under root 1, but its logical key_parent is 3 -> 2 -> 1.
        let mut visited = Vec::new();
        walk_keyboard_ancestors(
            5u32,
            |&id| match id {
                5 => Some(3),
                3 => Some(2),
                2 => Some(1),
                _ => None,
            },
            |&id| {
                visited.push(id);
                false
            },
        );
        assert_eq!(visited, vec![5, 3, 2, 1]);

        // Cycle terminates cleanly at the 1024-step bound.
        let mut count = 0usize;
        let hit = walk_keyboard_ancestors(
            1u32,
            |&id| Some(if id == 1 { 2 } else { 1 }),
            |_| {
                count += 1;
                false
            },
        );
        assert_eq!(hit, None);
        assert_eq!(count, 1024);
    }
    #[test]
    fn key_focus_controls_and_covered_modals_match_core_rules() {
        use nsh_core::keymap::{KeyBinding, KeyFocus, KeyMatch, When};
        let enter = Keystroke {
            key: Key::Enter,
            modifiers: Modifiers::default(),
        };
        let table = Keymap::new(vec![
            KeyBinding::new(1, enter, When::NotEditing, false),
            KeyBinding::new(2, enter, When::NotEditing, false).focus_keys(true),
        ]);
        // Focused pressable control: its own `for_focus` binding wins; non-focus bindings give way.
        let mut control = KeyFocus::default();
        control.control = true;
        assert_eq!(
            table.find_with(nsh_core::ROOT_ID, enter, control, false),
            KeyMatch::Fire(2)
        );
        // Same control covered by a newer modal: `for_focus` is ignored, dialog binding wins.
        let mut covered = KeyFocus::default();
        covered.covered = true;
        assert_eq!(
            table.find_with(nsh_core::ROOT_ID, enter, covered, false),
            KeyMatch::Fire(1)
        );
        // Native editor: `When::NotEditing` is skipped so editor handles Enter natively.
        let mut editing = KeyFocus::default();
        editing.editing = true;
        assert_eq!(
            table.find_with(nsh_core::ROOT_ID, enter, editing, false),
            KeyMatch::None
        );
    }
    #[test]
    fn sync_modifiers_tracks_external_state_without_overwriting_active_modifier() {
        let mut held = Held::default();
        held.sync_modifiers(
            N::B,
            Modifiers {
                ctrl: true,
                shift: true,
                ..Modifiers::default()
            },
        );
        assert!(held.modifiers().ctrl);
        assert!(held.modifiers().shift);
        assert!(!held.modifiers().alt);
        // Pressing Ctrl itself must not pre-populate Ctrl before held.event checks repeat.
        let mut fresh = Held::default();
        fresh.sync_modifiers(
            N::CtrlLeft,
            Modifiers {
                ctrl: true,
                ..Modifiers::default()
            },
        );
        assert!(!fresh.modifiers().ctrl);
    }
    #[test]
    fn keymap_window_maps_root_to_hosted_main_window_only() {
        let mut snapshot = Snapshot::default();
        assert_eq!(snapshot.keymap_window(nsh_core::ROOT_ID), nsh_core::ROOT_ID);
        assert_eq!(snapshot.keymap_window(42), 42);
        snapshot.hosted_main_window = Some(7);
        assert_eq!(snapshot.keymap_window(nsh_core::ROOT_ID), 7);
        assert_eq!(snapshot.keymap_window(42), 42);
    }
    #[test]
    fn test_key_stroke_preserves_held_modifiers_on_key_up() {
        let code = N::try_from_raw(2017).unwrap();
        assert_eq!(code, N::A);
        let modifiers = Modifiers {
            shift: true,
            ..Modifiers::default()
        };
        let up_modifiers = test_key_up_modifiers(code, modifiers);
        assert!(up_modifiers.shift);

        let mut held = Held::default();
        // Synthetic KeyDown (action 1) for 'A' while Shift is held.
        held.sync_modifiers(code, modifiers);
        assert!(held.modifiers().shift);
        held.record_down(code, false);
        // Synthetic KeyUp (action 2) for 'A' preserves Shift before keyboard.up("shift").
        held.sync_modifiers(code, up_modifiers);
        assert!(held.modifiers().shift);
        assert!(!held.release(code));
        // Synthetic cleanup after the stroke leaves no stuck Shift in Held.
        held.sync_modifiers(N::Unknown, Modifiers::default());
        assert!(!held.modifiers().shift);

        // Releasing a modifier key itself clears only its own bit, keeping other held modifiers.
        let all = Modifiers {
            ctrl: true,
            alt: true,
            shift: true,
            cmd: true,
            ..Modifiers::default()
        };
        assert_eq!(
            test_key_up_modifiers(N::ShiftLeft, all),
            Modifiers {
                shift: false,
                ..all
            }
        );
        assert_eq!(
            test_key_up_modifiers(N::CtrlRight, all),
            Modifiers { ctrl: false, ..all }
        );
        assert_eq!(
            test_key_up_modifiers(N::AltLeft, all),
            Modifiers { alt: false, ..all }
        );
        assert_eq!(
            test_key_up_modifiers(N::MetaRight, all),
            Modifiers { cmd: false, ..all }
        );
    }

    #[test]
    fn selection_commands_and_scroll_gating_are_scoped_to_active_window() {
        // Window A owns selection 10 and collapsed anchor 11; Window B must see neither.
        let win_a = |id: NodeId| matches!(id, 10 | 11);
        let win_b = |id: NodeId| matches!(id, 20 | 21);

        assert_eq!(
            selection_for_window(Some(10), Some(11), win_a),
            (Some(10), Some(11))
        );
        assert_eq!(
            selection_for_window(Some(10), Some(11), win_b),
            (None, None)
        );
        assert_eq!(selection_for_window(None, Some(11), win_b), (None, None));
        assert_eq!(
            selection_for_window(Some(20), Some(11), win_b),
            (Some(20), None)
        );
    }

    #[test]
    fn native_editor_altgr_across_focus_entry_distinguishes_altgr_from_left_alt() {
        let mut held = Held::default();
        // Focus enters `<TextInput>` while AltRight was already held in the OS:
        // editor_event only reports `alt: true`, synthesizing AltLeft with alt_synthesized=true.
        held.sync_modifiers(
            N::Q,
            Modifiers {
                alt: true,
                ..Modifiers::default()
            },
        );
        assert!(held.alt_synthesized);
        let mods = held.modifiers();
        assert!(crate::input::intercept::resolve_alt_graph(
            key(N::Q),
            '@' as u32,
            Some("KEYCODE_Q"),
            mods,
            held.has_key(N::AltRight) || held.alt_synthesized,
        ));
        // AltLeft+Q reporting 'Q'/'q'/0 still keeps alt_graph = false.
        assert!(!crate::input::intercept::resolve_alt_graph(
            key(N::Q),
            'Q' as u32,
            Some("KEYCODE_Q"),
            mods,
            held.has_key(N::AltRight) || held.alt_synthesized,
        ));
        assert!(!crate::input::intercept::resolve_alt_graph(
            key(N::Q),
            0,
            Some("KEYCODE_Q"),
            mods,
            held.has_key(N::AltRight) || held.alt_synthesized,
        ));

        // Paired root key_event dedup updates held keys from pressed_keys and clears alt_synthesized.
        held.sync_pressed_keys(N::Q, &[i32::from(N::AltRight), i32::from(N::Q)]);
        assert!(!held.alt_synthesized);
        assert!(held.has_key(N::AltRight));
        assert!(!held.has_key(N::AltLeft));

        // Real AltLeft key press clears alt_synthesized so AltLeft+Q never impersonates AltGr.
        held.sync_pressed_keys(N::Q, &[i32::from(N::AltLeft), i32::from(N::Q)]);
        assert!(!held.alt_synthesized);
        assert!(!held.has_key(N::AltRight));
        assert!(!crate::input::intercept::resolve_alt_graph(
            key(N::Q),
            '@' as u32,
            Some("KEYCODE_Q"),
            held.modifiers(),
            held.has_key(N::AltRight) || held.alt_synthesized,
        ));

        // Releasing Alt clears alt_synthesized.
        let mut held2 = Held::default();
        held2.sync_modifiers(
            N::Q,
            Modifiers {
                alt: true,
                ..Modifiers::default()
            },
        );
        assert!(held2.alt_synthesized);
        held2.sync_modifiers(N::Q, Modifiers::default());
        assert!(!held2.alt_synthesized);
    }
}
