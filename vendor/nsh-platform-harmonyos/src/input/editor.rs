//! ArkTS-owned API-20 editors; native edit counts reject stale controlled values.
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

use nsh_core::{
    EventKind, EventPayload, InputConfig, KeyboardType, PayloadValue, ReturnKeyType,
    SubmitBehavior, TextAlign,
};
use ohos_arkui_binding::{
    api::node_custom_event::NodeCustomEvent, component::attribute::ArkUICommonAttribute,
    types::view::HitTestMode,
};

pub(crate) use crate::interop::sdk::EditorEvent;
use crate::{
    input::editor_state::{self, State},
    interop::{
        attachment::NativeAttachment,
        sdk::{EditorAccessibility, EditorCommand, EditorRoute, EditorSettings},
    },
    render::{
        geometry::Rect,
        node::{Error, Node, Result, callback},
    },
    text::typography::argb,
};

pub(crate) struct Input {
    owner: Weak<Node>,
    target: RefCell<Option<NativeAttachment>>,
    route: RefCell<Option<EditorRoute>>,
    weak: Weak<Self>,
    config: RefCell<InputConfig>,
    state: RefCell<State>,
    content: Cell<Rect>,
    closed: Cell<bool>,
    hit_test: Cell<u32>,
}
impl Input {
    #[cfg(feature = "dev")]
    pub(crate) fn test_text(&self) -> String {
        self.state.borrow().text.clone()
    }
    #[cfg(any(feature = "dev", feature = "api-23"))]
    pub(crate) fn is_focused(&self) -> bool {
        self.state.borrow().is_focused()
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_type(&self, text: &str) {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(target_id) = self.target_id()
        {
            owner.editor_command(EditorCommand {
                target_id,
                kind: "type".into(),
                text: Some(text.to_owned()),
                ..Default::default()
            });
        }
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_compose(&self, text: &str) {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(target_id) = self.target_id()
        {
            owner.editor_command(EditorCommand {
                target_id,
                kind: "compose".into(),
                text: Some(text.to_owned()),
                ..Default::default()
            });
        }
    }
    pub(crate) fn passes_key(&self, stroke: Option<&nsh_core::keymap::Keystroke>) -> bool {
        let config = self.config.borrow();
        nsh_core::keyboard::input_passes_key(
            stroke,
            config.multiline && !config.secure,
            self.is_composing(),
        )
    }
    pub(crate) fn is_composing(&self) -> bool {
        self.state.borrow().is_composing()
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_key(&self, kind: &str) {
        if kind == "return" && self.is_composing() {
            return;
        }
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(route) = owner.dispatcher.upgrade()
        {
            use nsh_core::keymap::{Key, Keystroke, Modifiers};
            let stroke = match kind {
                "return" => Some(Keystroke {
                    key: Key::Enter,
                    modifiers: Modifiers::default(),
                }),
                "backspace" => Some(Keystroke {
                    key: Key::Backspace,
                    modifiers: Modifiers::default(),
                }),
                "select-all" => Some(Keystroke {
                    key: Key::Char('a'),
                    modifiers: Modifiers {
                        ctrl: true,
                        ..Modifiers::default()
                    },
                }),
                _ => None,
            };
            if let Some(stroke) = stroke {
                let matched = {
                    let snapshot = route.keyboard.lock().unwrap();
                    snapshot.map.find_in(
                        snapshot.keymap_window(owner.key_window_id()),
                        stroke,
                        true,
                        false,
                    )
                };
                if let Some(id) = matched.fired() {
                    route.send(crate::app::runtime::Message::HostEvent(
                        EventKind::KeyCommand,
                        EventPayload::Value(PayloadValue::Number(id as f64)),
                    ));
                }
                if matched.consumed() {
                    return;
                }
            }
        }
        let command =
            if kind == "return" && self.config.borrow().submit() == SubmitBehavior::Newline {
                "return-newline"
            } else {
                kind
            };
        self.command(command, 0, 0);
    }
    /// Delivers a hardware key stroke that was not consumed by keymaps or shortcuts
    /// to this focused native input during `nsh test`.
    #[cfg(feature = "dev")]
    pub(crate) fn test_key_unconsumed(
        &self,
        key_code: u32,
        ctrl: bool,
        alt: bool,
        shift: bool,
        cmd: bool,
    ) {
        if self.closed.get() {
            return;
        }
        if ctrl && !alt && !cmd {
            match (key_code, shift) {
                (2017, false) => self.command("select-all", 0, 0),
                (2019, false) => self.command("copy", 0, 0),
                (2038, false) => {
                    let _ = self.paste_from_clipboard_for_test();
                }
                (2040, false) => self.command("cut", 0, 0),
                (2041, false) => self.command("redo", 0, 0),
                (2042, false) => self.command("undo", 0, 0),
                (2042, true) => self.command("redo", 0, 0),
                _ => {}
            }
            return;
        }
        if ctrl || alt || cmd {
            return;
        }
        match key_code {
            2054 | 2119 => {
                if self.is_composing() {
                    return;
                }
                let newline = (shift && self.config.borrow().multiline)
                    || self.config.borrow().submit() == SubmitBehavior::Newline;
                self.command(if newline { "return-newline" } else { "return" }, 0, 0);
            }
            2055 => self.command("backspace", 0, 0),
            code => {
                if let Some(ch) = printable_key_char(code, shift) {
                    self.test_type(&ch.to_string());
                }
            }
        }
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_paste(&self, content: nsh_core::PasteEvent) -> Result<()> {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get()) {
            let text = content.text.clone();
            let report_only =
                self.config.borrow().paste_behavior == nsh_core::PasteBehavior::Report;
            owner.emit(EventKind::Paste, EventPayload::Paste(Box::new(content)));
            if !report_only && self.config.borrow().editable && !text.is_empty() {
                self.insert_text(text)?;
            }
        }
        Ok(())
    }
    pub(crate) fn new(owner: Weak<Node>) -> Result<Rc<Self>> {
        let node = owner.upgrade().ok_or(Error::InvalidNode(0))?;
        let target = NativeAttachment::new(&node.native)?;
        let input = Rc::new_cyclic(|weak| Self {
            owner,
            target: RefCell::new(Some(target)),
            route: RefCell::default(),
            weak: weak.clone(),
            config: RefCell::new(InputConfig::default()),
            state: RefCell::default(),
            content: Cell::new(Rect::default()),
            closed: Cell::new(false),
            hit_test: Cell::new(i32::from(HitTestMode::Default) as u32),
        });
        input.listen();
        Ok(input)
    }
    pub(crate) fn is_editable(&self) -> bool {
        !self.closed.get() && self.config.borrow().editable
    }

    fn target_id(&self) -> Option<u32> {
        self.target.borrow().as_ref().map(NativeAttachment::id)
    }
    fn with_child<T>(
        &self,
        f: impl FnOnce(&ohos_arkui_binding::common::node::ArkUINode) -> T,
    ) -> Result<Option<T>> {
        if self.route.borrow().is_none()
            || !self
                .owner
                .upgrade()
                .is_some_and(|owner| owner.host.check().is_ok())
        {
            return Ok(None);
        }
        self.target
            .borrow()
            .as_ref()
            .map_or(Ok(None), |target| Ok(target.with_child(f)?))
    }
    fn listen(&self) {
        *self.route.borrow_mut() = self
            .target_id()
            .map(|id| EditorRoute::new(id, self.weak.clone()));
    }
    pub(crate) fn native_event(
        &self,
        mut event: EditorEvent,
        pasted_files: editor_state::PastedFilesPayload,
    ) -> Result<u32> {
        if self.closed.get() {
            return Ok(self.state.borrow().count);
        }
        if event.kind == "change" {
            if !self.config.borrow().editable {
                return Ok(self.state.borrow().count);
            }
            let changed = self.state.borrow_mut().changed(event.text.clone());
            let Some(count) = changed else {
                return Ok(self.state.borrow().count);
            };
            event.count = count;
        }
        self.event(event, pasted_files)?;
        Ok(self.state.borrow().count)
    }
    pub(crate) fn native_key_event(&self, event: crate::interop::sdk::EditorKeyEvent) -> bool {
        if self.closed.get() {
            return false;
        }
        let Some(owner) = self.owner.upgrade() else {
            return false;
        };
        let Some(route) = owner.dispatcher.upgrade() else {
            return false;
        };
        let surface = owner.key_surface_root();
        owner.host.editor_key_event(&event, &route, &surface)
    }
    pub(crate) fn paste_edit_gen(&self) -> u64 {
        self.state.borrow().edit_gen
    }
    pub(crate) fn plan_insert(
        &self,
        current: &str,
        start: u32,
        end: u32,
        inserted: &str,
        normalize_paste: bool,
    ) -> editor_state::PlannedEdit {
        let config = self.config.borrow();
        let multiline = config.multiline && !config.secure;
        let digits_only = config.keyboard == KeyboardType::Number;
        editor_state::plan_insert(
            current,
            start,
            end,
            inserted,
            config.max_length,
            multiline,
            normalize_paste,
            digits_only,
        )
    }
    pub(crate) fn plan_replace(
        &self,
        previous: &str,
        candidate: &str,
    ) -> editor_state::PlannedEdit {
        let config = self.config.borrow();
        let multiline = config.multiline && !config.secure;
        let digits_only = config.keyboard == KeyboardType::Number;
        editor_state::plan_replace(
            previous,
            candidate,
            config.max_length,
            multiline,
            digits_only,
        )
    }
    pub(crate) fn is_ime_cursor_sink(&self) -> bool {
        let config = self.config.borrow();
        !config.secure
            && config.paste_behavior == nsh_core::PasteBehavior::Report
            && self.hit_test.get() == i32::from(HitTestMode::None) as u32
            && config.caret_hidden
            && argb(config.style.color) == 0
    }
    pub(crate) fn select_all(&self) -> Result<()> {
        self.command("select-all", 0, 0);
        Ok(())
    }
    pub(crate) fn menu_action(&self, action: &str) {
        self.command(action, 0, 0);
    }
    pub(crate) fn frame_moved(&self) {
        if !self.closed.get() && self.state.borrow().is_focused() && self.is_ime_cursor_sink() {
            self.command("cursor", 0, 0);
        }
    }
    pub(crate) fn paste_from_clipboard(&self) -> Result<()> {
        let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get()) else {
            return Ok(());
        };
        let config = self.config.borrow();
        owner.host.system.paste_to_input(
            &owner.host,
            owner.dispatcher.clone(),
            owner.id,
            config.paste_behavior == nsh_core::PasteBehavior::Report,
            config.paste_max_size,
            self.paste_edit_gen(),
        )?;
        Ok(())
    }
    #[cfg(feature = "dev")]
    pub(crate) fn paste_from_clipboard_for_test(&self) -> Result<()> {
        let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get()) else {
            return Ok(());
        };
        let config = self.config.borrow();
        owner.host.system.paste_to_input_for_test(
            &owner.host,
            owner.dispatcher.clone(),
            owner.id,
            config.paste_behavior == nsh_core::PasteBehavior::Report,
            config.paste_max_size,
            self.paste_edit_gen(),
        )?;
        Ok(())
    }
    fn event(
        &self,
        event: EditorEvent,
        mut pasted_files: editor_state::PastedFilesPayload,
    ) -> Result<()> {
        let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get()) else {
            return Ok(());
        };
        owner.invalidate_composites();
        match event.kind.as_str() {
            "paste" => owner.emit(
                EventKind::Paste,
                EventPayload::Paste(Box::new(build_paste_event(
                    event.text,
                    event.html,
                    event.files,
                    pasted_files.take(),
                    event.image,
                    event
                        .image_too_large
                        .filter(|v| v.is_finite() && *v > 0.0)
                        .map(|v| v.round() as u64),
                    self.config.borrow().paste_max_size,
                ))),
            ),
            "edit-action" => {
                if event.text == "paste" {
                    self.paste_from_clipboard()?;
                } else {
                    owner.emit(
                        EventKind::EditAction,
                        EventPayload::Map(vec![("action", PayloadValue::Str(event.text))]),
                    );
                }
            }
            "caret" => {
                let content = self.content.get();
                owner.emit(
                    EventKind::CaretMove,
                    EventPayload::caret(nsh_core::Bounds::new(
                        nsh_core::Point::new(
                            nsh_core::Points(content.x + event.x as f32),
                            nsh_core::Points(content.y + event.y as f32),
                        ),
                        nsh_core::Size::new(
                            nsh_core::Points(event.width as f32),
                            nsh_core::Points(event.height as f32),
                        ),
                    )),
                );
            }
            "composition" => {
                let composing = !event.text.is_empty();
                if let Some(route) = owner.dispatcher.upgrade() {
                    route
                        .keyboard
                        .lock()
                        .unwrap()
                        .set_native_composing(owner.id, composing);
                }
                if !self.is_ime_cursor_sink() {
                    let shown = composing.then(|| {
                        let base = &self.state.borrow().text;
                        let at = nsh_core::text_edit::utf16_to_byte(base, event.start);
                        let mut full = String::with_capacity(base.len() + event.text.len());
                        full.push_str(&base[..at]);
                        full.push_str(&event.text);
                        full.push_str(&base[at..]);
                        full
                    });
                    owner.control.input_composing(owner.id, shown);
                }
                owner.emit(
                    EventKind::CompositionChange,
                    EventPayload::Map(vec![
                        ("composing", PayloadValue::Bool(composing)),
                        ("text", PayloadValue::Str(event.text)),
                        ("start", PayloadValue::Number(event.start as f64)),
                        ("end", PayloadValue::Number(event.end as f64)),
                    ]),
                );
                if self.state.borrow_mut().composition(composing) {
                    self.update();
                }
            }
            "scroll" => {
                if self.config.borrow().report_scroll {
                    let content = self.content.get();
                    owner.control.input_scroll(
                        owner.id,
                        nsh_core::Point::new(
                            nsh_core::Points(event.x as f32),
                            nsh_core::Points(event.y as f32),
                        ),
                        nsh_core::Size::new(
                            nsh_core::Points(event.width as f32),
                            nsh_core::Points(event.height as f32),
                        ),
                        nsh_core::Size::new(
                            nsh_core::Points(content.width),
                            nsh_core::Points(content.height),
                        ),
                    );
                }
            }
            "change" => {
                {
                    let mut state = self.state.borrow_mut();
                    state.text = event.text.clone();
                    state.count = event.count;
                }
                owner.emit(
                    EventKind::ChangeText,
                    EventPayload::Text {
                        text: event.text,
                        count: event.count,
                    },
                );
            }
            "focus" => {
                if !self.state.borrow_mut().focus(true) {
                    return Ok(());
                }
                owner.clear_visible_text_selection()?;
                owner.emit(EventKind::Focus, EventPayload::None);
            }
            "press" => {
                owner
                    .control
                    .set_input_modality(nsh_core::platform::InputModality::Pointer);
                if owner.interaction.mask().contains(EventKind::Press) {
                    let content = self.content.get();
                    owner.press(
                        EventKind::Press,
                        content.x + event.x as f32,
                        content.y + event.y as f32,
                    );
                }
            }
            "blur" => {
                let had_composing = if let Some(route) = owner.dispatcher.upgrade() {
                    let mut keyboard = route.keyboard.lock().unwrap();
                    keyboard.custom_ime_attach_failed = None;
                    keyboard.set_native_composing(owner.id, false)
                } else {
                    false
                };
                if had_composing {
                    owner.control.input_composing(owner.id, None);
                    owner.emit(
                        EventKind::CompositionChange,
                        EventPayload::Map(vec![
                            ("composing", PayloadValue::Bool(false)),
                            ("text", PayloadValue::Str(String::new())),
                            ("start", PayloadValue::Number(0.0)),
                            ("end", PayloadValue::Number(0.0)),
                        ]),
                    );
                }
                if self.state.borrow_mut().composition(false) {
                    self.update();
                }
                if self.state.borrow_mut().focus(false) {
                    owner.emit(EventKind::Blur, EventPayload::None);
                }
            }
            "submit" => {
                if self.config.borrow().submit() != SubmitBehavior::Newline {
                    self.key(&owner, "Enter");
                }
                owner.emit(
                    EventKind::SubmitEditing,
                    EventPayload::Text {
                        text: self.state.borrow().text.clone(),
                        count: self.state.borrow().count,
                    },
                );
            }
            "selection" => owner.emit(
                EventKind::SelectionChange,
                EventPayload::Map(vec![
                    ("start", PayloadValue::Number(event.start as f64)),
                    ("end", PayloadValue::Number(event.end as f64)),
                ]),
            ),
            "size" => owner.emit(
                EventKind::ContentSizeChange,
                EventPayload::Map(vec![
                    ("width", PayloadValue::Number(event.width)),
                    ("height", PayloadValue::Number(event.height)),
                ]),
            ),
            "key"
                if event.text == "Backspace"
                    || event.text == "Delete"
                    || event.text == "Enter"
                    || event.text.chars().count() == 1 =>
            {
                owner
                    .control
                    .set_input_modality(nsh_core::platform::InputModality::Keyboard);
                self.key(&owner, &event.text)
            }
            "delete-to-doc-start" => {
                if let Some(route) = owner.dispatcher.upgrade() {
                    use nsh_core::keymap::{Key, Keystroke, Modifiers};
                    let window = owner.key_window_id();
                    let (select_id, delete_id) = {
                        let snapshot = route.keyboard.lock().unwrap();
                        let window = snapshot.keymap_window(window);
                        (
                            snapshot.map.find_in(
                                window,
                                Keystroke {
                                    key: Key::Home,
                                    modifiers: Modifiers {
                                        ctrl: true,
                                        shift: true,
                                        ..Modifiers::default()
                                    },
                                },
                                true,
                                false,
                            ),
                            snapshot.map.find_in(
                                window,
                                Keystroke {
                                    key: Key::Backspace,
                                    modifiers: Modifiers::default(),
                                },
                                true,
                                false,
                            ),
                        )
                    };
                    if let Some(id) = select_id.fired() {
                        route.send(crate::app::runtime::Message::HostEvent(
                            EventKind::KeyCommand,
                            EventPayload::Value(PayloadValue::Number(id as f64)),
                        ));
                        if let Some(del) = delete_id.fired() {
                            route.send(crate::app::runtime::Message::HostEvent(
                                EventKind::KeyCommand,
                                EventPayload::Value(PayloadValue::Number(del as f64)),
                            ));
                        } else {
                            self.key(&owner, "Backspace");
                        }
                    }
                }
            }
            "undo" => {
                if let Some(route) = owner.dispatcher.upgrade() {
                    use nsh_core::keymap::{Key, Keystroke, Modifiers};
                    let matched = {
                        let snapshot = route.keyboard.lock().unwrap();
                        snapshot.map.find_in(
                            snapshot.keymap_window(owner.key_window_id()),
                            Keystroke {
                                key: Key::Char('z'),
                                modifiers: Modifiers {
                                    ctrl: true,
                                    ..Modifiers::default()
                                },
                            },
                            true,
                            false,
                        )
                    };
                    if let Some(id) = matched.fired() {
                        route.send(crate::app::runtime::Message::HostEvent(
                            EventKind::KeyCommand,
                            EventPayload::Value(PayloadValue::Number(id as f64)),
                        ));
                    }
                }
            }
            _ => {}
        }
        owner.flush_arkui()
    }
    fn key(&self, owner: &Node, key: &str) {
        owner.emit(
            EventKind::KeyPress,
            EventPayload::Map(vec![("key", PayloadValue::Str(key.into()))]),
        );
    }
    pub(crate) fn configure(self: &Rc<Self>, config: InputConfig) -> Result<()> {
        let replace = {
            let previous = self.config.borrow();
            let cleared_custom_font = editor_font_family(previous.style.font_family).is_some()
                && editor_font_family(config.style.font_family).is_none();
            config.multiline != previous.multiline
                || config.secure != previous.secure
                || cleared_custom_font
        };
        if replace {
            self.retire()?;
            let Some(owner) = self.owner.upgrade() else {
                return Ok(());
            };
            let target = NativeAttachment::new(&owner.native)?;
            *self.target.borrow_mut() = Some(target);
            self.listen();
        }
        *self.config.borrow_mut() = config;
        self.update();
        if let Some(owner) = self.owner.upgrade() {
            if owner.has_accessibility_provider() {
                owner.accessibility_state.changed(&owner);
            }
            owner.interaction.events(&owner, owner.interaction.mask())?;
        }
        Ok(())
    }
    // Use the committed NSH layout: ArkUI has not measured newly attached children
    // during their first mount. Keep a half-viewport of editors ahead of a drag.
    pub(crate) fn below_viewport(&self) -> bool {
        let Some(mut node) = self.owner.upgrade() else {
            return false;
        };
        let mut top = 0.0;
        while let Some(parent) = { node.parent_node.borrow().upgrade() } {
            if !node.style.borrow().transform.is_identity()
                || node
                    .live
                    .borrow()
                    .as_ref()
                    .is_some_and(|live| live.changes_layout_or_transform())
            {
                return false;
            }
            top += node.frame.get().y;
            if let Some(scroll) = parent.scroll.borrow().as_ref() {
                let height = parent.frame.get().height;
                return height > 0.0
                    && scroll.scale() == 1.0
                    && top - scroll.nsh_offset().1 > height * 1.5;
            }
            node = parent;
        }
        false
    }

