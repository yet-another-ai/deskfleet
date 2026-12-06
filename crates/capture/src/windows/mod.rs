//! Windows screen capture using the DXGI Desktop Duplication API.

#![allow(unsafe_code)]

use deskfleet_windows_desktop::desktop::bind_input_desktop;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D};
use windows::Win32::Graphics::Dxgi::{DXGI_OUTDUPL_FRAME_INFO, IDXGIResource};

use crate::error::CaptureError;
use crate::frame::Frame;
use crate::surface::windows::TexturePool;
use crate::types::{CaptureConfig, Display};
use crate::{AudioFrame, DisplayTick};

mod audio;
pub use audio::windows_audio_supported;
mod device;
mod display_metadata;
mod frames;
mod refresh;
mod vblank;
use device::{DuplicatedOutput, create_duplication, pre_allocate_pool, try_recreate_duplication};
pub use device::{create_d3d11_device, displays};
use frames::{
    make_frame_from_resource, process_frame, send_frame_from_texture, update_last_desktop,
};

/// `DXGI_ERROR_WAIT_TIMEOUT` — `AcquireNextFrame` timed out with no new frame.
const DXGI_ERR_WAIT_TIMEOUT: windows::core::HRESULT = windows::core::HRESULT(0x887A0027_u32 as i32);

/// `DXGI_ERROR_ACCESS_LOST` — desktop mode change, session switch, or resolution change.
const DXGI_ERR_ACCESS_LOST: windows::core::HRESULT = windows::core::HRESULT(0x887A0026_u32 as i32);

// Return control to the shared video/audio worker even when scanout stops.
const DISPLAY_POLL_TIMEOUT: Duration = Duration::from_millis(40);

/// Resources needed to run the DXGI capture thread.
struct CaptureResources {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    output_dup: Option<DuplicatedOutput>,
    texture_pool: Arc<TexturePool>,
    display_id: u32,
    cap_width: u32,
    cap_height: u32,
    target_fps: f64,
    video_tx: mpsc::SyncSender<(u64, Frame)>,
    generation: Arc<AtomicU64>,
    desktop: Option<(std::thread::ThreadId, u64)>,
}

impl CaptureResources {
    fn collect_update(&mut self, deadline: Instant, start: Instant) -> Result<(), CaptureError> {
        if let Some(frame) = self.acquire_frame(deadline, || start.elapsed().as_nanos() as u64)?
            && let Some(output) = self.output_dup.as_mut()
        {
            output.pending = Some(frame);
        }
        Ok(())
    }

    /// Without a signaled refresh, submit changed pixels or an explicitly requested keyframe.
    fn poll_changed_image(
        &mut self,
        start: Instant,
        deadline: Instant,
        request_cached_frame: bool,
    ) -> Result<Option<DisplayTick>, CaptureError> {
        let output = self.output_dup.as_ref().expect("prepared output");
        let due = output.next_fallback_sample;
        if Instant::now() < due {
            std::thread::sleep(due.min(deadline).saturating_duration_since(Instant::now()));
            if Instant::now() < due {
                return Ok(None);
            }
        }
        // Do not hold a pending desktop update while waiting for another one.
        let until = if output.pending.is_some() {
            Instant::now()
        } else {
            deadline
        };
        self.collect_update(until, start)?;
        let Some(output) = self.output_dup.as_mut() else {
            return Ok(None);
        };
        let frame = output.pending.take();
        if frame.is_none() && !request_cached_frame {
            return Ok(None);
        }
        let now = Instant::now();
        output.next_fallback_sample = now + Duration::from_secs_f64(1.0 / self.target_fps);
        output.sampled_without_fence = true;
        Ok(Some(DisplayTick {
            timestamp_ns: (now - start).as_nanos() as u64,
            frame,
        }))
    }

    fn invalidate(&mut self) {
        if self.output_dup.take().is_some() {
            self.generation.fetch_add(1, Ordering::AcqRel);
        }
    }

