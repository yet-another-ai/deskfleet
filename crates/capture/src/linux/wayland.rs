use std::cell::Cell;
use std::os::fd::OwnedFd;
use std::time::{Duration, Instant};

use deskfleet_gstreamer_media::{Capture, VaCapture};

use crate::surface::LinuxFrameStorage;
use crate::{CaptureConfig, CaptureError, Display, Frame, NativeSurface, PixelFormat};

pub(super) fn displays() -> Result<Vec<Display>, CaptureError> {
    deskfleet_wayland::sources()
        .map(|sources| {
            sources
                .into_iter()
                .map(|source| Display {
                    id: source.id,
                    name: source.name,
                    display_number: Some(source.display_number),
                    // Portal dimensions are logical. Captured Frame dimensions come
                    // from negotiated PipeWire pixels and supersede these for encoding.
                    width: source.width,
                    height: source.height,
                    refresh_rate_hz: 0.0,
                })
                .collect()
        })
        .map_err(|error| CaptureError::Platform(error.to_string()))
}

enum VideoCapture {
    Wlr(Box<deskfleet_wayland::WlrCapture>),
    Bgra(Capture),
    Va(VaCapture),
}

impl VideoCapture {
    fn open_bgra(source_id: u32, fps: f64) -> Result<Self, CaptureError> {
        let (remote, source) = open_remote(source_id)?;
        Capture::new(remote, source.node_id, source.pipewire_serial, fps)
            .map(Self::Bgra)
            .map_err(map_error)
    }

    fn stop(&self) -> Result<(), CaptureError> {
        match self {
            Self::Wlr(capture) => {
                capture.stop();
                Ok(())
            }
            Self::Bgra(capture) => capture.stop().map_err(map_error),
            Self::Va(capture) => capture.stop().map_err(map_error),
        }
    }

    fn pull(&self, timeout: Duration, origin: Instant) -> Result<Option<Frame>, CaptureError> {
        // One clock covers the original stream and any subsequent BGRA fallback.
        let timestamp = || u64::try_from(origin.elapsed().as_nanos()).unwrap_or(u64::MAX);
        match self {
            Self::Wlr(capture) => capture
                .next_frame(timeout, origin)
                .map_err(|error| match error {
                    deskfleet_wayland::Error::Stopped | deskfleet_wayland::Error::StaleSource => {
                        CaptureError::StreamEnded
                    }
                    error => CaptureError::Platform(error.to_string()),
                })?
                .map(|frame| {
                    let stride = frame
                        .width
                        .checked_mul(4)
                        .ok_or(CaptureError::InvalidConfig("captured row is too large"))?;
                    Ok(Frame::new(
                        frame.width,
                        frame.height,
                        stride,
                        PixelFormat::Bgra8,
                        frame.timestamp_ns,
                        NativeSurface {
                            inner: frame.pixels.into(),
                        },
                    ))
                })
                .transpose(),
            Self::Va(capture) => Ok(capture
                .next_frame(timeout)
                .map_err(map_error)?
                .map(|frame| {
                    Frame::new(
                        frame.width,
                        frame.height,
                        0,
                        PixelFormat::Nv12,
                        timestamp(),
                        NativeSurface {
                            inner: LinuxFrameStorage::Va(frame),
                        },
                    )
                })),
            Self::Bgra(capture) => capture
                .next_frame(timeout)
                .map_err(map_error)?
                .map(|frame| {
                    let stride = frame
                        .width
                        .checked_mul(4)
                        .ok_or(CaptureError::InvalidConfig("captured row is too large"))?;
                    Ok(Frame::new(
                        frame.width,
                        frame.height,
                        stride,
                        PixelFormat::Bgra8,
                        timestamp(),
                        NativeSurface {
                            inner: frame.pixels.into(),
                        },
                    ))
                })
                .transpose(),
        }
    }
}

fn open_remote(source_id: u32) -> Result<(OwnedFd, deskfleet_wayland::Source), CaptureError> {
    // Each pipewiresrc consumes a separate PipeWire protocol connection.
    deskfleet_wayland::open_pipewire(source_id)
        .map_err(|error| CaptureError::Platform(error.to_string()))
}

pub(crate) struct WaylandStream {
    capture: VideoCapture,
    first_frame: Cell<Option<Frame>>,
    stopped: Cell<bool>,
    source_id: u32,
    origin: Instant,
    fps: f64,
    frame_period: Duration,
}