    pub(crate) fn update(&self) {
        let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get()) else {
            return;
        };
        if owner.host.check().is_err() {
            return;
        }
        let Some(target_id) = self.target_id() else {
            return;
        };
        let config = self.config.borrow();
        let accessibility = owner.accessibility_state.spec.borrow();
        let keyboard = if config.secure {
            if config.keyboard == KeyboardType::Number {
                "number-password"
            } else {
                "password"
            }
        } else {
            match config.keyboard {
                KeyboardType::Number => "number",
                KeyboardType::Decimal
                | KeyboardType::Numeric
                | KeyboardType::NumbersAndPunctuation => "decimal",
                KeyboardType::Phone => "phone",
                KeyboardType::Email => "email",
                KeyboardType::Url => "url",
                _ => "normal",
            }
        };
        let enter = match config.return_key {
            ReturnKeyType::Go => "go",
            ReturnKeyType::Next => "next",
            ReturnKeyType::Search => "search",
            ReturnKeyType::Send => "send",
            _ if config.submit() == SubmitBehavior::Newline => "newline",
            _ => "done",
        };
        let hint = content_type(config.auto_fill);
        let selection = config
            .selection_color
            .unwrap_or(nsh_core::Color(0x3388ff55));
        let window_id = {
            let win = owner.key_window_id();
            (win != nsh_core::ROOT_ID).then_some(win)
        };
        let (auto_correct, capitalize) = super::editor_state::resolve_input_typing_flags(&config);
        let font_feature = super::editor_state::format_font_features(
            config.style.font_feature_settings,
            config.style.font_variant,
        );
        owner.editor_update(EditorSettings {
            below_viewport: false,
            accessibility: Some(EditorAccessibility {
                label: accessibility.label.as_deref().unwrap_or("").to_owned(),
                hint: accessibility.help_text(None).unwrap_or_default(),
                state_description: crate::accessibility::value::spoken_value_for_locale(
                    &accessibility,
                    owner.spoken_locale().as_str(),
                )
                .unwrap_or_default(),
                api23: cfg!(feature = "api-23"),
                hidden: accessibility.hidden || owner.has_accessibility_provider(),
                accessible: accessibility.accessible,
                disabled: accessibility.state.disabled,
            }),
            target_id,
            window_id,
            multiline: config.multiline && !config.secure,
            secure: config.secure,
            text: self.state.borrow().text.clone(),
            count: self.state.borrow().count,
            width: self.content.get().width as f64,
            height: self.content.get().height as f64,
            placeholder: config.placeholder.clone(),
            font_size: config.style.font_size.0 as f64,
            font_weight: config.style.font_weight as u32,
            font_family: editor_font_family(config.style.font_family),
            font_feature,
            letter_spacing: config.style.letter_spacing.0 as f64,
            italic: config.style.italic,
            color: argb(config.style.color),
            placeholder_color: argb(config.placeholder_color.unwrap_or(config.style.color)),
            caret_color: argb(if config.caret_hidden {
                nsh_core::Color::TRANSPARENT
            } else {
                config
                    .caret_color
                    .or(config.selection_color)
                    .unwrap_or(config.style.color)
            }),
            selection_color: argb(selection),
            editable: config.editable,
            auto_correct,
            report_paste: config.paste_behavior == nsh_core::PasteBehavior::Report,
            listens_paste: owner.interaction.mask().contains(EventKind::Paste),
            paste_max_size: config.paste_max_size.map(|m| m as f64),
            edit_actions: Some(owner.interaction.mask().contains(EventKind::EditAction)),
            select_text_on_focus: config.select_text_on_focus,
            scrollbar_visible: config.scrollbar_visible,
            hit_test: self.hit_test.get(),
            align: match config.align {
                TextAlign::Center => 1,
                TextAlign::Right => 2,
                _ => 0,
            },
            rtl: config.rtl,
            capitalize,
            keyboard: keyboard.to_owned(),
            enter_key: enter.to_owned(),
            blur_on_submit: config.submit() == SubmitBehavior::BlurAndSubmit,
            max_length: config.max_length,
            auto_fill: config.auto_fill != nsh_core::AutoFill::Off,
            content_type: hint.map(str::to_owned),
            auto_focus: config.auto_focus,
        });
    }
    pub(crate) fn value(&self, text: String, count: u32) -> Result<bool> {
        let mut state = self.state.borrow_mut();
        if state.is_stale(count) {
            return Ok(false);
        }
        let changed = state.controlled(text, count);
        drop(state);
        if changed {
            self.update();
        }
        Ok(true)
    }
    pub(crate) fn content(&self, content: Rect) -> Result<()> {
        if self.content.replace(content) != content {
            self.update();
        }
        Ok(())
    }
    pub(crate) fn context(&self, ready: bool) {
        callback(|| {
            if ready {
                let Some(owner) = self.owner.upgrade() else {
                    return Ok(());
                };
                if self.route.borrow().is_none() {
                    let fresh = NativeAttachment::new(&owner.native)?;
                    if let Some(old) = self.target.replace(Some(fresh)) {
                        owner.editor_remove(old);
                    }
                    self.listen();
                }
                self.update();
            } else {
                self.route.borrow_mut().take();
                let _ = self.state.borrow_mut().composition(false);
                if let Some(owner) = self.owner.upgrade() {
                    owner.control.input_composing(owner.id, None);
                    if let Some(route) = owner.dispatcher.upgrade() {
                        route
                            .keyboard
                            .lock()
                            .unwrap()
                            .set_native_composing(owner.id, false);
                    }
                }
                // SDK lifecycle cleanup retires its borrowed edge before releasing its BuilderNode.
                // Keep this target until that cleanup or a later replacement batch acknowledges it.
                if self.state.borrow_mut().focus(false)
                    && let Some(owner) = self.owner.upgrade()
                {
                    if let Some(route) = owner.dispatcher.upgrade() {
                        route.keyboard.lock().unwrap().custom_ime_attach_failed = None;
                    }
                    owner.emit(EventKind::Blur, EventPayload::None);
                }
            }
            Ok(())
        });
    }
    pub(crate) fn accessibility_target_id(&self) -> Option<u32> {
        self.target_id()
    }
    pub(crate) fn accessibility_id(&self) -> Result<Option<i32>> {
        use ohos_arkui_binding::types::attribute::ArkUINodeAttributeType as A;
        self.with_child(|node| node.i32_attribute(A::AccessibilityId, 0))?
            .transpose()
            .map_err(Into::into)
    }
    pub(crate) fn measure(&self, event: &NodeCustomEvent) -> Result<()> {
        self.with_child(|node| crate::render::layout::ChildMeasure::new(event).child(node))?
            .transpose()?;
        Ok(())
    }
    pub(crate) fn layout(&self, event: &NodeCustomEvent, scale: f32) -> Result<()> {
        let content = self.content.get();
        self.with_child(|node| {
            event.layout_child(
                node,
                (content.x * scale).round() as i32,
                (content.y * scale).round() as i32,
            )
        })?
        .transpose()?;
        Ok(())
    }
    fn command(&self, kind: &str, start: u32, end: u32) {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(target_id) = self.target_id()
        {
            owner.editor_command(EditorCommand {
                target_id,
                kind: kind.into(),
                start,
                end,
                ..Default::default()
            });
        }
    }
    pub(crate) fn scroll_to(&self, x: f32, y: f32, animated: bool) {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(target_id) = self.target_id()
        {
            owner.editor_command(EditorCommand {
                target_id,
                kind: "scroll".into(),
                x: x.max(0.0) as f64,
                y: y.max(0.0) as f64,
                animated,
                ..Default::default()
            });
        }
    }
    pub(crate) fn focus(&self, focused: bool) -> Result<()> {
        if !focused
            && self.state.borrow().is_focused()
            && let Some(owner) = self.owner.upgrade()
            && let Some(route) = owner.dispatcher.upgrade()
        {
            route.keyboard.lock().unwrap().custom_ime_attach_failed = None;
        }
        self.command(if focused { "focus" } else { "blur" }, 0, 0);
        Ok(())
    }
    pub(crate) fn selection(&self, start: u32, end: u32) -> Result<()> {
        let (start, end) = editor_state::selection(&self.state.borrow().text, start, end);
        self.command("selection", start as u32, end as u32);
        Ok(())
    }
    pub(crate) fn insert_text(&self, text: String) -> Result<()> {
        self.insert_text_kind("insert", text)
    }
    pub(crate) fn commit_composition(&self) -> Result<()> {
        let discard_composed = u32::from(self.state.borrow().has_fresh_deferred());
        self.command("commit-composition", discard_composed, 0);
        Ok(())
    }
    fn insert_text_kind(&self, kind: &str, text: String) -> Result<()> {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(target_id) = self.target_id()
        {
            if let Some(route) = owner.dispatcher.upgrade() {
                route
                    .keyboard
                    .lock()
                    .unwrap()
                    .set_native_composing(owner.id, false);
            }
            owner.control.input_composing(owner.id, None);
            if self.state.borrow_mut().composition(false) {
                self.update();
            }
            owner.editor_command(EditorCommand {
                target_id,
                kind: kind.into(),
                text: Some(text),
                ..Default::default()
            });
        }
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn complete_paste(
        &self,
        text: String,
        html: Option<String>,
        files: Option<String>,
        mut pasted_files: editor_state::PastedFilesPayload,
        image: Option<String>,
        image_too_large: Option<u64>,
        _report_only: bool,
        expected_edit_gen: u64,
    ) -> Result<()> {
        let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get()) else {
            return Ok(());
        };
        // Reject stale async clipboard completions if the editor's text changed
        // or another input took focus while reading the clipboard.
        if self.state.borrow().edit_gen != expected_edit_gen {
            return Ok(());
        }
        if let Some(route) = owner.dispatcher.upgrade()
            && let Some(active_input) = route.keyboard.lock().unwrap().input
            && active_input != owner.id
        {
            return Ok(());
        }
        let (report_only, editable, paste_max_size) = {
            let config = self.config.borrow();
            (
                config.paste_behavior == nsh_core::PasteBehavior::Report,
                config.editable,
                config.paste_max_size,
            )
        };
        let paste = build_paste_event(
            text.clone(),
            html,
            files,
            pasted_files.take(),
            image,
            image_too_large,
            paste_max_size,
        );
        owner.emit(EventKind::Paste, EventPayload::Paste(Box::new(paste)));
        if !report_only && editable && !text.is_empty() {
            self.insert_text_kind("paste-insert", text)?;
        }
        Ok(())
    }
    pub(crate) fn open_edit_menu(
        &self,
        bounds: nsh_core::Bounds<nsh_core::Points>,
        actions: Vec<nsh_core::EditAction>,
    ) -> Result<()> {
        if let Some(owner) = self.owner.upgrade().filter(|_| !self.closed.get())
            && let Some(target_id) = self.target_id()
        {
            let mut surface = owner.clone();
            loop {
                let Some(parent) = surface.parent_node.borrow().upgrade() else {
                    break;
                };
                surface = parent;
            }
            let scale = owner.effective_scale();
            let (origin_x, origin_y) = surface
                .native
                .borrow()
                .layout_position_in_window()
                .map(|pos| {
                    (
                        pos.x as f64 / f64::from(scale),
                        pos.y as f64 / f64::from(scale),
                    )
                })
                .unwrap_or((0.0, 0.0));
            owner.editor_command(EditorCommand {
                target_id,
                kind: "open-edit-menu".into(),
                x: origin_x + f64::from(bounds.origin.x.0),
                y: origin_y + f64::from(bounds.origin.y.0),
                width: f64::from(bounds.size.width.0),
                height: f64::from(bounds.size.height.0),
                actions: Some(
                    actions
                        .into_iter()
                        .filter_map(|a| match a {
                            nsh_core::EditAction::Cut => Some("cut".to_owned()),
                            nsh_core::EditAction::Copy => Some("copy".to_owned()),
                            nsh_core::EditAction::Paste => Some("paste".to_owned()),
                            nsh_core::EditAction::SelectAll => Some("selectAll".to_owned()),
                            _ => None,
                        })
                        .collect(),
                ),
                ..Default::default()
            });
        }
        Ok(())
    }
    pub(crate) fn close_edit_menu(&self) -> Result<()> {
        self.command("close-edit-menu", 0, 0);
        Ok(())
    }
    pub(crate) fn hit_test(&self, mode: HitTestMode) -> Result<()> {
        if self.hit_test.replace(i32::from(mode) as u32) != i32::from(mode) as u32 {
            self.update();
        }
        Ok(())
    }
    fn retire(&self) -> Result<()> {
        self.route.borrow_mut().take();
        let _ = self.state.borrow_mut().composition(false);
        if let Some(owner) = self.owner.upgrade() {
            if let Some(route) = owner.dispatcher.upgrade() {
                route
                    .keyboard
                    .lock()
                    .unwrap()
                    .set_native_composing(owner.id, false);
            }
            // The pending batch retains the old target until SDK retirement is acknowledged.
            if let Some(old) = self.target.borrow_mut().take() {
                owner.editor_remove(old);
            }
            if self.state.borrow_mut().focus(false) {
                if let Some(route) = owner.dispatcher.upgrade() {
                    route.keyboard.lock().unwrap().custom_ime_attach_failed = None;
                }
                owner.emit(EventKind::Blur, EventPayload::None);
            }
        }
        Ok(())
    }
    pub(crate) fn close(&self) -> Result<()> {
        self.closed.set(true);
        self.retire()
    }
    pub(crate) fn suspend(&self) -> Result<()> {
        self.focus(false)
    }
}