    /// Desktop switches can temporarily remove access. Each attempt is bounded,
    /// and the caller observes a new generation before reusing any saved frame.
    fn prepare(&mut self) -> bool {
        let desktop = match bind_input_desktop() {
            Ok(generation) => (std::thread::current().id(), generation),
            Err(error) => {
                if self.output_dup.is_some() {
                    tracing::debug!(%error, "waiting for input desktop access");
                }
                self.invalidate();
                self.desktop = None;
                std::thread::sleep(std::time::Duration::from_millis(50));
                return false;
            }
        };
        if self.desktop != Some(desktop) {
            self.invalidate();
            self.desktop = Some(desktop);
        }
        if self.output_dup.is_none() {
            match try_recreate_duplication(
                &self.device,
                self.display_id,
                self.target_fps,
                &mut self.cap_width,
                &mut self.cap_height,
                &mut self.texture_pool,
            ) {
                Ok(duplication) => self.output_dup = Some(duplication),
                Err(error) => {
                    tracing::debug!(%error, "waiting for desktop duplication");
                    std::thread::sleep(std::time::Duration::from_millis(50));
                    return false;
                }
            }
        }
        true
    }

    /// Wait for a desktop image until this poll's absolute publication deadline.
    fn acquire_frame(
        &mut self,
        deadline: Instant,
        timestamp_ns: impl Fn() -> u64,
    ) -> Result<Option<Frame>, CaptureError> {
        let output_dup = &self
            .output_dup
            .as_ref()
            .expect("prepared output")
            .duplication;
        let mut timeout_ms = deadline
            .saturating_duration_since(Instant::now())
            .as_nanos()
            .div_ceil(1_000_000) as u32;
        loop {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            // SAFETY: The capture worker exclusively owns duplication and both
            // out pointers reference initialized storage valid for this call.
            match unsafe {
                output_dup.AcquireNextFrame(timeout_ms, &raw mut info, &raw mut resource)
            } {
                Ok(()) => {
                    let frame = if info.LastPresentTime != 0
                        && let Some(resource) = resource
                    {
                        make_frame_from_resource(
                            &resource,
                            &self.device,
                            &self.context,
                            &self.texture_pool,
                            timestamp_ns(),
                            self.cap_width,
                            self.cap_height,
                        )
                        .map(Some)
                    } else {
                        Ok(None)
                    };
                    // SAFETY: Every successful acquire above owns one frame.
                    if let Err(error) = unsafe { output_dup.ReleaseFrame() } {
                        if error.code() == DXGI_ERR_ACCESS_LOST {
                            self.invalidate();
                            return Ok(None);
                        }
                        return Err(CaptureError::Platform(format!("ReleaseFrame: {error}")));
                    }
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if frame.as_ref().is_ok_and(Option::is_none)
                        && timeout_ms > 0
                        && !remaining.is_zero()
                    {
                        // A pointer-only notification consumes part of this
                        // same budget, and may leave just a nonblocking read.
                        timeout_ms = remaining.as_millis() as u32;
                        continue;
                    }
                    return frame;
                }
                Err(error) if error.code() == DXGI_ERR_WAIT_TIMEOUT => return Ok(None),
                Err(error) if error.code() == DXGI_ERR_ACCESS_LOST => {
                    self.invalidate();
                    return Ok(None);
                }
                Err(error) => {
                    return Err(CaptureError::Platform(format!("AcquireNextFrame: {error}")));
                }
            }
        }
    }
}

// SAFETY: COM pointers wrapped by the `windows` crate are reference-counted
// and safe to send across threads.  The `IDXGIOutputDuplication` will only
// be used by the single capture thread after the move.
#[allow(unsafe_code)]
unsafe impl Send for CaptureResources {}

/// Active DXGI Desktop Duplication capture stream.
pub struct WindowsStream {
    stop_flag: Arc<AtomicBool>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    resources: Mutex<Option<CaptureResources>>,
    start_time: Instant,
    video_rx: mpsc::Receiver<(u64, Frame)>,
    audio: Option<audio::SystemAudio>,
    generation: Arc<AtomicU64>,
}

