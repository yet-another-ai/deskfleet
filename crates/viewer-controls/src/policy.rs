use serde::{Deserialize, Serialize};

use crate::{Action, CodecPreference, Status, VideoRotation};

pub const MODIFIERS: [&str; 4] = ["ControlLeft", "AltLeft", "ShiftLeft", "MetaLeft"];

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InputAvailability {
    pub status: Status,
    pub control: bool,
    pub input_ready: bool,
    pub secure_attention: bool,
}

impl InputAvailability {
    pub fn available(self) -> bool {
        self.status == Status::Connected && self.control && self.input_ready
    }
}

/// Tracked remote text-input focus state for mobile auto-keyboard policy.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct TextFocusState {
    pub remote_focused: bool,
    pub secure: bool,
    pub auto_opened: bool,
    pub dismissed: bool,
}

fn default_true() -> bool {
    true
}

/// Only window state that can change the interpretation of a user action.
#[derive(Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ControlState {
    pub ui: InputAvailability,
    pub mobile: bool,
    pub paused: bool,
    pub relative_mouse: bool,
    pub dragging: bool,
    /// Previous `relative_mouse` when drag lock switched modes; restored on disable.
    pub relative_mouse_before_drag: Option<bool>,
    pub keyboard_open: bool,
    #[serde(default = "default_true")]
    pub auto_keyboard: bool,
    pub text_focus: TextFocusState,
    pub modifiers: [bool; 4],
    pub fullscreen: bool,
    pub can_drawer: bool,
    pub drawer: bool,
}