fn build_paste_event(
    text: String,
    html: Option<String>,
    files: Option<String>,
    pasted_files: Option<String>,
    image: Option<String>,
    image_too_large: Option<u64>,
    paste_max_size: Option<u64>,
) -> nsh_core::PasteEvent {
    let mut paste = nsh_core::PasteEvent::new(text);
    paste.html = html.unwrap_or_default();
    if let Some(files) = files {
        paste.uris = files
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
    }
    super::editor_state::populate_pasted_files(&mut paste, pasted_files.as_deref(), paste_max_size);
    if let Some(image) = image {
        let encoded = image
            .strip_prefix("data:image/png;base64,")
            .or_else(|| image.split_once(";base64,").map(|(_, b64)| b64))
            .unwrap_or(image.as_str());
        if let Ok(bytes) =
            base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded.trim())
            && !bytes.is_empty()
        {
            if paste_max_size.is_some_and(|max| bytes.len() as u64 > max) {
                paste.too_large.push(nsh_core::PastedFile::too_large(
                    "image.png",
                    "image/png",
                    bytes.len() as u64,
                ));
            } else {
                paste.files.push(nsh_core::PastedFile::image(bytes));
            }
        }
    } else if let Some(len) = image_too_large.filter(|&len| len > 0) {
        paste.too_large.push(nsh_core::PastedFile::too_large(
            "image.png",
            "image/png",
            len,
        ));
    }
    paste
}

