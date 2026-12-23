//! Electron owns authorization and signaling. This pipe carries no video pixels.
#![cfg_attr(target_env = "ohos", allow(dead_code))]

use std::io::{self, Write};

use deskfleet_native::rtc::{IceCandidate, IceServer, VideoCodec};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum InputProtocol {
    #[serde(rename = "none")]
    ViewOnly,
    JsonSingle,
    // Controllers predating negotiation always used the split JSON channels.
    #[default]
    JsonSplit,
    ProtobufV1,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Command {
    Start {
        title: String,
        #[serde(rename = "iceServers")]
        ice_servers: Vec<Server>,
        #[serde(rename = "relayOnly")]
        relay_only: bool,
        control: bool,
        #[serde(default)]
        audio: bool,
        #[serde(default, rename = "audioMuted")]
        audio_muted: bool,
        codec: Codec,
        width: u32,
        height: u32,
        /// Bound to this exact in-process Start when the mobile bridge submits it.
        #[cfg(target_os = "ios")]
        #[serde(skip)]
        clipboard: Option<crate::ios_clipboard_delivery::Receiver>,
    },
    Answer {
        sdp: String,
        #[serde(default, rename = "inputProtocol")]
        input_protocol: InputProtocol,
    },
    Candidate {
        candidate: Candidate,
    },
    /// Release the current peer while keeping the native window open.
    Stop,
    Configure {
        control: bool,
        audio: bool,
    },
    Ui {
        state: UiState,
    },
    Clipboard {
        text: String,
    },
    /// Native mobile keyboards share the desktop's ordered input channel.
    Input {
        event: deskfleet_input::InputEvent,
    },
    /// Committed IME text is pasted using the controlled machine's shortcut,
    /// or typed as physical keystrokes when `secure` is true.
    Text {
        text: String,
        #[serde(rename = "pasteCode")]
        paste_code: crate::input_text::PasteCode,
        #[serde(default, rename = "pasteShift")]
        paste_shift: bool,
        #[serde(default)]
        secure: bool,
    },
    PauseInput {
        paused: bool,
    },
    Close,
}

pub(crate) use deskfleet_viewer_controls::{CodecPreference, Status};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Display {
    pub(crate) id: u32,
    pub(crate) name: Option<String>,
    pub(crate) display_number: Option<u32>,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UiState {
    pub(crate) status: Status,
    pub(crate) title: String,
    pub(crate) codec: Option<Codec>,
    #[serde(default)]
    pub(crate) codec_preference: CodecPreference,
    #[serde(default)]
    pub(crate) available_codecs: Box<[Codec]>,
    pub(crate) displays: Vec<Display>,
    pub(crate) display_id: u32,
    pub(crate) control: bool,
    #[serde(default)]
    pub(crate) audio_available: bool,
    #[serde(default)]
    pub(crate) audio_muted: bool,
    pub(crate) input_ready: bool,
    pub(crate) secure_attention: bool,
    pub(crate) error: Option<String>,
    pub(crate) settings_error: Option<String>,
    pub(crate) input_error: Option<String>,
    pub(crate) locale: Option<String>,
    pub(crate) theme: Option<String>,
    pub(crate) platform: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Codec {
    H264,
    H265,
    Av1,
    PyroWave,
}
impl From<Codec> for CodecPreference {
    fn from(codec: Codec) -> Self {
        match codec {
            Codec::Av1 => Self::Av1,
            Codec::H265 => Self::H265,
            Codec::H264 => Self::H264,
            Codec::PyroWave => Self::PyroWave,
        }
    }
}
impl From<Codec> for VideoCodec {
    fn from(value: Codec) -> Self {
        match value {
            Codec::H264 => Self::H264,
            Codec::H265 => Self::H265,
            Codec::Av1 => Self::Av1,
            Codec::PyroWave => Self::PyroWave,
        }
    }
}
impl From<VideoCodec> for Codec {
    fn from(value: VideoCodec) -> Self {
        match value {
            VideoCodec::H264 => Self::H264,
            VideoCodec::H265 => Self::H265,
            VideoCodec::Av1 => Self::Av1,
            VideoCodec::PyroWave => Self::PyroWave,
        }
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct Server {
    urls: Vec<String>,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    credential: Option<String>,
}

impl From<Server> for IceServer {
    fn from(server: Server) -> Self {
        Self {
            urls: server.urls,
            username: server.username.unwrap_or_default(),
            credential: server.credential.unwrap_or_default(),
        }
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Candidate {
    pub(crate) candidate: String,
    pub(crate) sdp_mid: Option<String>,
    #[serde(rename = "sdpMlineIndex")]
    pub(crate) sdp_mline_index: Option<u16>,
    pub(crate) username_fragment: Option<String>,
}

impl From<Candidate> for IceCandidate {
    fn from(candidate: Candidate) -> Self {
        Self {
            candidate: candidate.candidate,
            sdp_mid: candidate.sdp_mid,
            sdp_mline_index: candidate.sdp_mline_index,
            username_fragment: candidate.username_fragment,
        }
    }
}

impl From<IceCandidate> for Candidate {
    fn from(candidate: IceCandidate) -> Self {
        Self {
            candidate: candidate.candidate,
            sdp_mid: candidate.sdp_mid,
            sdp_mline_index: candidate.sdp_mline_index,
            username_fragment: candidate.username_fragment,
        }
    }
}

use std::sync::Arc;

pub(crate) type Emitter = Box<dyn Fn(String) -> io::Result<()> + Send + Sync>;

#[derive(Clone, Default)]
pub(crate) struct Sink(Option<Arc<Emitter>>);

impl Sink {
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    pub(crate) fn callback(emitter: Emitter) -> Self {
        Self(Some(Arc::new(emitter)))
    }

    pub(crate) fn emit(&self, event: impl Serialize) -> io::Result<()> {
        if let Some(emitter) = &self.0 {
            let payload = serde_json::to_string(&event)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            return emitter(payload);
        }
        let mut out = io::stdout().lock();
        serde_json::to_writer(&mut out, &event)?;
        out.write_all(b"\n")?;
        out.flush()
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
pub(crate) fn emit(event: impl Serialize) -> io::Result<()> {
    Sink::default().emit(event)
}
