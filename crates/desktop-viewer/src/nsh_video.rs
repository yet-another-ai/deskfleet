//! Decoded pixels enter GPUI's GPU image path without crossing NSH's engine.
//! GPUI schedules frames. The counters track submissions,
//! not Wayland presentation feedback or end-to-end latency measurements.

use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui::{App, Bounds, Corners, Pixels, RenderImage, Window, point, px, size};
use serde_json::json;

use crate::rotation::{VideoRotation, rotate_image, rotated_dimensions};
use crate::{Error, FramePixels, protocol, session::Frames};

#[cfg(target_os = "linux")]
#[path = "nsh_video_wgpu.rs"]
mod gpu;

#[cfg(target_os = "macos")]
#[path = "nsh_video_metal.rs"]
mod gpu;

#[cfg(target_os = "windows")]
#[path = "nsh_video_windows.rs"]
mod gpu;

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[path = "nsh_video_surface.rs"]
mod nsh_video_surface;

const GPU_RETRY_DELAY: Duration = Duration::from_secs(1);

pub(crate) struct Video {
    frames: Frames,
    image: Option<Arc<RenderImage>>,
    gpu: Option<gpu::Renderer>,
    image_device: Option<wgpu::Device>,
    // PyroWave can synchronize its renderer from this time onward.
    // Other codecs and stopped streams leave this unset.
    gpu_sync_after: Option<Instant>,
    pending_ready_at: Option<Instant>,
    gpu_submitted: u64,
    submitted: u64,
    ready_age_ms: f64,
    last_stats: Instant,
    pub(crate) dimensions: (u32, u32),
    rotation: VideoRotation,
    image_rotation: VideoRotation,
}

impl Video {
    pub(crate) fn new(frames: Frames) -> Self {
        Self {
            frames,
            image: None,
            gpu: None,
            image_device: None,
            gpu_sync_after: None,
            pending_ready_at: None,
            gpu_submitted: 0,
            submitted: 0,
            ready_age_ms: 0.,
            last_stats: Instant::now(),
            dimensions: (0, 0),
            rotation: VideoRotation::Deg0,
            image_rotation: VideoRotation::Deg0,
        }
    }

    pub(crate) fn set_rotation(&mut self, rotation: VideoRotation, window: &mut Window) {
        if self.rotation == rotation {
            return;
        }
        self.rotation = rotation;
        let delta = rotation.relative_to(self.image_rotation);
        let (w, h) = rotated_dimensions(self.dimensions, self.image_rotation);
        if delta != VideoRotation::Deg0
            && let Some(bytes) = self.image.as_ref().and_then(|img| img.as_bytes(0))
            && let Some(buffer) = image::RgbaImage::from_raw(w, h, bytes.to_vec())
        {
            let rotated = rotate_image(buffer, delta);
            let previous = self
                .image
                .replace(Arc::new(RenderImage::new(vec![image::Frame::new(rotated)])));
            self.image_rotation = rotation;
            if let Some(previous) = previous {
                window.on_next_frame(move |window, cx| cx.drop_image(previous, Some(window)));
            }
        }
    }

    pub(crate) fn start(&mut self, codec: protocol::Codec, window: &mut Window, cx: &mut App) {
        self.clear(window, cx);
        if codec == protocol::Codec::PyroWave {
            self.gpu_sync_after = Some(Instant::now());
            self.sync_gpu(window);
        }
    }

    fn sync_gpu(&mut self, window: &mut Window) {
        if self.gpu_sync_due(Instant::now())
            && let Err(error) = gpu::Renderer::sync(&mut self.gpu, &self.frames, window)
        {
            self.fallback(window, error);
        }
    }

    fn gpu_sync_due(&self, now: Instant) -> bool {
        self.gpu_sync_after.is_some_and(|after| now >= after)
    }