impl WindowsStream {
    pub fn new(display: &Display, config: &CaptureConfig) -> Result<Self, CaptureError> {
        if config.width.is_some_and(|width| width != display.width)
            || config.height.is_some_and(|height| height != display.height)
        {
            return Err(CaptureError::Unsupported(
                "DXGI capture does not resize frames",
            ));
        }
        let (video_tx, video_rx) = mpsc::sync_channel(3);
        let desktop = bind_input_desktop()
            .map_err(|error| CaptureError::Platform(format!("bind capture desktop: {error}")))?;
        let generation = Arc::new(AtomicU64::new(0));

        // 1. Create a D3D11 device on the adapter that owns this display.
        let (device, context) = create_d3d11_device(display.id)?;

        // 2. Create the output duplication (validates permissions early).
        let output_dup = create_duplication(&device, display.id, config.fps)?;
        // SAFETY: output_dup is a live duplication interface and returns its mode description by value.
        let dup_desc = unsafe { output_dup.duplication.GetDesc() };
        let cap_width = config.width.unwrap_or(dup_desc.ModeDesc.Width);
        let cap_height = config.height.unwrap_or(dup_desc.ModeDesc.Height);

        // 3. Pre-allocate a texture pool for GPU-to-GPU copies.
        let texture_pool = Arc::new(TexturePool::new());
        pre_allocate_pool(&device, &texture_pool, cap_width, cap_height);

        Ok(Self {
            stop_flag: Arc::new(AtomicBool::new(false)),
            thread: Mutex::new(None),
            resources: Mutex::new(Some(CaptureResources {
                device,
                context,
                output_dup: Some(output_dup),
                texture_pool,
                display_id: display.id,
                cap_width,
                cap_height,
                target_fps: config.fps,
                video_tx,
                generation: Arc::clone(&generation),
                desktop: Some((std::thread::current().id(), desktop)),
            })),
            start_time: Instant::now(),
            video_rx,
            audio: config
                .capture_audio
                .then(|| audio::SystemAudio::new(config.audio_sample_rate, config.audio_channels)),
            generation,
        })
    }

    pub fn start(&self) -> Result<(), CaptureError> {
        let res = self
            .resources
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
            .ok_or_else(|| CaptureError::Platform("capture already started or stopped".into()))?;

        let stop_flag = Arc::clone(&self.stop_flag);

        let handle = std::thread::Builder::new()
            .name("dxgi-capture".into())
            .spawn(move || {
                capture_loop(res, stop_flag);
            })
            .map_err(|e| CaptureError::Platform(format!("spawn capture thread: {e}")))?;

        *self
            .thread
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(handle);
        if let Err(error) = self.start_audio() {
            tracing::debug!(%error, "Windows capture started without system audio");
        }
        Ok(())
    }

    /// Poll for a single frame without spawning a capture thread.
    ///
    /// Returns `Ok(None)` when no new desktop content is available.
    /// Must not be used after [`start()`](Self::start).
    pub fn poll_frame(&self) -> Result<Option<Frame>, CaptureError> {
        self.poll_capture(|res| {
            let frame_period = std::time::Duration::from_millis(u64::from(
                ((1000.0 / res.target_fps).round() as u32).max(1),
            ));
            res.acquire_frame(Instant::now() + frame_period, || {
                self.start_time.elapsed().as_nanos() as u64
            })
        })
    }

