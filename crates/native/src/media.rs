//! On-demand capture → hardware encode → WebRTC, adapted from desk-fleet's streamer.
//!
//! Each shared capture source and its encoders live on one worker thread. Only
//! encoded packets cross the bounded broadcast queue; surfaces stay in Rust.

use std::sync::Arc;
use std::time::Duration;

use deskfleet_capture::{CaptureError, Display};
use deskfleet_encoder::{Codec, EncoderError};

pub(crate) mod pipeline;
use pipeline::{CaptureBatch, CapturePipeline};
pub(crate) mod budget;
use budget::CaptureBudget;
mod keyframes;
pub(crate) mod preview;
pub use preview::DesktopPreview;
mod shared;
pub use shared::{DesktopStream, DesktopStreamPool};

// Leave room for slow hardware startup within the caller's separate 45-second media-start budget.
const FIRST_FRAME_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum MediaError {
    #[error("invalid media configuration: {0}")]
    InvalidConfig(&'static str),
    #[error("display {0} was not found")]
    DisplayNotFound(u32),
    #[error(transparent)]
    Capture(#[from] CaptureError),
    #[error(transparent)]
    Encoder(#[from] EncoderError),
    /// The negotiated video encoder failed. Audio encoder failures stay on [`Self::Encoder`].
    #[error(transparent)]
    VideoEncoder(EncoderError),
    #[error("media worker failed: {0}")]
    Worker(#[from] tokio::task::JoinError),
    #[error("cannot open Screen Recording settings: {0}")]
    PermissionSettings(#[source] std::io::Error),
    #[error("media transport failed: {0}")]
    Transport(String),
    #[error("Windows desktop service: {message}")]
    Service { message: String, encoder: bool },
    #[error("media worker stopped during startup")]
    Startup,
    /// A source failure is shared by all subscribers without losing its classification.
    #[error(transparent)]
    Shared(Arc<MediaError>),
    #[error("capture and encoding did not produce the first video packet within 30 seconds")]
    FirstFrameTimeout,
    /// The video encoder was open but never emitted a packet. Capture that never
    /// produces a frame stays [`Self::FirstFrameTimeout`].
    #[error("the video encoder produced no first packet within 30 seconds")]
    EncoderStall,
}

impl MediaError {
    /// Encoder failures skip a codec.
    pub(crate) fn fallback_reason(&self) -> Option<&'static str> {
        match self {
            Self::VideoEncoder(_) | Self::EncoderStall | Self::Service { encoder: true, .. } => {
                Some("encoder")
            }
            Self::Shared(error) => error.fallback_reason(),
            _ => None,
        }
    }
}

/// Report whether the active `self` desktop backend carries system audio.
pub async fn audio_supported() -> bool {
    #[cfg(target_os = "linux")]
    if crate::android_scrcpy::is_configured() {
        return false;
    }
    match crate::screen_bridge::supported().await {
        Ok(Some(_)) => return false,
        Ok(None) => {}
        Err(error) => {
            tracing::warn!(%error, "screen bridge support probe failed during audio check");
        }
    }
    platform_audio_supported().await
}

async fn platform_audio_supported() -> bool {
    #[cfg(target_os = "linux")]
    {
        match tokio::task::spawn_blocking(deskfleet_capture::linux_audio_supported).await {
            Ok(supported) => supported,
            Err(error) => {
                tracing::warn!(%error, "Linux audio support probe task failed");
                false
            }
        }
    }
    #[cfg(windows)]
    {
        match tokio::task::spawn_blocking(|| match crate::windows_desktop::Client::connect() {
            Ok(Some(mut client)) => match client.audio_supported() {
                Ok(supported) => supported,
                Err(error) => {
                    tracing::warn!(%error, "Windows desktop service audio support probe failed");
                    false
                }
            },
            Ok(None) => deskfleet_capture::windows_audio_supported(),
            Err(error) => {
                tracing::warn!(%error, "Windows desktop service connect failed during audio check");
                false
            }
        })
        .await
        {
            Ok(supported) => supported,
            Err(error) => {
                tracing::warn!(%error, "Windows audio support probe task failed");
                false
            }
        }
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        cfg!(target_os = "macos")
    }
}

/// Video codec support is probed only when explicitly requested.
pub async fn supported_video_codecs(display_id: u32) -> Result<Vec<String>, MediaError> {
    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "linux")]
        if crate::android_scrcpy::is_configured() {
            return crate::android_scrcpy::supported_video_codecs_sync(display_id);
        }
        if let Some(codecs) = crate::screen_bridge::supported_video_codecs_sync(display_id)? {
            return Ok(codecs);
        }
        #[cfg(windows)]
        if let Some(mut client) = crate::windows_desktop::Client::connect()? {
            return client.codecs(display_id);
        }
        if !deskfleet_capture::displays()?
            .iter()
            .any(|display| display.id == display_id)
        {
            return Err(MediaError::DisplayNotFound(display_id));
        }
        Ok(deskfleet_encoder::supported_codecs(display_id)?
            .into_iter()
            .map(|codec| codec.as_str().to_owned())
            .collect())
    })
    .await?
}