    /// Select only one candidate for a GPUI frame. A selected image is never
    /// replaced until paint has submitted it to the scene.
    pub(crate) fn prepare(&mut self, window: &mut Window) -> Result<(), Error> {
        self.sync_gpu(window);
        if let Some(device) = &self.image_device
            && !self.gpu.as_ref().is_some_and(|gpu| gpu.matches(device))
        {
            self.image_device = None;
            self.pending_ready_at = None;
        }
        #[cfg(target_os = "linux")]
        if let Some(gpu) = &mut self.gpu
            && let Err(error) = gpu.set_rotation(self.rotation, window)
        {
            self.fallback(window, error);
            return Ok(());
        }
        if self.pending_ready_at.is_some() {
            return Ok(());
        }
        let frame = self.frames.lock().pop();
        let Some(frame) = frame else {
            return Ok(());
        };
        let dimensions = (frame.width, frame.height);
        let pixels = match frame.pixels {
            FramePixels::Wgpu { planes, device } => {
                let Some(gpu) = self.gpu.as_mut().filter(|gpu| gpu.matches(&device)) else {
                    // This candidate belonged to the renderer before device loss.
                    return Ok(());
                };
                if let Err(error) = gpu.update(&planes, dimensions, window) {
                    self.fallback(window, error);
                    return Ok(());
                }
                self.image_device = Some(device);
                None
            }
            FramePixels::Bgra(pixels) => Some(pixels),
            FramePixels::Rgba(mut pixels) => {
                for pixel in pixels.as_chunks_mut::<4>().0 {
                    pixel.swap(0, 2);
                }
                Some(pixels)
            }
        };
        self.dimensions = dimensions;
        let previous = self.image.take();
        if let Some(pixels) = pixels {
            self.image_device = None;
            if let Some(gpu) = &mut self.gpu {
                gpu.clear(window);
            }
            let buffer = image::RgbaImage::from_raw(frame.width, frame.height, pixels)
                .ok_or("invalid decoded video dimensions")?;
            let buffer = rotate_image(buffer, self.rotation);
            self.image = Some(Arc::new(RenderImage::new(vec![image::Frame::new(buffer)])));
            self.image_rotation = self.rotation;
        }
        if let Some(previous) = previous {
            window.on_next_frame(move |window, cx| cx.drop_image(previous, Some(window)));
        }
        self.pending_ready_at = Some(frame.ready_at);
        Ok(())
    }

    pub(crate) fn paint(
        &mut self,
        bounds: Bounds<Pixels>,
        window: &mut Window,
    ) -> Result<(), Error> {
        let video = video_bounds(bounds, self.dimensions, self.rotation);
        if let Some(image) = &self.image {
            window
                .paint_image(bounds, video, Corners::default(), image.clone(), 0, false)
                .map_err(|error| error.to_string())?;
            self.record_submission(false);
        }
        if self.image_device.is_some()
            && let Some(gpu) = &mut self.gpu
        {
            match gpu.paint(video, self.rotation, window) {
                Ok(true) => self.record_submission(true),
                Ok(false) => {}
                Err(error) => self.fallback(window, error),
            }
        }
        self.stats()
    }

    fn record_submission(&mut self, gpu: bool) {
        if let Some(ready_at) = self.pending_ready_at.take() {
            self.frames.submitted(ready_at);
            self.ready_age_ms = ready_at.elapsed().as_secs_f64() * 1000.;
            self.submitted += 1;
            self.gpu_submitted += u64::from(gpu);
        }
    }

    fn fallback(&mut self, window: &mut Window, error: Error) {
        tracing::warn!(%error, "GPU presentation failed, using packed frames until retry");
        if let Some(mut gpu) = self.retry_gpu_after_failure(Instant::now()) {
            gpu.clear(window);
        }
        window.request_animation_frame();
    }