    pub fn poll_display_tick(
        &self,
        request_cached_frame: bool,
    ) -> Result<Option<DisplayTick>, CaptureError> {
        self.poll_capture(|res| {
            let poll_deadline = Instant::now() + DISPLAY_POLL_TIMEOUT;
            let output = res.output_dup.as_mut().expect("prepared output");
            if output.clock(&res.device).is_none() {
                return res.poll_changed_image(self.start_time, poll_deadline, request_cached_frame);
            }
            let deadline = output.cadence.collection_deadline();
            if let Some(deadline) = deadline {
                // Desktop Duplication can publish several updates between two
                // physical refreshes, including updates to unrelated windows.
                // Consume them as they arrive so an early update cannot hide
                // the picture that will actually be scanned out at the edge.
                let deadline = deadline.min(poll_deadline);
                while Instant::now() < deadline && res.output_dup.is_some() {
                    res.collect_update(deadline, self.start_time)?;
                }
            }
            let Some(duplicated) = res.output_dup.as_mut() else {
                return Ok(None);
            };
            let clock = duplicated.clock(&res.device);
            match clock.as_mut().expect("opened refresh fence").wait(poll_deadline.saturating_duration_since(Instant::now())) {
                Ok(true) => {}
                Ok(false) => return res.poll_changed_image(self.start_time, Instant::now(), request_cached_frame),
                Err(error) => {
                    tracing::debug!(%error, "display refresh fence failed; sampling desktop updates");
                    *clock = None;
                    return res.poll_changed_image(self.start_time, poll_deadline, request_cached_frame);
                }
            }
            let tick = Instant::now();
            // If scanout just resumed, a changed image may already have filled this slot.
            let selected = duplicated.cadence.select(tick)
                && (!duplicated.sampled_without_fence || tick >= duplicated.next_fallback_sample);
            if !selected && deadline.is_none() {
                return Ok(None);
            }
            let timestamp_ns = (tick - self.start_time).as_nanos() as u64;
            // An update may have arrived in the guard interval. Sample it
            // without blocking, and place the newest pixels on this edge.
            res.collect_update(tick, self.start_time)?;
            // An acquisition can invalidate the old desktop, including its
            // pending surface from the intervening, unselected refresh.
            let Some(duplicated) = res.output_dup.as_mut() else {
                return Ok(None);
            };
            Ok(selected.then(|| {
                duplicated.next_fallback_sample = tick + Duration::from_secs_f64(1.0 / res.target_fps);
                duplicated.sampled_without_fence = false;
                let mut frame = duplicated.pending.take();
                if let Some(frame) = &mut frame {
                    frame.timestamp_ns = timestamp_ns;
                }
                DisplayTick {
                    frame,
                    timestamp_ns,
                }
            }))
        })
    }

    fn poll_capture<T>(
        &self,
        poll: impl FnOnce(&mut CaptureResources) -> Result<Option<T>, CaptureError>,
    ) -> Result<Option<T>, CaptureError> {
        if self.stop_flag.load(Ordering::Acquire) {
            return Err(CaptureError::StreamEnded);
        }
        let mut guard = self
            .resources
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let res = guard.as_mut().ok_or_else(|| {
            CaptureError::Platform(
                "resources unavailable (already started in threaded mode?)".into(),
            )
        })?;
        if !res.prepare() {
            return Ok(None);
        }
        poll(res)
    }