/// Enumerating displays can require a graphical session and capture permission.
pub async fn displays() -> Result<Vec<Display>, MediaError> {
    #[cfg(target_os = "linux")]
    if !crate::android_scrcpy::is_configured()
        && !crate::screen_bridge::has_self_bridge_candidate()
        && deskfleet_linux_desktop::backend() == deskfleet_linux_desktop::Backend::Wayland
    {
        deskfleet_wayland::restore_access()
            .await
            .map_err(|error| CaptureError::Platform(error.to_string()))?;
    }
    tokio::task::spawn_blocking(|| {
        #[cfg(target_os = "linux")]
        if crate::android_scrcpy::is_configured() {
            return Ok(crate::android_scrcpy::displays_sync()?);
        }
        if let Some(displays) = crate::screen_bridge::displays_sync()? {
            return Ok(displays);
        }
        #[cfg(windows)]
        if let Some(mut client) = crate::windows_desktop::Client::connect()? {
            return client.displays();
        }
        Ok(deskfleet_capture::displays()?)
    })
    .await?
}

/// Check capture permission on a worker without prompting or starting capture.
///
/// Returns `None` on platforms without an upfront permission request.
///
/// # Errors
/// Returns an error if the permission worker fails.
pub async fn check_screen_capture_access() -> Result<Option<bool>, MediaError> {
    if let Some(access) = crate::screen_bridge::check_access()
        .await
        .map_err(CaptureError::Platform)?
    {
        return Ok(Some(access.screen_capture));
    }
    Ok(tokio::task::spawn_blocking(deskfleet_capture::check_screen_capture_access).await?)
}

/// Request capture permission on a worker without starting capture or encoders.
/// Opens the macOS privacy pane when access remains denied.
///
/// Returns `None` on platforms without an upfront permission request.
///
/// # Errors
///
/// Returns an error if the permission worker or System Settings fails.
pub async fn request_screen_capture_access() -> Result<Option<bool>, MediaError> {
    if let Some(access) = crate::screen_bridge::check_access()
        .await
        .map_err(CaptureError::Platform)?
    {
        return Ok(Some(access.screen_capture));
    }
    tokio::task::spawn_blocking(|| {
        let granted = deskfleet_capture::request_screen_capture_access();
        #[cfg(target_os = "macos")]
        if granted == Some(false) {
            crate::permission_settings::open("Privacy_ScreenCapture")
                .map_err(MediaError::PermissionSettings)?;
        }
        Ok(granted)
    })
    .await?
}

#[derive(Debug, Clone)]
#[cfg_attr(any(windows, test), derive(serde::Serialize, serde::Deserialize))]
pub struct DesktopConfig {
    pub display_id: u32,
    /// Optional running Android Emulator ID; when set, captures the emulator via
    /// gRPC instead of a host physical display.
    #[cfg_attr(any(windows, test), serde(default))]
    pub emulator_id: Option<String>,
    pub fps: f64,
    /// Adaptive bitrate ceiling in bits/sec (default 8 Mbps). GCC/TWCC targets
    /// are clamped to this value before live encoder updates.
    pub bitrate_bps: u32,
    /// Optional hard peak bitrate. When non-zero it becomes the adaptive ceiling
    /// (and must be ≥ [`Self::bitrate_bps`]).
    pub max_bitrate_bps: u32,
    pub max_width: Option<u32>,
    pub max_height: Option<u32>,
}

