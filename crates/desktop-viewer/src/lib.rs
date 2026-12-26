//! Native desktop viewer. Network, decoding and presentation run independently.

#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
mod android;
#[cfg(target_os = "android")]
mod android_decoder;
#[cfg(target_os = "android")]
mod android_keyboard;
#[cfg(target_os = "android")]
mod android_window;
mod audio;
#[cfg(any(target_os = "macos", target_os = "ios", test))]
mod av1_config;
#[cfg(any(
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios",
    target_env = "ohos",
    test
))]
mod av1_obu;
mod clipboard;
#[cfg(target_os = "android")]
mod clipboard_android;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod clipboard_gpui;
#[cfg(any(target_os = "ios", test))]
mod clipboard_ios;
#[cfg(any(target_os = "android", test))]
mod clipboard_mobile;
#[cfg(test)]
mod codec_tests;
mod frame;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod gpui_input;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod host;
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
mod input;
mod input_channel;
mod input_configuration;
mod input_queue;
mod input_reply;
mod input_text;
mod input_wire;
#[cfg(any(target_os = "ios", test))]
mod ios_clipboard_delivery;
#[cfg(any(target_os = "ios", test))]
mod ios_control_effects;
#[cfg(target_os = "ios")]
mod ios_controls;
#[cfg(any(target_os = "ios", test))]
mod ios_key_state;
#[cfg(target_os = "ios")]
mod ios_keyboard;
#[cfg(target_os = "ios")]
mod ios_pasteboard;
#[cfg(target_os = "ios")]
mod ios_pointer;
#[cfg(target_os = "ios")]
mod ios_window;
#[cfg(any(target_os = "macos", target_os = "ios"))]
mod macos_decoder;
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
mod mobile_render;
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
mod mobile_session;
#[cfg(target_os = "android")]
mod nsh_android;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod nsh_chrome;
mod nsh_controls;
mod nsh_keyboard;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod nsh_keyboard_focus;
#[cfg(target_env = "ohos")]
mod nsh_ohos;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod nsh_session_state;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod nsh_toolbar;
mod nsh_tsx;
mod nsh_ui;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod nsh_video;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod nsh_window;
#[cfg(target_env = "ohos")]
mod ohos;
#[cfg(target_env = "ohos")]
mod ohos_decoder;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
mod physical_input;
mod protocol;
mod pyrowave_decoder;
mod queue;
mod receive_health;
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
mod renderer;
mod rotation;
#[cfg(any(
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios",
    target_env = "ohos",
    test
))]
mod rtp_video;
mod session;
mod session_manager;
mod stream_stats;
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
mod touch_gesture;
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
pub mod window_branding;
#[cfg(target_os = "windows")]
mod windows_decoder;
mod yuv_pipeline;
#[cfg(all(
    test,
    not(target_env = "ohos"),
    any(target_os = "linux", target_os = "macos", target_os = "windows")
))]
mod yuv_pipeline_tests;
mod zoom;

use frame::{Frame, FramePixels, GpuTarget};
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
use std::io;

type Error = Box<dyn std::error::Error + Send + Sync>;

enum WindowEvent {
    Start {
        title: String,
        control: bool,
        #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
        codec: protocol::Codec,
    },
    FrameReady,
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    InputEnabled(bool),
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    Error(String),
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    Close,
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    Ui(protocol::UiState),
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    Connected(bool),
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    InputReady,
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    RemoteClipboard(String),
    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    SessionEnded,
}

#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
#[derive(Clone)]
pub(crate) struct WindowNotifier(async_channel::Sender<WindowEvent>);

#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
impl WindowNotifier {
    pub(crate) fn send_event(&self, event: WindowEvent) -> Result<(), Error> {
        self.0.try_send(event).map_err(|error| {
            // Never discard a control transition and keep running with stale
            // state. The window drains its bounded queue and closes on error.
            if error.is_full() {
                self.0.close();
            }
            "viewer closed".into()
        })
    }
}
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
pub(crate) type WindowNotifier = android::AndroidNotifier;

/// Open the native viewer and consume its Electron-owned JSON-lines control pipe.
/// Must run on the process's main thread for native window event-loop ownership.
#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
pub fn run() -> Result<(), Error> {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(io::stderr)
        .try_init();
    nsh_window::run()
}

#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
pub fn run() -> Result<(), Error> {
    Err("standalone binary execution is not used on mobile".into())
}