    pub fn stop(&self) -> Result<(), CaptureError> {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(audio) = &self.audio {
            audio.stop();
        }
        if let Some(handle) = self
            .thread
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            handle
                .join()
                .map_err(|_| CaptureError::Platform("capture thread panicked".into()))?;
        }
        self.resources
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        Ok(())
    }

    pub fn next_frame(&self) -> Result<Frame, CaptureError> {
        loop {
            let (generation, frame) = self
                .video_rx
                .recv()
                .map_err(|_| CaptureError::StreamEnded)?;
            if generation == self.desktop_generation() {
                return Ok(frame);
            }
        }
    }

    pub fn try_next_frame(&self) -> Result<Option<Frame>, CaptureError> {
        loop {
            match self.video_rx.try_recv() {
                Ok((generation, frame)) if generation == self.desktop_generation() => {
                    return Ok(Some(frame));
                }
                Ok(_) => continue,
                Err(mpsc::TryRecvError::Empty) => return Ok(None),
                Err(mpsc::TryRecvError::Disconnected) => return Err(CaptureError::StreamEnded),
            }
        }
    }

    pub fn next_frame_timeout(
        &self,
        timeout: std::time::Duration,
    ) -> Result<Option<Frame>, CaptureError> {
        let deadline = Instant::now() + timeout;
        loop {
            match self
                .video_rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            {
                Ok((generation, frame)) if generation == self.desktop_generation() => {
                    return Ok(Some(frame));
                }
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => return Ok(None),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(CaptureError::StreamEnded),
            }
        }
    }

    pub fn next_audio_frame(&self) -> Result<AudioFrame, CaptureError> {
        self.start_audio()?;
        self.audio
            .as_ref()
            .ok_or(CaptureError::Unsupported("audio capture not enabled"))?
            .next()
    }

    pub fn try_next_audio_frame(&self) -> Result<Option<AudioFrame>, CaptureError> {
        self.start_audio()?;
        self.audio
            .as_ref()
            .ok_or(CaptureError::Unsupported("audio capture not enabled"))?
            .try_next()
    }

    #[must_use]
    pub fn has_audio(&self) -> bool {
        self.audio.is_some()
    }

    fn start_audio(&self) -> Result<(), CaptureError> {
        if self.stop_flag.load(Ordering::Acquire) {
            return Err(CaptureError::StreamEnded);
        }
        if let Some(audio) = &self.audio {
            audio.start()?;
        }
        Ok(())
    }

    pub fn desktop_generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }
}

impl Drop for WindowsStream {
    fn drop(&mut self) {
        // Best-effort cleanup — ignore errors since we're in a destructor.
        let _ = self.stop();
    }
}

// ── Capture thread ────────────────────────────────────────────────────