    fn retry_gpu_after_failure(&mut self, now: Instant) -> Option<gpu::Renderer> {
        self.gpu_sync_after = Some(now + GPU_RETRY_DELAY);
        self.frames.set_gpu_target(None);
        // A pending packed image can still be painted while the GPU recovers.
        if self.image_device.take().is_some() {
            self.pending_ready_at = None;
        }
        self.gpu.take()
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    pub(crate) fn uses_native_surface(&self) -> bool {
        self.image_device.is_some()
    }

    pub(crate) fn has_candidate(&self) -> bool {
        !self.frames.lock().is_empty()
    }

    fn stats(&mut self) -> Result<(), Error> {
        if self.last_stats.elapsed() < Duration::from_secs(1) {
            return Ok(());
        }
        let frames = self.frames.lock();
        protocol::emit(json!({
            "type": "stats", "decodedFrames": frames.received + frames.coalesced,
            "coalescedFrames": frames.coalesced,
            "submittedFrames": self.submitted, "gpuSubmittedFrames": self.gpu_submitted, "droppedFrames": frames.dropped,
            "width": self.dimensions.0, "height": self.dimensions.1,
            "maxCandidates": frames.max_candidates, "readyToSubmitMs": self.ready_age_ms,
            "presentationMode": "gpui", "presentedCommits": null,
        }))?;
        self.last_stats = Instant::now();
        Ok(())
    }

    pub(crate) fn clear(&mut self, window: &mut Window, cx: &mut App) {
        if let Some(image) = self.image.take() {
            cx.drop_image(image, Some(window));
        }
        self.frames.set_gpu_target(None);
        if let Some(mut gpu) = self.gpu.take() {
            gpu.clear(window);
        }
        self.dimensions = (0, 0);
        self.image_rotation = VideoRotation::Deg0;
        self.gpu_sync_after = None;
        self.image_device = None;
        self.pending_ready_at = None;
        self.submitted = 0;
        self.gpu_submitted = 0;
        self.ready_age_ms = 0.;
        self.last_stats = Instant::now();
    }
}

pub(crate) fn video_bounds(
    bounds: Bounds<Pixels>,
    dimensions: (u32, u32),
    rotation: VideoRotation,
) -> Bounds<Pixels> {
    let dimensions = rotated_dimensions(dimensions, rotation);
    if dimensions.0 == 0 || dimensions.1 == 0 {
        return Bounds::new(bounds.origin, size(px(0.), px(0.)));
    }
    let scale = (f32::from(bounds.size.width) / dimensions.0 as f32)
        .min(f32::from(bounds.size.height) / dimensions.1 as f32);
    let width = px(dimensions.0 as f32 * scale);
    let height = px(dimensions.1 as f32 * scale);
    Bounds::new(
        point(
            bounds.origin.x + (bounds.size.width - width) / 2.,
            bounds.origin.y + (bounds.size.height - height) / 2.,
        ),
        size(width, height),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gpu_failure_preserves_pending_packed_video_and_allows_a_later_retry() {
        let mut video = Video::new(Frames::default());
        let now = Instant::now();
        assert!(!video.gpu_sync_due(now));
        video.gpu_sync_after = Some(now);
        video.pending_ready_at = Some(now);
        assert!(video.gpu_sync_due(now));
        let _ = video.retry_gpu_after_failure(now);
        let retry = now + GPU_RETRY_DELAY;
        assert_eq!(video.pending_ready_at, Some(now));
        assert!(!video.gpu_sync_due(retry - Duration::from_millis(1)));
        assert!(video.gpu_sync_due(retry));
        let _ = video.retry_gpu_after_failure(retry);
        assert!(!video.gpu_sync_due(retry));
        assert!(video.gpu_sync_due(retry + GPU_RETRY_DELAY));
    }

    #[test]
    fn repainting_the_same_image_does_not_inflate_submission_rate() {
        let mut video = Video::new(Frames::default());
        let now = Instant::now();
        video.frames.submissions.lock().begin_peer(now);
        video.pending_ready_at = Some(now);
        video.record_submission(false);
        video.record_submission(false);
        video.pending_ready_at = Some(Instant::now());
        video.record_submission(true);
        video.record_submission(true);
        assert_eq!(video.submitted, 2);
        assert_eq!(video.gpu_submitted, 1);
        assert_eq!(
            video.frames.submissions.lock().sample(Instant::now()).count,
            2
        );
    }

    #[test]
    fn video_is_centered_and_preserves_aspect_ratio() {
        let bounds = Bounds::new(point(px(10.), px(20.)), size(px(800.), px(600.)));
        assert_eq!(
            video_bounds(bounds, (1920, 1080), VideoRotation::Deg0),
            Bounds::new(point(px(10.), px(95.)), size(px(800.), px(450.)))
        );
        assert_eq!(
            video_bounds(bounds, (1920, 1080), VideoRotation::Deg180),
            Bounds::new(point(px(10.), px(95.)), size(px(800.), px(450.)))
        );
        // Rotating a 16:9 frame by 90° or 270° produces a 9:16 display centered horizontally.
        assert_eq!(
            video_bounds(bounds, (1920, 1080), VideoRotation::Deg90),
            Bounds::new(point(px(241.25), px(20.)), size(px(337.5), px(600.)))
        );
        assert_eq!(
            video_bounds(bounds, (1920, 1080), VideoRotation::Deg270),
            Bounds::new(point(px(241.25), px(20.)), size(px(337.5), px(600.)))
        );
        // A portrait iPad frame (1640×2360) rotated 90° fills a landscape window horizontally.
        let ipad = video_bounds(
            Bounds::new(point(px(0.), px(0.)), size(px(1180.), px(900.))),
            (1640, 2360),
            VideoRotation::Deg90,
        );
        assert_eq!(
            ipad,
            Bounds::new(point(px(0.), px(40.)), size(px(1180.), px(820.)))
        );
        assert_eq!(
            video_bounds(bounds, (0, 0), VideoRotation::Deg90).size,
            size(px(0.), px(0.))
        );
    }
}
