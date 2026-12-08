//! Capture uses the same desktop backend selection as permissions and input.

use std::time::Duration;

use deskfleet_linux_desktop::{Backend, backend};

use crate::{AudioFrame, CaptureConfig, CaptureError, Display, Frame};

mod audio;
mod pulse;
mod wayland;
mod x11;

pub(crate) fn displays() -> Result<Vec<Display>, CaptureError> {
    match backend() {
        Backend::Wayland => wayland::displays(),
        Backend::X11 => x11::displays(),
        Backend::Unavailable => Err(CaptureError::Unsupported("no Linux desktop session")),
    }
}

/// Inspect the current user's default output monitor without recording.
#[must_use]
pub fn system_audio_supported() -> bool {
    backend() != Backend::Unavailable && audio::supported()
}

pub(crate) struct LinuxStream {
    video: DesktopVideo,
    audio: Option<audio::Capture>,
}

enum DesktopVideo {
    Wayland(wayland::WaylandStream),
    X11(x11::X11Stream),
}

impl LinuxStream {
    pub(crate) fn new(display: &Display, config: &CaptureConfig) -> Result<Self, CaptureError> {
        Self::open(display, config, false)
    }

    pub(crate) fn open(
        display: &Display,
        config: &CaptureConfig,
        prefer_va: bool,
    ) -> Result<Self, CaptureError> {
        let video = match backend() {
            Backend::Wayland => {
                wayland::WaylandStream::new(display, config, prefer_va).map(DesktopVideo::Wayland)
            }
            Backend::X11 => x11::X11Stream::new(display, config).map(DesktopVideo::X11),
            Backend::Unavailable => Err(CaptureError::Unsupported("no Linux desktop session")),
        }?;
        Ok(Self {
            video,
            audio: config
                .capture_audio
                .then(|| audio::Capture::new(config.audio_sample_rate, config.audio_channels)),
        })
    }

    pub(crate) fn is_va_capture(&self) -> bool {
        matches!(&self.video, DesktopVideo::Wayland(stream) if stream.is_va_capture())
    }

    pub(crate) fn fallback_to_bgra(&mut self) -> Result<bool, CaptureError> {
        match &mut self.video {
            DesktopVideo::Wayland(stream) => stream.fallback_to_bgra(),
            DesktopVideo::X11(_) => Ok(false),
        }
    }

    pub(crate) fn start(&self) -> Result<(), CaptureError> {
        match &self.video {
            DesktopVideo::Wayland(stream) => stream.start(),
            DesktopVideo::X11(stream) => stream.start(),
        }?;
        if let Some(audio) = &self.audio {
            audio.start();
        }
        Ok(())
    }

    pub(crate) fn stop(&self) -> Result<(), CaptureError> {
        if let Some(audio) = &self.audio {
            audio.stop();
        }
        match &self.video {
            DesktopVideo::Wayland(stream) => stream.stop(),
            DesktopVideo::X11(stream) => stream.stop(),
        }
    }

    pub(crate) fn poll_frame(&self) -> Result<Option<Frame>, CaptureError> {
        match &self.video {
            DesktopVideo::Wayland(stream) => stream.poll_frame(),
            DesktopVideo::X11(stream) => stream.poll_frame(),
        }
    }

    pub(crate) fn next_frame(&self) -> Result<Frame, CaptureError> {
        match &self.video {
            DesktopVideo::Wayland(stream) => stream.next_frame(),
            DesktopVideo::X11(stream) => stream.next_frame(),
        }
    }

    pub(crate) fn try_next_frame(&self) -> Result<Option<Frame>, CaptureError> {
        self.next_frame_timeout(Duration::ZERO)
    }

    pub(crate) fn next_frame_timeout(
        &self,
        timeout: Duration,
    ) -> Result<Option<Frame>, CaptureError> {
        match &self.video {
            DesktopVideo::Wayland(stream) => stream.next_frame_timeout(timeout),
            DesktopVideo::X11(stream) => stream.next_frame_timeout(timeout),
        }
    }

    pub(crate) fn next_audio_frame(&self) -> Result<AudioFrame, CaptureError> {
        self.audio
            .as_ref()
            .ok_or(CaptureError::Unsupported("audio capture is disabled"))?
            .next()
    }

    pub(crate) fn try_next_audio_frame(&self) -> Result<Option<AudioFrame>, CaptureError> {
        self.audio
            .as_ref()
            .ok_or(CaptureError::Unsupported("audio capture is disabled"))?
            .try_next()
    }

    pub(crate) fn has_audio(&self) -> bool {
        self.audio.is_some()
    }
}