/// Main capture loop running on a dedicated thread.
fn capture_loop(mut res: CaptureResources, stop_flag: Arc<AtomicBool>) {
    let start_time = Instant::now();
    let frame_period_ms = ((1000.0 / res.target_fps).round() as u32).max(1);
    let mut last_desktop: Option<ID3D11Texture2D> = None;
    let mut last_sent = Instant::now();
    let mut generation = res.generation.load(Ordering::Acquire);
    let repeat_interval = std::time::Duration::from_millis(500);

    while !stop_flag.load(Ordering::Relaxed) {
        let prepared = res.prepare();
        let current_generation = res.generation.load(Ordering::Acquire);
        if current_generation != generation {
            last_desktop = None;
            generation = current_generation;
        }
        if !prepared {
            continue;
        }
        let Some(duplicated) = res.output_dup.as_ref() else {
            continue;
        };
        let output_dup = &duplicated.duplication;
        let mut frame_info = DXGI_OUTDUPL_FRAME_INFO::default();
        let mut resource: Option<IDXGIResource> = None;
        // SAFETY: Duplication is exclusively owned by this capture worker; the
        // output pointers point to initialized storage valid for this call.
        let result = unsafe {
            output_dup.AcquireNextFrame(frame_period_ms, &raw mut frame_info, &raw mut resource)
        };
        match result {
            Ok(()) => {
                let has_desktop_image = frame_info.LastPresentTime != 0;
                if has_desktop_image && let Some(resource) = resource.as_ref() {
                    let timestamp_ns = start_time.elapsed().as_nanos() as u64;
                    if let Ok(()) = process_frame(
                        resource,
                        &res.device,
                        &res.context,
                        &res.video_tx,
                        &res.texture_pool,
                        timestamp_ns,
                        res.cap_width,
                        res.cap_height,
                        generation,
                    ) {
                        last_sent = Instant::now();
                    }
                    update_last_desktop(
                        resource,
                        &res.device,
                        &res.context,
                        &mut last_desktop,
                        res.cap_width,
                        res.cap_height,
                    );
                }
                // SAFETY: Every successful AcquireNextFrame has one release.
                unsafe {
                    let _ = output_dup.ReleaseFrame();
                }
                if !has_desktop_image
                    && last_sent.elapsed() >= repeat_interval
                    && let Some(texture) = last_desktop.as_ref()
                {
                    let timestamp_ns = start_time.elapsed().as_nanos() as u64;
                    if let Ok(()) = send_frame_from_texture(
                        texture,
                        &res.device,
                        &res.context,
                        &res.video_tx,
                        &res.texture_pool,
                        timestamp_ns,
                        res.cap_width,
                        res.cap_height,
                        generation,
                    ) {
                        last_sent = Instant::now();
                    }
                }
            }
            Err(error) if error.code() == DXGI_ERR_WAIT_TIMEOUT => {
                if last_sent.elapsed() >= repeat_interval
                    && let Some(texture) = last_desktop.as_ref()
                {
                    let timestamp_ns = start_time.elapsed().as_nanos() as u64;
                    if let Ok(()) = send_frame_from_texture(
                        texture,
                        &res.device,
                        &res.context,
                        &res.video_tx,
                        &res.texture_pool,
                        timestamp_ns,
                        res.cap_width,
                        res.cap_height,
                        generation,
                    ) {
                        last_sent = Instant::now();
                    }
                }
            }
            Err(error) if error.code() == DXGI_ERR_ACCESS_LOST => {
                res.invalidate();
                last_desktop = None;
            }
            Err(error) => {
                tracing::error!(%error, "AcquireNextFrame failed");
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    #[ignore = "requires an interactive Windows desktop and D3D11 fence support"]
    fn stalled_scanout_returns_control_and_preserves_the_desktop() {
        use windows::Win32::Graphics::Direct3D11::{D3D11_FENCE_FLAG_NONE, ID3D11Device5};
        use windows::core::Interface;

        let display = displays().unwrap().remove(0);
        let stream = WindowsStream::new(
            &display,
            &CaptureConfig {
                fps: 10.0,
                ..Default::default()
            },
        )
        .unwrap();
        {
            let mut guard = stream.resources.lock().unwrap();
            let res = guard.as_mut().unwrap();
            let device: ID3D11Device5 = res.device.cast().unwrap();
            let mut fence = None;
            // SAFETY: Keep this private fence at zero to simulate stopped scanout.
            unsafe { device.CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence) }.unwrap();
            *res.output_dup.as_mut().unwrap().clock(&res.device) =
                Some(vblank::OutputVBlank::from_fence(fence.unwrap()).unwrap());
        }
        let generation = stream.desktop_generation();
        let mut timestamps = Vec::new();
        for _ in 0..8 {
            let start = Instant::now();
            if let Some(tick) = stream.poll_display_tick(true).unwrap() {
                timestamps.push(tick.timestamp_ns);
            }
            assert!(start.elapsed() < Duration::from_secs(1));
        }
        assert!(
            timestamps.len() >= 2,
            "a stalled clock can still serve a requested keyframe"
        );
        assert!(
            timestamps
                .windows(2)
                .all(|pair| pair[1] - pair[0] >= 100_000_000)
        );
        assert_eq!(stream.desktop_generation(), generation);
        stream.stop().unwrap();
        assert!(matches!(
            stream.poll_display_tick(false),
            Err(CaptureError::StreamEnded)
        ));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop and DXGI output duplication"]
    fn poll_frame_skips_pointer_only_updates_and_matches_physical_display() {
        let display = displays().unwrap().remove(0);
        let stream = WindowsStream::new(
            &display,
            &CaptureConfig {
                fps: 30.0,
                ..CaptureConfig::default()
            },
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let frame = loop {
            if let Some(frame) = stream.poll_frame().unwrap() {
                break frame;
            }
            assert!(Instant::now() < deadline, "capture produced no frame");
        };
        assert_eq!((frame.width, frame.height), (display.width, display.height));
        let pixels = frame.copy_pixels().unwrap();
        assert_eq!(
            pixels.len(),
            (display.width as usize) * (display.height as usize) * 4
        );
        assert!(
            pixels
                .as_chunks::<4>()
                .0
                .iter()
                .any(|px| px[..3] != [0, 0, 0]),
            "captured desktop frame must not be an unpopulated pointer-only surface"
        );
        stream.stop().unwrap();
    }
}