fn content_type(fill: nsh_core::AutoFill) -> Option<&'static str> {
    use nsh_core::AutoFill as F;
    match fill {
        F::Username => Some("username"),
        F::Password => Some("password"),
        F::NewPassword => Some("new-password"),
        F::Email => Some("email"),
        F::Tel => Some("tel"),
        F::Name | F::CreditCardName => Some("name"),
        F::GivenName => Some("given-name"),
        F::FamilyName => Some("family-name"),
        F::Nickname => Some("nickname"),
        F::StreetAddress | F::AddressLine1 => Some("street-address"),
        F::AddressLine2 => Some("address-line2"),
        F::City => Some("city"),
        F::Region => Some("region"),
        F::Country => Some("country"),
        F::CreditCardNumber => Some("credit-card"),
        _ => None,
    }
}

fn editor_font_family(family: Option<nsh_core::FontFamily>) -> Option<String> {
    let family = family?.name();
    let list = crate::text::fonts::families(&family);
    (!list.is_empty()).then(|| list.join(","))
}

#[cfg(feature = "dev")]
fn printable_key_char(code: u32, shift: bool) -> Option<char> {
    let (plain, shifted) = match code {
        2000 => ('0', ')'),
        2001 => ('1', '!'),
        2002 => ('2', '@'),
        2003 => ('3', '#'),
        2004 => ('4', '$'),
        2005 => ('5', '%'),
        2006 => ('6', '^'),
        2007 => ('7', '&'),
        2008 => ('8', '*'),
        2009 => ('9', '('),
        2017..=2042 => {
            let base = (b'a' + (code - 2017) as u8) as char;
            (base, base.to_ascii_uppercase())
        }
        2043 => (',', '<'),
        2044 => ('.', '>'),
        2050 => (' ', ' '),
        2056 => ('`', '~'),
        2057 => ('-', '_'),
        2058 => ('=', '+'),
        2059 => ('[', '{'),
        2060 => (']', '}'),
        2061 => ('\\', '|'),
        2062 => (';', ':'),
        2063 => ('\'', '"'),
        2064 => ('/', '?'),
        2103..=2112 => {
            let digit = (b'0' + (code - 2103) as u8) as char;
            (digit, digit)
        }
        2113 => ('/', '/'),
        2114 => ('*', '*'),
        2115 => ('-', '-'),
        2116 => ('+', '+'),
        2117 => ('.', '.'),
        2118 => (',', ','),
        2120 => ('=', '='),
        2121 => ('(', '('),
        2122 => (')', ')'),
        _ => return None,
    };
    Some(if shift { shifted } else { plain })
}
