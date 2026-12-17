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

/// The toolbar's three dropdowns. At most one is open.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Panel {
    /// Input: pointer mode, keyboards, shortcuts, clipboard, and zoom.
    Control,
    /// Session: display, control permission, and connection.
    Config,
    /// Stream health: bitrate, frame rate, loss, and jitter.
    Monitor,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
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
    ToggleControl,
    ToggleMouseMode,
    ToggleDrag,
    ToggleCollapsed,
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
    ToggleHackerKeyboard,
    SetAutoKeyboard(bool),
    SetPasteShift(bool),
    ToggleModifier(Key),
    Key(Key),
    KeyboardMeasured(f32, f32),
    /// One complete chord. Earlier codes are held while the last is pressed.
    Shortcut(Chord),
    ToggleFullscreen,
    /// Opens a panel, or closes it when it is already open.
    TogglePanel(Panel),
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
    Measured(f32, f32),
    PanelMeasured(f32),
    FocusHandle,
    BlurHandle,
    SelectOpen(bool),
}

/// NSH callbacks borrow static key names from the keyboard and shortcuts.
pub type ToolbarAction = Action<&'static str, &'static [&'static str]>;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    #[default]
    Connecting,
    Starting,
    Connected,
    Disconnected,
    Error,
}