impl Default for ControlState {
    fn default() -> Self {
        Self {
            ui: InputAvailability::default(),
            mobile: false,
            paused: false,
            relative_mouse: false,
            dragging: false,
            relative_mouse_before_drag: None,
            keyboard_open: false,
            auto_keyboard: true,
            text_focus: TextFocusState::default(),
            modifiers: [false; 4],
            fullscreen: false,
            can_drawer: false,
            drawer: false,
        }
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostEvent {
    SelectDisplay { display_id: u32 },
    SelectCodec { codec: CodecPreference },
    SetControl { control: bool },
    SetAudioMuted { muted: bool },
    Reconnect,
    Disconnect,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum Effect {
    /// Release remote input, optionally preserving the locally selected IME modifiers.
    Release(bool),
    Paused(bool),
    RelativeMouse(bool),
    DragButton(bool),
    /// Remember the mouse mode to restore when drag lock ends; `None` clears it.
    RelativeMouseBeforeDrag(Option<bool>),
    ResetPointer,
    Modifiers([bool; 4]),
    /// A single ordered input batch, beginning with release-all.
    Chord(Vec<String>),
    /// Committed or pasted UTF-8 text from the mobile input bar.
    Text(String),
    Fullscreen(bool),
    Drawer(bool),
    Keyboard(bool),
    KeyboardSecure(bool),
    TextFocus(TextFocusState),
    AutoKeyboard(bool),
    PasteShift(bool),
    ReverseScroll(bool),
    ClipboardSharing(bool),
    SyncClipboard,
    PinchZoom(bool),
    ResetZoom,
    Rotation(VideoRotation),
    SecureAttention,
    Emit(HostEvent),
    Close,
}

impl ControlState {
    pub fn effects<Key: AsRef<str>, Chord: AsRef<[Key]>>(
        &self,
        action: &Action<Key, Chord>,
    ) -> Vec<Effect> {
        use Effect as E;
        let available = self.ui.available();
        let enabled = available && !self.paused;
        match action {
            Action::SessionChanged {
                was_enabled,
                display_changed,
            } => {
                let mut effects = Vec::new();
                if (*was_enabled && !enabled) || *display_changed {
                    effects.extend([E::Release(false), E::Keyboard(false)]);
                    if self.text_focus != TextFocusState::default() {
                        effects.extend([
                            E::TextFocus(TextFocusState::default()),
                            E::KeyboardSecure(false),
                        ]);
                    }
                }
                if self.paused && !available {
                    effects.push(E::Paused(false));
                }
                if *display_changed && self.mobile {
                    effects.push(E::ResetPointer);
                }
                effects
            }
            Action::ReleaseInput => vec![E::Release(false)],
            Action::ToggleControl if available => {
                let mut effects = vec![E::Release(false), E::Paused(!self.paused)];
                if !self.paused {
                    effects.push(E::Keyboard(false));
                }
                effects
            }
            Action::ToggleMouseMode if self.mobile && enabled => {
                vec![
                    E::Release(false),
                    E::RelativeMouse(!self.relative_mouse),
                    E::ResetPointer,
                ]
            }
            Action::ToggleDrag if self.mobile && enabled => {
                if self.dragging {
                    let mut effects = vec![E::DragButton(false)];
                    if let Some(previous) = self.relative_mouse_before_drag {
                        effects.push(E::RelativeMouse(previous));
                        effects.push(E::RelativeMouseBeforeDrag(None));
                    }
                    return effects;
                }
                let mut effects = vec![E::Release(false)];
                if !self.relative_mouse {
                    // Switch to relative for drag lock without ResetPointer, so
                    // enabling drag cannot teleport a left-down to (0.5, 0.5).
                    effects.extend([
                        E::RelativeMouseBeforeDrag(Some(false)),
                        E::RelativeMouse(true),
                    ]);
                } else if self.relative_mouse_before_drag.is_some() {
                    // Forget a stale restore target from a cancelled prior drag.
                    effects.push(E::RelativeMouseBeforeDrag(None));
                }
                effects.push(E::DragButton(true));
                effects
            }
            Action::ToggleKeyboard if self.mobile && enabled => {
                let opening = !self.keyboard_open;
                let next = TextFocusState {
                    dismissed: if opening {
                        false
                    } else {
                        self.text_focus.remote_focused
                    },
                    auto_opened: false,
                    ..self.text_focus
                };
                let mut effects = vec![E::Release(true)];
                if next != self.text_focus {
                    effects.push(E::TextFocus(next));
                }
                if opening && next.remote_focused && next.secure {
                    effects.push(E::KeyboardSecure(true));
                }
                effects.push(E::Keyboard(opening));
                effects
            }
            Action::KeyboardHidden if self.mobile => {
                let next = TextFocusState {
                    dismissed: self.text_focus.remote_focused,
                    auto_opened: false,
                    ..self.text_focus
                };
                let mut effects = Vec::new();
                if next != self.text_focus {
                    effects.push(E::TextFocus(next));
                }
                if self.keyboard_open {
                    effects.push(E::Keyboard(false));
                }
                effects
            }
            Action::RemoteTextInputFocus {
                focused,
                secure,
                activated,
                hardware_keyboard,
            } if self.mobile => self.text_input_focus_effects(
                enabled,
                *focused,
                *secure,
                *activated,
                *hardware_keyboard,
            ),
            Action::ToggleModifier(code) if enabled => {
                let mut selected = self.modifiers;
                if let Some(index) = MODIFIERS.iter().position(|key| *key == code.as_ref()) {
                    selected[index] = !selected[index];
                    vec![E::Modifiers(selected)]
                } else {
                    vec![]
                }
            }
            Action::Key(key) if enabled => {
                let mut codes: Vec<_> = MODIFIERS
                    .into_iter()
                    .zip(self.modifiers)
                    .filter(|(_, down)| *down)
                    .map(|(code, _)| code.to_owned())
                    .collect();
                codes.push(key.as_ref().to_owned());
                vec![E::Modifiers([false; 4]), E::Chord(codes)]
            }
            Action::Text(text) if self.mobile && enabled && !text.is_empty() => {
                vec![E::Text(text.clone())]
            }
            Action::Shortcut(codes) if enabled && !codes.as_ref().is_empty() => {
                vec![
                    E::Modifiers([false; 4]),
                    E::Chord(
                        codes
                            .as_ref()
                            .iter()
                            .map(|k| k.as_ref().to_owned())
                            .collect(),
                    ),
                ]
            }
            Action::SecureAttention if enabled && self.ui.secure_attention => {
                vec![E::SecureAttention]
            }
            Action::SyncClipboard if enabled => vec![E::SyncClipboard],
            Action::ToggleFullscreen => vec![E::Fullscreen(!self.fullscreen)],
            Action::ToggleDrawer if self.mobile && self.can_drawer => {
                let mut effects = vec![E::Release(false)];
                if self.keyboard_open {
                    effects.push(E::Keyboard(false));
                }
                effects.push(E::Drawer(!self.drawer));
                effects
            }
            Action::SetReverseScroll(on) if enabled => vec![E::ReverseScroll(*on)],
            Action::SetAutoKeyboard(on) if self.mobile => vec![E::AutoKeyboard(*on)],
            Action::SetPasteShift(on) if self.mobile && enabled => vec![E::PasteShift(*on)],
            Action::SetClipboardSharing(on) => vec![E::ClipboardSharing(*on)],
            Action::SetPinchZoom(on) if self.mobile => {
                if *on {
                    vec![E::PinchZoom(true)]
                } else {
                    vec![E::PinchZoom(false), E::ResetZoom]
                }
            }
            Action::ResetZoom if self.mobile => vec![E::ResetZoom],
            Action::SetAudioMuted(muted) => {
                vec![E::Emit(HostEvent::SetAudioMuted { muted: *muted })]
            }
            Action::SelectDisplay(id) => vec![
                E::Release(false),
                E::Emit(HostEvent::SelectDisplay { display_id: *id }),
            ],
            Action::SelectCodec(codec) => vec![
                E::Release(false),
                E::Emit(HostEvent::SelectCodec { codec: *codec }),
            ],
            Action::SetRotation(rotation) => {
                let mut effects = vec![E::Release(false), E::Rotation(*rotation)];
                if self.mobile {
                    effects.push(E::ResetZoom);
                }
                effects
            }
            Action::SetControl(control) => {
                let mut effects = vec![E::Release(false)];
                if self.paused {
                    effects.push(E::Paused(false));
                }
                effects.push(E::Emit(HostEvent::SetControl { control: *control }));
                effects
            }
            Action::Reconnect | Action::Disconnect => {
                let event = if matches!(action, Action::Reconnect) {
                    HostEvent::Reconnect
                } else {
                    HostEvent::Disconnect
                };
                vec![E::Release(false), E::Emit(event)]
            }
            Action::Close => vec![E::Close],
            _ => vec![],
        }
    }

    fn text_input_focus_effects(
        &self,
        enabled: bool,
        focused: bool,
        secure: bool,
        activated: bool,
        hardware_keyboard: bool,
    ) -> Vec<Effect> {
        use Effect as E;
        let next_secure = focused && secure;
        let was_secure = self.text_focus.secure;
        let mut effects = Vec::new();
        if !enabled {
            let next = TextFocusState {
                remote_focused: focused,
                secure: next_secure,
                auto_opened: false,
                dismissed: false,
            };
            if next != self.text_focus {
                effects.push(E::TextFocus(next));
            }
            return effects;
        }
        if !focused {
            let next = TextFocusState::default();
            if next != self.text_focus {
                effects.push(E::TextFocus(next));
            }
            if was_secure {
                effects.push(E::KeyboardSecure(false));
            }
            if self.text_focus.auto_opened && self.keyboard_open {
                effects.push(E::Keyboard(false));
            }
            return effects;
        }
        let dismissed = self.text_focus.remote_focused && !activated && self.text_focus.dismissed;
        let auto_open =
            !dismissed && self.auto_keyboard && !hardware_keyboard && !self.keyboard_open;
        let next = TextFocusState {
            remote_focused: true,
            secure: next_secure,
            auto_opened: auto_open || self.text_focus.auto_opened,
            dismissed,
        };
        if next != self.text_focus {
            effects.push(E::TextFocus(next));
        }
        if auto_open {
            effects.extend([E::KeyboardSecure(next_secure), E::Keyboard(true)]);
        } else if self.keyboard_open && was_secure != next_secure {
            effects.push(E::KeyboardSecure(next_secure));
        }
        effects
    }
}
