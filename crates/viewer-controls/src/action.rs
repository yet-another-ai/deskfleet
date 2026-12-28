use serde::{Deserialize, Serialize};

/// Clockwise presentation rotation applied locally by the viewer.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub enum VideoRotation {
    #[default]
    #[serde(rename = "0")]
    Deg0,
    #[serde(rename = "90")]
    Deg90,
    #[serde(rename = "180")]
    Deg180,
    #[serde(rename = "270")]
    Deg270,
}

impl VideoRotation {
    pub const ALL: [Self; 4] = [Self::Deg0, Self::Deg90, Self::Deg180, Self::Deg270];

    pub const fn quarter_turns(self) -> usize {
        self as usize
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Deg0 => "0°",
            Self::Deg90 => "90°",
            Self::Deg180 => "180°",
            Self::Deg270 => "270°",
        }
    }

    pub const fn swaps_axes(self) -> bool {
        matches!(self, Self::Deg90 | Self::Deg270)
    }

    /// Relative clockwise rotation needed to reach `self` from `previous`.
    pub const fn relative_to(self, previous: Self) -> Self {
        Self::ALL[(self.quarter_turns() + 4 - previous.quarter_turns()) % 4]
    }
}

/// The codec selection requested by the user, independent of the active stream.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CodecPreference {
    #[default]
    Auto,
    Av1,
    H265,
    H264,
    PyroWave,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(
    tag = "type",
    content = "value",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Action<Key, Chord> {
    /// A new host UI snapshot replaced the previous one in this window.
    SessionChanged {
        was_enabled: bool,
        display_changed: bool,
    },
    ReleaseInput,
    ToggleControl,
    ToggleMouseMode,
    ToggleDrag,
    SyncClipboard,
    Close,
    ToggleKeyboard,
    KeyboardHidden,
    RemoteTextInputFocus {
        focused: bool,
        #[serde(default)]
        secure: bool,
        #[serde(default)]
        activated: bool,
        #[serde(default)]
        hardware_keyboard: bool,
    },
    SetAutoKeyboard(bool),
    SetPasteShift(bool),
    ToggleModifier(Key),
    Key(Key),
    Text(String),
    /// One complete chord. Earlier codes are held while the last is pressed.
    Shortcut(Chord),
    ToggleFullscreen,
    ToggleDrawer,
    SelectDisplay(u32),
    SelectCodec(CodecPreference),
    SetRotation(VideoRotation),
    SetControl(bool),
    SetAudioMuted(bool),
    SetReverseScroll(bool),
    SetClipboardSharing(bool),
    SetPinchZoom(bool),
    ResetZoom,
    SecureAttention,
    Reconnect,
    Disconnect,
}

impl<Key, Chord> Action<Key, Chord> {
    pub fn map<K2, C2>(
        self,
        map_key: impl FnOnce(Key) -> K2,
        map_chord: impl FnOnce(Chord) -> C2,
    ) -> Action<K2, C2> {
        match self {
            Self::SessionChanged {
                was_enabled,
                display_changed,
            } => Action::SessionChanged {
                was_enabled,
                display_changed,
            },
            Self::ReleaseInput => Action::ReleaseInput,
            Self::ToggleControl => Action::ToggleControl,
            Self::ToggleMouseMode => Action::ToggleMouseMode,
            Self::ToggleDrag => Action::ToggleDrag,
            Self::SyncClipboard => Action::SyncClipboard,
            Self::Close => Action::Close,
            Self::ToggleKeyboard => Action::ToggleKeyboard,
            Self::KeyboardHidden => Action::KeyboardHidden,
            Self::RemoteTextInputFocus {
                focused,
                secure,
                activated,
                hardware_keyboard,
            } => Action::RemoteTextInputFocus {
                focused,
                secure,
                activated,
                hardware_keyboard,
            },
            Self::SetAutoKeyboard(v) => Action::SetAutoKeyboard(v),
            Self::SetPasteShift(v) => Action::SetPasteShift(v),
            Self::ToggleModifier(k) => Action::ToggleModifier(map_key(k)),
            Self::Key(k) => Action::Key(map_key(k)),
            Self::Text(text) => Action::Text(text),
            Self::Shortcut(c) => Action::Shortcut(map_chord(c)),
            Self::ToggleFullscreen => Action::ToggleFullscreen,
            Self::ToggleDrawer => Action::ToggleDrawer,
            Self::SelectDisplay(id) => Action::SelectDisplay(id),
            Self::SelectCodec(c) => Action::SelectCodec(c),
            Self::SetRotation(r) => Action::SetRotation(r),
            Self::SetControl(v) => Action::SetControl(v),
            Self::SetAudioMuted(v) => Action::SetAudioMuted(v),
            Self::SetReverseScroll(v) => Action::SetReverseScroll(v),
            Self::SetClipboardSharing(v) => Action::SetClipboardSharing(v),
            Self::SetPinchZoom(v) => Action::SetPinchZoom(v),
            Self::ResetZoom => Action::ResetZoom,
            Self::SecureAttention => Action::SecureAttention,
            Self::Reconnect => Action::Reconnect,
            Self::Disconnect => Action::Disconnect,
        }
    }
}

/// NSH callbacks borrow static key names from the keyboard and shortcuts.
pub type ToolbarAction = Action<&'static str, &'static [&'static str]>;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    #[default]
    Connecting,
    Starting,
    Connected,
    Disconnected,
    Error,
}