impl WaylandStream {
    pub(super) fn new(
        display: &Display,
        config: &CaptureConfig,
        prefer_va: bool,
    ) -> Result<Self, CaptureError> {
        if config.width.is_some() || config.height.is_some() {
            return Err(CaptureError::Unsupported("resizing Wayland capture"));
        }
        let origin = Instant::now();
        let build = |capture| Self {
            capture,
            first_frame: Cell::new(None),
            stopped: Cell::new(false),
            source_id: display.id,
            origin,
            fps: config.fps,
            frame_period: Duration::from_secs_f64(1.0 / config.fps),
        };
        match deskfleet_wayland::open_wlr_capture(display.id, config.fps, config.show_cursor) {
            Ok(capture) => return Ok(build(VideoCapture::Wlr(Box::new(capture)))),
            Err(deskfleet_wayland::Error::Unavailable(_)) => {}
            Err(error) => return Err(CaptureError::Platform(error.to_string())),
        }
        if !config.show_cursor {
            return Err(CaptureError::Unsupported(
                "hiding the authorized Wayland cursor",
            ));
        }
        if prefer_va && VaCapture::available() {
            // Some drivers advertise a DMA-BUF modifier they then fail to import.
            // Retry with a system-memory upload to the same GPU conversion path.
            for open in [VaCapture::new, VaCapture::new_system_memory] {
                let (remote, source) = open_remote(display.id)?;
                let candidate = open(remote, source.node_id, source.pipewire_serial, config.fps)
                    .map_err(map_error)
                    .and_then(|capture| build(VideoCapture::Va(capture)).with_first_frame());
                match candidate {
                    Ok(stream) => return Ok(stream),
                    Err(error) => tracing::debug!(%error, "Wayland VA capture negotiation failed"),
                }
                // A fresh remote may only refer to this exact source in the same grant.
                ensure_authorized(display.id)?;
            }
        }
        Ok(build(VideoCapture::open_bgra(display.id, config.fps)?))
    }

    fn with_first_frame(self) -> Result<Self, CaptureError> {
        // PLAYING is asynchronous. Keep the first negotiated frame for the
        // consumer in case the compositor has no more damage to send.
        let frame = self
            .next_frame_timeout(Duration::from_secs(2))?
            .ok_or_else(|| {
                CaptureError::Platform("VA capture did not deliver its first frame".into())
            })?;
        self.first_frame.set(Some(frame));
        Ok(self)
    }

    pub(super) fn is_va_capture(&self) -> bool {
        !self.stopped.get() && matches!(self.capture, VideoCapture::Va(_))
    }

    pub(super) fn fallback_to_bgra(&mut self) -> Result<bool, CaptureError> {
        if !self.is_va_capture() {
            return Ok(false);
        }
        self.ensure_source()?;
        self.stop()?;
        self.capture = VideoCapture::open_bgra(self.source_id, self.fps)?;
        self.stopped.set(false);
        Ok(true)
    }

    pub(super) fn start(&self) -> Result<(), CaptureError> {
        self.ensure_source()
    }

    fn ensure_source(&self) -> Result<(), CaptureError> {
        ensure_authorized(self.source_id).inspect_err(|_| {
            let _ = self.stop();
        })
    }

    pub(super) fn stop(&self) -> Result<(), CaptureError> {
        self.stopped.set(true);
        self.first_frame.take();
        self.capture.stop()
    }

    pub(super) fn poll_frame(&self) -> Result<Option<Frame>, CaptureError> {
        self.next_frame_timeout(self.frame_period.min(Duration::from_millis(100)))
    }

    pub(super) fn next_frame(&self) -> Result<Frame, CaptureError> {
        loop {
            if let Some(frame) = self.poll_frame()? {
                return Ok(frame);
            }
        }
    }

    pub(super) fn next_frame_timeout(
        &self,
        timeout: Duration,
    ) -> Result<Option<Frame>, CaptureError> {
        let deadline = Instant::now()
            .checked_add(timeout)
            .ok_or(CaptureError::InvalidConfig("capture timeout is too large"))?;
        loop {
            self.ensure_source()?;
            if let Some(first) = self.first_frame.take() {
                return Ok(Some(first));
            }
            // Bound each read so portal closure/revocation is observed even while
            // the compositor stops producing video (for example when locked).
            let remaining = deadline.saturating_duration_since(Instant::now());
            let frame = self
                .capture
                .pull(remaining.min(Duration::from_millis(100)), self.origin);
            self.ensure_source()?;
            let frame = frame?;
            if frame.is_some() || Instant::now() >= deadline {
                return Ok(frame);
            }
        }
    }
}

fn ensure_authorized(source_id: u32) -> Result<(), CaptureError> {
    let sources = deskfleet_wayland::sources().map_err(|error| match error {
        deskfleet_wayland::Error::PermissionDenied => CaptureError::PermissionDenied,
        error => CaptureError::Platform(error.to_string()),
    })?;
    if sources.iter().any(|source| source.id == source_id) {
        Ok(())
    } else {
        Err(CaptureError::StreamEnded)
    }
}

fn map_error(error: deskfleet_gstreamer_media::Error) -> CaptureError {
    match error {
        deskfleet_gstreamer_media::Error::Ended => CaptureError::StreamEnded,
        error => CaptureError::Platform(error.to_string()),
    }
}
