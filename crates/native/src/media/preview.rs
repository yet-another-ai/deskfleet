//! A registration owns one source per subscribed display. Only compressed
//! thumbnails leave the capture worker, and slow consumers see the latest one.

use std::sync::mpsc;
use std::time::{Duration, Instant};

use deskfleet_capture::CaptureError;
#[cfg(not(windows))]
use deskfleet_capture::{CaptureConfig, CaptureStream, FrameScaler};
use jpeg_encoder::{ColorType, Encoder};
use tokio::sync::{Mutex, watch};
use tokio::task::JoinHandle;

use super::{FIRST_FRAME_TIMEOUT, MediaError, fit_dimensions};

pub(crate) const MAX_JPEG_BYTES: usize = 64 * 1024;
const PERIOD: Duration = Duration::from_secs(1);

/// One silent JPEG source. Dropping the last handle also stops its capture worker.
pub struct DesktopPreview {
    stop: mpsc::SyncSender<()>,
    frames: Mutex<watch::Receiver<Vec<u8>>>,
    worker: Mutex<Option<JoinHandle<Result<(), MediaError>>>>,
}

impl DesktopPreview {
    /// Keep OS capture on one blocking worker for the lifetime of the display.
    pub fn new(display_id: u32) -> Self {
        let (stop, cancelled) = mpsc::sync_channel(1);
        let (updates, frames) = watch::channel(Vec::new());
        let worker = tokio::task::spawn_blocking(move || run(display_id, &cancelled, &updates));
        Self {
            stop,
            frames: Mutex::new(frames),
            worker: Mutex::new(Some(worker)),
        }
    }

    /// Wait for a new thumbnail. Returns None after an explicit stop.
    pub async fn next_frame(&self) -> Result<Option<Vec<u8>>, MediaError> {
        let mut frames = self.frames.lock().await;
        if frames.changed().await.is_err() || frames.has_changed().is_err() {
            // A closed publisher invalidates even an unread frame on desktop change.
            self.finished().await?;
            return Ok(None);
        }
        Ok(Some(frames.borrow_and_update().clone()))
    }

    /// Interrupt the cadence wait and acknowledge release of desktop resources.
    pub async fn stop(&self) -> Result<(), MediaError> {
        let _ = self.stop.try_send(());
        self.finished().await
    }

    async fn finished(&self) -> Result<(), MediaError> {
        let mut worker = self.worker.lock().await;
        let Some(done) = worker.as_mut() else {
            return Ok(());
        };
        let result = done.await;
        *worker = None;
        result?
    }
}

fn run(
    display_id: u32,
    cancelled: &mpsc::Receiver<()>,
    updates: &watch::Sender<Vec<u8>>,
) -> Result<(), MediaError> {
    if !matches!(cancelled.try_recv(), Err(mpsc::TryRecvError::Empty)) {
        return Ok(());
    }
    // Encoded-only backends own the display. Never substitute the host's screen.
    #[cfg(target_os = "linux")]
    if crate::android_scrcpy::is_configured() {
        return Err(CaptureError::Unsupported("JPEG preview for scrcpy").into());
    }
    if crate::screen_bridge::displays_sync()?.is_some() {
        return Err(CaptureError::Unsupported("JPEG preview for the screen bridge").into());
    }
    #[cfg(windows)]
    if let Some(mut service) = crate::windows_desktop::Client::connect()? {
        service.start_preview(display_id)?;
        let result = stream(cancelled, updates, || service.poll_preview());
        return result.and(service.stop());
    }
    let mut capture = PreviewCapture::new(display_id)?;
    let result = stream(cancelled, updates, || capture.poll());
    result.and(capture.stop())
}