impl DesktopConfig {
    pub(crate) fn validate(&self) -> Result<(), MediaError> {
        if !self.fps.is_finite() || !(1.0..=240.0).contains(&self.fps) {
            return Err(MediaError::InvalidConfig("fps must be between 1 and 240"));
        }
        if self.bitrate_bps == 0
            || (self.max_bitrate_bps != 0 && self.max_bitrate_bps < self.bitrate_bps)
        {
            return Err(MediaError::InvalidConfig(
                "bitrate must be positive and no greater than the nonzero maximum",
            ));
        }
        match (self.max_width, self.max_height) {
            (None, None) | (Some(2..), Some(2..)) => {}
            _ => {
                return Err(MediaError::InvalidConfig(
                    "both video bounds must be at least 2",
                ));
            }
        }
        Ok(())
    }

    /// Ceiling for congestion-driven encoder bitrate updates.
    pub(crate) fn bitrate_ceiling(&self) -> u32 {
        crate::rtc::bitrate_ceiling(self.bitrate_bps, self.max_bitrate_bps)
    }

    /// Fit within the requested box without upscaling; hardware codecs use even dimensions.
    pub(crate) fn output_dimensions(&self, width: u32, height: u32) -> (u32, u32) {
        let (Some(max_width), Some(max_height)) = (self.max_width, self.max_height) else {
            return (width, height);
        };
        fit_dimensions(width, height, max_width, max_height)
    }
}

fn fit_dimensions(width: u32, height: u32, max_width: u32, max_height: u32) -> (u32, u32) {
    let width = u64::from(width.max(2));
    let height = u64::from(height.max(2));
    let max_width = u64::from(max_width).min(width);
    let max_height = u64::from(max_height).min(height);
    let (width, height) = if max_width * height <= max_height * width {
        (max_width, height * max_width / width)
    } else {
        (width * max_height / height, max_height)
    };
    // Each result is bounded by its original u32 input.
    (((width as u32) & !1).max(2), ((height as u32) & !1).max(2))
}

#[derive(Clone)]
pub(crate) enum Packet {
    /// Encoded access unit, duration, capture timestamp, and decoder entry-point flag.
    Video(bytes::Bytes, Duration, u64, bool),
    /// Opus payload, PCM duration, and timestamp on the source's audio clock.
    Audio(bytes::Bytes, Duration, u64),
}

enum CaptureSource {
    Local(Box<CapturePipeline>),
    Emulator(Box<crate::android_emulator::EmulatorCapture>),
    #[cfg(target_os = "linux")]
    Android(Box<crate::android_scrcpy::ScrcpyCapture>),
    Bridge(crate::screen_bridge::ScreenBridgeCapture),
    #[cfg(windows)]
    Service(crate::windows_desktop::Client),
}

impl CaptureSource {
    fn open(
        config: DesktopConfig,
        codec: Codec,
        audio: bool,
        runtime: tokio::runtime::Handle,
    ) -> Result<Self, MediaError> {
        if let Some(emulator_id) = config.emulator_id.clone() {
            return Ok(Self::Emulator(Box::new(
                crate::android_emulator::EmulatorCapture::open(
                    &emulator_id,
                    config,
                    codec,
                    audio,
                    runtime,
                )?,
            )));
        }
        #[cfg(target_os = "linux")]
        if crate::android_scrcpy::is_configured() {
            return Ok(Self::Android(Box::new(
                crate::android_scrcpy::ScrcpyCapture::open(config, codec, audio)?,
            )));
        }
        if let Some(bridge) =
            crate::screen_bridge::ScreenBridgeCapture::open_self(&config, codec, audio)?
        {
            return Ok(Self::Bridge(bridge));
        }
        #[cfg(windows)]
        if let Some(mut client) = crate::windows_desktop::Client::connect()? {
            client.start(config, codec, audio)?;
            return Ok(Self::Service(client));
        }
        Ok(Self::Local(Box::new(CapturePipeline::new(
            config, codec, audio,
        )?)))
    }

