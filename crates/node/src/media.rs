use deskfleet_native::{android_emulator, media};
use napi::Result;
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

use crate::rtc::native_error;

/// One silent JPEG source shared by the registration's subscribers to this display.
#[napi]
pub struct DesktopPreview(media::DesktopPreview);

#[napi]
impl DesktopPreview {
    #[napi(constructor)]
    pub fn new(display_id: u32) -> Self {
        napi::bindgen_prelude::within_runtime_if_available(|| {
            Self(media::DesktopPreview::new(display_id))
        })
    }

    #[napi]
    pub async fn next_frame(&self) -> Result<Option<Buffer>> {
        self.0
            .next_frame()
            .await
            .map(|jpeg| jpeg.map(Buffer::from))
            .map_err(native_error)
    }

    #[napi]
    pub async fn stop(&self) -> Result<()> {
        self.0.stop().await.map_err(native_error)
    }
}

/// Capture sharing owned by one authorized machine registration.
#[napi]
#[derive(Default)]
pub struct DesktopStreamPool {
    pub(crate) inner: media::DesktopStreamPool,
}

#[napi]
impl DesktopStreamPool {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
}

#[napi(object)]
pub struct DisplayInfo {
    pub id: u32,
    pub name: Option<String>,
    pub display_number: Option<u32>,
    pub width: u32,
    pub height: u32,
    pub refresh_rate_hz: f64,
}

/// Probe whether the active `self` desktop backend carries system audio.
#[napi]
pub async fn desktop_audio_supported() -> bool {
    media::audio_supported().await
}

/// Probe the selected display's encoders on a worker thread.
#[napi]
pub async fn supported_video_codecs(display_id: u32) -> Result<Vec<String>> {
    media::supported_video_codecs(display_id)
        .await
        .map_err(native_error)
}

/// Enumerate capture displays only on explicit request.
#[napi]
pub async fn capture_displays() -> Result<Vec<DisplayInfo>> {
    Ok(media::displays()
        .await
        .map_err(native_error)?
        .into_iter()
        .map(|display| DisplayInfo {
            id: display.id,
            name: display.name,
            display_number: display.display_number,
            width: display.width,
            height: display.height,
            refresh_rate_hz: display.refresh_rate_hz,
        })
        .collect())
}

#[napi(object)]
pub struct AndroidEmulatorInfo {
    pub id: String,
    pub name: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub serial: Option<String>,
    pub grpc_port: Option<u32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub codecs: Vec<String>,
}

impl From<android_emulator::AndroidEmulatorInfo> for AndroidEmulatorInfo {
    fn from(info: android_emulator::AndroidEmulatorInfo) -> Self {
        Self {
            id: info.id,
            name: info.name,
            running: info.running,
            pid: info.pid,
            serial: info.serial,
            grpc_port: info.grpc_port.map(u32::from),
            width: info.width,
            height: info.height,
            codecs: info.codecs,
        }
    }
}

/// Discover running Android Emulators and installed AVDs on this host.
#[napi]
pub async fn list_android_emulators() -> Result<Vec<AndroidEmulatorInfo>> {
    Ok(android_emulator::list_emulators()
        .await
        .map_err(native_error)?
        .into_iter()
        .map(Into::into)
        .collect())
}

/// Start an installed Android AVD headless and wait until its gRPC endpoint is ready.
#[napi]
pub async fn start_android_emulator(avd_id: String) -> Result<AndroidEmulatorInfo> {
    android_emulator::start_emulator(avd_id)
        .await
        .map(Into::into)
        .map_err(native_error)
}

/// Gracefully shut down a running Android Emulator via gRPC.
#[napi]
pub async fn stop_android_emulator(id: String) -> Result<()> {
    android_emulator::stop_emulator(id)
        .await
        .map_err(native_error)
}

/// Stop every DeskFleet-spawned Android Emulator cleanly on daemon shutdown.
#[napi]
pub async fn stop_all_android_emulators() -> Result<u32> {
    let stopped = android_emulator::stop_all_emulators().await;
    Ok(u32::try_from(stopped).unwrap_or(u32::MAX))
}

/// Trigger a navigation/hardware action (`back`, `home`, `recents`, `power`, `rotate`).
#[napi]
pub async fn send_android_emulator_action(id: String, action: String) -> Result<()> {
    android_emulator::send_emulator_action(id, action)
        .await
        .map_err(native_error)
}

#[napi(object)]
pub struct DesktopConfig {
    pub display_id: u32,
    /// Optional running Android Emulator ID for emulator preview streaming.
    pub emulator_id: Option<String>,
    /// Enable mouse and keyboard input for this display after authorization.
    pub control: Option<bool>,
    pub force_codec: Option<bool>,
    pub fps: Option<f64>,
    /// Adaptive bitrate ceiling in bits/sec (default 8_000_000).
    pub bitrate_bps: Option<u32>,
    /// Optional hard peak; when set it becomes the adaptive ceiling.
    pub max_bitrate_bps: Option<u32>,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
}

impl From<DesktopConfig> for media::DesktopConfig {
    fn from(config: DesktopConfig) -> Self {
        Self {
            display_id: config.display_id,
            emulator_id: config.emulator_id,
            fps: config.fps.unwrap_or(60.0),
            bitrate_bps: config.bitrate_bps.unwrap_or(8_000_000),
            max_bitrate_bps: config.max_bitrate_bps.unwrap_or(0),
            max_width: config.max_width,
            max_height: config.max_height,
        }
    }
}