fn stream(
    cancelled: &mpsc::Receiver<()>,
    updates: &watch::Sender<Vec<u8>>,
    mut poll: impl FnMut() -> Result<Option<Vec<u8>>, MediaError>,
) -> Result<(), MediaError> {
    let deadline = Instant::now() + FIRST_FRAME_TIMEOUT;
    let mut next = Instant::now();
    while matches!(
        cancelled.recv_timeout(next.saturating_duration_since(Instant::now())),
        Err(mpsc::RecvTimeoutError::Timeout)
    ) {
        if updates.borrow().is_empty() && Instant::now() >= deadline {
            return Err(MediaError::FirstFrameTimeout);
        }
        next = Instant::now() + PERIOD;
        if let Some(jpeg) = poll()? {
            updates.send_replace(jpeg);
        }
    }
    Ok(())
}

pub(crate) struct PreviewCapture {
    #[cfg(windows)]
    capture: deskfleet_capture::ThumbnailCapture,
    #[cfg(windows)]
    size: (u32, u32),
    #[cfg(not(windows))]
    capture: CaptureStream,
    #[cfg(not(windows))]
    scaler: FrameScaler,
    last: Vec<u8>,
}

fn dimensions(width: u32, height: u32) -> (u32, u32) {
    fit_dimensions(width, height, 320, 180)
}

impl PreviewCapture {
    pub(crate) fn new(display_id: u32) -> Result<Self, MediaError> {
        let display = deskfleet_capture::displays()?
            .into_iter()
            .find(|display| display.id == display_id)
            .ok_or(MediaError::DisplayNotFound(display_id))?;
        #[cfg(windows)]
        {
            Ok(Self {
                size: dimensions(display.width, display.height),
                capture: deskfleet_capture::ThumbnailCapture::new(display)?,
                last: Vec::new(),
            })
        }
        #[cfg(not(windows))]
        {
            // Request BGRA even on Wayland: VA surfaces have no CPU readback.
            let capture = deskfleet_capture::create_capture_stream(
                &display,
                &CaptureConfig {
                    fps: 1.0,
                    #[cfg(target_os = "macos")]
                    width: Some(dimensions(display.width, display.height).0),
                    #[cfg(target_os = "macos")]
                    height: Some(dimensions(display.width, display.height).1),
                    ..CaptureConfig::default()
                },
            )?;
            Ok(Self {
                capture,
                scaler: FrameScaler::default(),
                last: Vec::new(),
            })
        }
    }

    pub(crate) fn poll(&mut self) -> Result<Option<Vec<u8>>, MediaError> {
        #[cfg(windows)]
        let (pixels, width, height) = {
            let (width, height) = self.size;
            (
                self.capture.bgra(width as u16, height as u16)?,
                width,
                height,
            )
        };
        #[cfg(not(windows))]
        let (pixels, width, height) = {
            let Some(frame) = self.capture.poll_frame()? else {
                return Ok(None);
            };
            let (width, height) = dimensions(frame.width, frame.height);
            let frame = self.scaler.resize(frame, width, height)?;
            let pixels = frame.copy_pixels()?;
            #[cfg(target_os = "macos")]
            // IOSurface preserves row padding.
            let pixels = packed_bgra(pixels, width, height, frame.stride)?;
            (pixels, width, height)
        };
        let jpeg = encode(&pixels, width, height)?;
        if jpeg == self.last {
            return Ok(None);
        }
        self.last.clone_from(&jpeg);
        Ok(Some(jpeg))
    }

    pub(crate) fn stop(&self) -> Result<(), MediaError> {
        #[cfg(not(windows))]
        self.capture.stop()?;
        Ok(())
    }
}

#[cfg(any(target_os = "macos", test))]
fn packed_bgra(
    mut pixels: Vec<u8>,
    width: u32,
    height: u32,
    stride: u32,
) -> Result<Vec<u8>, MediaError> {
    let row = width as usize * 4;
    let stride = stride as usize;
    if stride < row || pixels.len() < stride * height as usize {
        return Err(MediaError::InvalidConfig("invalid BGRA preview layout"));
    }
    if row != stride {
        for y in 1..height as usize {
            pixels.copy_within(y * stride..y * stride + row, y * row);
        }
        pixels.truncate(row * height as usize);
    }
    Ok(pixels)
}