    fn poll(
        &mut self,
        keyframe: bool,
        budget: Option<CaptureBudget>,
        video_paused: bool,
    ) -> Result<CaptureBatch, MediaError> {
        match self {
            Self::Local(pipeline) => {
                if let Some(budget) = budget {
                    pipeline.apply_budget(budget)?;
                }
                pipeline.poll(keyframe, video_paused)
            }
            Self::Emulator(client) => {
                if let Some(budget) = budget {
                    client.apply_budget(budget)?;
                }
                client.poll(keyframe, video_paused)
            }
            #[cfg(target_os = "linux")]
            // Upstream scrcpy exposes bitrate only at server launch. Preserve
            // its configured fixed rate; it has no live retarget command here.
            Self::Android(client) => client.poll(keyframe, video_paused),
            Self::Bridge(client) => client.poll(
                keyframe,
                budget.map(|budget| f64::from(budget.video_bps)),
                video_paused,
            ),
            #[cfg(windows)]
            Self::Service(client) => client.poll(keyframe, budget, video_paused),
        }
    }

    fn stop(self) -> Result<(), MediaError> {
        match self {
            Self::Local(pipeline) => (*pipeline).stop(),
            Self::Emulator(client) => (*client).stop(),
            #[cfg(target_os = "linux")]
            Self::Android(client) => (*client).stop(),
            Self::Bridge(client) => client.stop(),
            #[cfg(windows)]
            Self::Service(mut client) => client.stop(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_settings_fail_before_capture() {
        let mut config = DesktopConfig {
            display_id: 0,
            emulator_id: None,
            fps: 60.0,
            bitrate_bps: 8_000_000,
            max_bitrate_bps: 0,
            max_width: None,
            max_height: None,
        };
        for fps in [f64::NAN, f64::INFINITY, 0.0, -1.0, 241.0] {
            config.fps = fps;
            assert!(config.validate().is_err());
        }
        config.fps = 60.0;
        config.max_bitrate_bps = 1;
        assert!(config.validate().is_err());
        config.max_bitrate_bps = 0;
        assert!(config.validate().is_ok());
        config.max_width = Some(320);
        assert!(config.validate().is_err());
        config.max_height = Some(1);
        assert!(config.validate().is_err());
        config.max_height = Some(180);
        assert!(config.validate().is_ok());
    }

    #[test]
    fn preview_dimensions_fit_landscape_portrait_and_small_displays() {
        let config = DesktopConfig {
            display_id: 0,
            emulator_id: None,
            fps: 1.0,
            bitrate_bps: 150_000,
            max_bitrate_bps: 0,
            max_width: Some(320),
            max_height: Some(180),
        };
        assert_eq!(config.output_dimensions(3840, 2160), (320, 180));
        assert_eq!(config.output_dimensions(1920, 1200), (288, 180));
        assert_eq!(config.output_dimensions(1080, 1920), (100, 180));
        assert_eq!(config.output_dimensions(101, 77), (100, 76));
        assert_eq!(config.output_dimensions(6400, 1080), (320, 54));
        assert_eq!(config.output_dimensions(u32::MAX, u32::MAX), (180, 180));
    }

    #[test]
    fn only_video_encoder_failures_name_another_codec() {
        use deskfleet_encoder::EncoderError;

        assert_eq!(
            MediaError::VideoEncoder(EncoderError::Unsupported("nvenc")).fallback_reason(),
            Some("encoder")
        );
        assert_eq!(MediaError::EncoderStall.fallback_reason(), Some("encoder"));
        assert_eq!(
            MediaError::Encoder(EncoderError::Unsupported("opus")).fallback_reason(),
            None
        );
        for error in [
            MediaError::FirstFrameTimeout,
            MediaError::DisplayNotFound(1),
            MediaError::Transport("write failed".to_owned()),
            MediaError::Startup,
            MediaError::InvalidConfig("fps must be between 1 and 240"),
        ] {
            assert_eq!(error.fallback_reason(), None);
        }
    }
}