fn encode(pixels: &[u8], width: u32, height: u32) -> Result<Vec<u8>, MediaError> {
    let mut jpeg = Vec::new();
    for quality in [75, 50] {
        jpeg.clear();
        Encoder::new(&mut jpeg, quality)
            .encode(pixels, width as u16, height as u16, ColorType::Bgra)
            .map_err(|error| CaptureError::Platform(error.to_string()))?;
        if jpeg.len() <= MAX_JPEG_BYTES {
            return Ok(jpeg);
        }
    }
    Err(MediaError::InvalidConfig("JPEG preview exceeds its limit"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iosurface_row_padding_does_not_shift_pixels() {
        let pixels = vec![1, 2, 3, 4, 0, 0, 0, 0, 5, 6, 7, 8, 0, 0, 0, 0];
        assert_eq!(
            packed_bgra(pixels, 1, 2, 8).unwrap(),
            [1, 2, 3, 4, 5, 6, 7, 8]
        );
    }

    #[test]
    fn one_noisy_frame_fits_in_the_preview_stream_limit() {
        use rand::{Rng, SeedableRng, rngs::StdRng};
        let mut pixels = vec![0u8; 320 * 180 * 4];
        StdRng::seed_from_u64(1).fill_bytes(&mut pixels);
        let jpeg = encode(&pixels, 320, 180).unwrap();
        assert!(jpeg.starts_with(&[0xff, 0xd8]));
        assert!(jpeg.ends_with(&[0xff, 0xd9]));
        assert!(jpeg.len() <= MAX_JPEG_BYTES);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires an interactive Windows desktop with DXGI access"]
    fn jpeg_coexists_with_full_resolution_dxgi_on_the_same_display() {
        let display = deskfleet_capture::displays().unwrap().remove(0);
        let mut preview = PreviewCapture::new(display.id).unwrap();
        assert!(preview.poll().unwrap().is_some());
        let desktop =
            deskfleet_capture::create_capture_stream(&display, &Default::default()).unwrap();
        let deadline = Instant::now() + FIRST_FRAME_TIMEOUT;
        let frame = loop {
            if let Some(frame) = desktop.poll_frame().unwrap() {
                break frame;
            }
            assert!(Instant::now() < deadline);
        };
        assert_eq!(frame.width * frame.height, display.width * display.height);
        preview.poll().unwrap();
        preview.stop().unwrap();
        let mut replacement = PreviewCapture::new(display.id).unwrap();
        assert!(replacement.poll().unwrap().is_some());
        desktop.stop().unwrap();
        replacement.poll().unwrap();
        replacement.stop().unwrap();
    }

    #[test]
    fn dropping_subscription_interrupts_the_capture_loop() {
        let (stop, cancelled) = mpsc::sync_channel(1);
        let (updates, frames) = watch::channel(Vec::new());
        let mut stop = Some(stop);
        stream(&cancelled, &updates, || {
            drop(stop.take().unwrap());
            Ok(Some(vec![1]))
        })
        .unwrap();
        assert_eq!(*frames.borrow(), [1]);
    }

    #[test]
    #[ignore = "requires an interactive desktop with screen capture access"]
    fn capture_live_preview() {
        let displays = deskfleet_capture::displays().unwrap();
        assert!(!displays.is_empty());
        for display in displays {
            let mut source = PreviewCapture::new(display.id).unwrap();
            let start = Instant::now();
            let bytes = loop {
                if let Some(jpeg) = source.poll().unwrap() {
                    break jpeg;
                }
                assert!(start.elapsed() < FIRST_FRAME_TIMEOUT);
            };
            source.stop().unwrap();
            let (width, height) = dimensions(display.width, display.height);
            assert!(bytes.starts_with(&[0xff, 0xd8]));
            assert!(bytes.ends_with(&[0xff, 0xd9]));
            assert!(bytes.windows(9).any(|header| {
                header.starts_with(&[0xff, 0xc0])
                    && header[5..7] == (height as u16).to_be_bytes()
                    && header[7..9] == (width as u16).to_be_bytes()
            }));
            eprintln!(
                "{}x{} to {width}x{height} in {:?}, {} bytes",
                display.width,
                display.height,
                start.elapsed(),
                bytes.len()
            );
        }
    }
}
