//! Capture and encoding shared by the user process and the Windows desktop helper.

use std::time::{Duration, Instant};

use deskfleet_capture::{
    AudioFrame, CaptureConfig, CaptureError, CaptureStream, Frame, FrameScaler,
};
use deskfleet_encoder::{
    Codec, EncodedPacket, Encoder, EncoderConfig, EncoderError, H264Profile, OpusEncoder,
    OpusEncoderConfig, OpusPacket,
};

use crate::rtc::BitrateController;

use super::budget::{CaptureBudget, MIN_AUDIO_BITRATE_BPS};
use super::{DesktopConfig, MediaError, Packet};

pub(crate) struct CaptureBatch {
    pub packets: Vec<Packet>,
    pub encoder_started: bool,
}

struct VideoTick {
    frame: Option<Frame>,
    display_timestamp_ns: Option<u64>,
}

struct PreparedFrame {
    source: Frame,
    output_dimensions: (u32, u32),
}

/// All GPU state stays on its creating thread. Only encoded packets leave it.
pub(crate) struct CapturePipeline {
    encoder: Option<Encoder>,
    retained: RetainedVideoFrame<PreparedFrame>,
    scaler: FrameScaler,
    capture: Option<CaptureStream>,
    opus: Option<OpusEncoder>,
    audio_clock: AudioClock,
    config: DesktopConfig,
    codec: Codec,
    fps: f64,
    dimensions: (u32, u32),
    generation: u64,
    #[cfg(not(windows))]
    cadence: VideoCadence,
    bitrate: BitrateController,
}

impl CapturePipeline {
    pub(crate) fn new(
        config: DesktopConfig,
        codec: Codec,
        audio: bool,
    ) -> Result<Self, MediaError> {
        config.validate()?;
        let display = deskfleet_capture::displays()?
            .into_iter()
            .find(|display| display.id == config.display_id)
            .ok_or(MediaError::DisplayNotFound(config.display_id))?;
        let fps = if display.refresh_rate_hz > 0.0 {
            config.fps.min(display.refresh_rate_hz)
        } else {
            config.fps
        };
        let create_stream = deskfleet_capture::create_capture_stream;
        #[cfg(target_os = "linux")]
        let create_stream = if deskfleet_encoder::supports_va_capture(codec) {
            deskfleet_capture::create_capture_stream_for_va
        } else {
            create_stream
        };
        let capture = create_stream(
            &display,
            &CaptureConfig {
                fps,
                capture_audio: audio,
                // PyroWave consumes YUV. Capturing it directly lets the encoder
                // read the surface on the GPU instead of converting on the CPU.
                #[cfg(target_os = "macos")]
                pixel_format: if codec == Codec::PyroWave {
                    deskfleet_capture::PixelFormat::Nv12
                } else {
                    deskfleet_capture::PixelFormat::Bgra8
                },
                // ScreenCaptureKit can resize before publishing its surfaces.
                #[cfg(target_os = "macos")]
                width: config
                    .max_width
                    .map(|_| config.output_dimensions(display.width, display.height).0),
                #[cfg(target_os = "macos")]
                height: config
                    .max_height
                    .map(|_| config.output_dimensions(display.width, display.height).1),
                ..CaptureConfig::default()
            },
        )?;
        let generation = capture.desktop_generation();
        let ceiling = config.bitrate_ceiling();
        let budget = CaptureBudget::initial(audio, codec == Codec::PyroWave);
        let bitrate = BitrateController::with_initial(ceiling, budget.video_bps);
        Ok(Self {
            encoder: None,
            retained: RetainedVideoFrame::new(),
            scaler: FrameScaler::default(),
            audio_clock: AudioClock::new(),
            capture: Some(capture),
            opus: audio
                .then(|| {
                    OpusEncoder::new(&OpusEncoderConfig {
                        bitrate_bps: budget.audio_bps.unwrap_or(MIN_AUDIO_BITRATE_BPS),
                        ..OpusEncoderConfig::default()
                    })
                })
                .transpose()?,
            config,
            codec,
            fps,
            dimensions: (0, 0),
            generation,
            #[cfg(not(windows))]
            cadence: VideoCadence::new(fps),
            bitrate,
        })
    }

    /// Apply payload targets already divided from the peer's GCC/TWCC budget.
    ///
    /// Devices that cannot retarget live recreate once at the requested rate;
    /// capture admission then prevents their fixed rate from filling the pacer.
    pub(crate) fn apply_budget(&mut self, budget: CaptureBudget) -> Result<(), MediaError> {
        if let Some(opus) = self.opus.as_mut()
            && let Err(error) = opus.set_bitrate(budget.audio_bps.unwrap_or(MIN_AUDIO_BITRATE_BPS))
        {
            // Audio failure must not retire an otherwise healthy video source.
            tracing::warn!(%error, "desktop audio bitrate update failed; video continues");
            self.opus = None;
        }
        let Some(target) = self.bitrate.observe_estimate(f64::from(budget.video_bps)) else {
            return Ok(());
        };
        let result = self.apply_encoder_bitrate(target);
        #[cfg(target_os = "linux")]
        let result = result.or_else(|error| self.recover_va_capture(error));
        result
    }

    fn apply_encoder_bitrate(&mut self, target: u32) -> Result<(), MediaError> {
        let ceiling = self.bitrate.ceiling_bps();
        let Some(encoder) = self.encoder.as_mut() else {
            return Ok(());
        };
        match encoder.set_bitrate(target, ceiling) {
            Ok(()) => Ok(()),
            Err(EncoderError::Unsupported(reason)) => {
                tracing::warn!(
                    reason,
                    target_bps = target,
                    "live encoder bitrate changes unsupported; recreating at current target"
                );
                self.bitrate.disable_live_adaptation();
                self.restart_encoder();
                Ok(())
            }
            Err(error) => Err(MediaError::VideoEncoder(error)),
        }
    }

    fn restart_encoder(&mut self) {
        self.encoder = None;
        self.dimensions = (0, 0);
        // The current desktop surface can seed the new encoder during idle.
        self.retained.keyframe_requested = true;
    }

    pub(crate) fn poll(
        &mut self,
        keyframe: bool,
        video_paused: bool,
    ) -> Result<CaptureBatch, MediaError> {
        self.retained.keyframe_requested |= keyframe;
        let mut packets = Vec::new();
        let video = self.poll_video(video_paused, &mut packets);
        #[cfg(target_os = "linux")]
        let video = video.or_else(|error| self.recover_va_capture(error));
        video?;
        let capture = self.capture.as_ref().expect("capture active before close");
        append_audio(&mut packets, &mut self.opus, &mut self.audio_clock, || {
            capture.try_next_audio_frame()
        });
        Ok(CaptureBatch {
            packets,
            encoder_started: self.encoder.is_some(),
        })
    }

    #[cfg(target_os = "linux")]
    fn recover_va_capture(&mut self, error: MediaError) -> Result<(), MediaError> {
        if !self
            .capture
            .as_ref()
            .is_some_and(CaptureStream::is_va_capture)
            || !matches!(
                error,
                MediaError::VideoEncoder(_)
                    | MediaError::Capture(CaptureError::Platform(_) | CaptureError::Unsupported(_))
            )
        {
            return Err(error);
        }
        // Release submissions and the idle keyframe before retiring their VA pool.
        self.restart_encoder();
        self.retained.clear();
        self.capture
            .as_mut()
            .expect("capture active before close")
            .fallback_to_bgra()?;
        tracing::info!(%error, "reopened Wayland capture with packed BGRA");
        Ok(())
    }

    fn poll_video(
        &mut self,
        video_paused: bool,
        packets: &mut Vec<Packet>,
    ) -> Result<(), MediaError> {
        let tick = self.next_video_tick(video_paused)?;
        let generation = self
            .capture
            .as_ref()
            .expect("capture active before close")
            .desktop_generation();
        if generation != self.generation {
            // Never answer a PLI with pixels from the desktop we just left.
            // Recreate the encoder even when the next desktop has the same size.
            self.restart_encoder();
            self.retained.clear();
            self.generation = generation;
        }
        if let Some(tick) = tick {
            self.encode_tick(tick, packets)?;
        }
        if let Some(encoder) = self.encoder.as_mut() {
            append_video(
                packets,
                encoder.poll_output().map_err(MediaError::VideoEncoder)?,
                self.fps,
            );
        }
        Ok(())
    }

    fn next_video_tick(&mut self, paused: bool) -> Result<Option<VideoTick>, MediaError> {
        if paused {
            std::thread::sleep(Duration::from_millis(5));
            return Ok(None);
        }
        let capture = self.capture.as_ref().expect("capture active before close");
        #[cfg(windows)]
        {
            Ok(capture
                .poll_display_tick(self.retained.keyframe_requested)?
                .map(|tick| VideoTick {
                    frame: tick.frame,
                    display_timestamp_ns: Some(tick.timestamp_ns),
                }))
        }
        #[cfg(not(windows))]
        {
            let now = Instant::now();
            if !self.cadence.poll(now) {
                std::thread::sleep(self.cadence.wait(now).min(Duration::from_millis(5)));
                return Ok(None);
            }
            Ok(Some(VideoTick {
                frame: capture.poll_frame()?,
                display_timestamp_ns: None,
            }))
        }
    }

    fn encode_tick(
        &mut self,
        tick: VideoTick,
        packets: &mut Vec<Packet>,
    ) -> Result<(), MediaError> {
        let captured = tick
            .frame
            .map(|frame| {
                let output_dimensions = self.config.output_dimensions(frame.width, frame.height);
                #[cfg(target_os = "linux")]
                let scale_in_encoder = matches!(
                    frame.surface().linux_storage(),
                    deskfleet_capture::surface::LinuxFrameStorage::Va(_)
                );
                #[cfg(not(target_os = "linux"))]
                let scale_in_encoder = false;
                let source = if scale_in_encoder {
                    frame
                } else {
                    self.scaler
                        .resize(frame, output_dimensions.0, output_dimensions.1)?
                };
                let timestamp = source.timestamp_ns;
                Ok::<_, CaptureError>((
                    PreparedFrame {
                        source,
                        output_dimensions,
                    },
                    timestamp,
                ))
            })
            .transpose()?;
        if let Some(encoded) = self.retained.submit(
            captured,
            tick.display_timestamp_ns,
            Instant::now(),
            |frame, timestamp, keyframe| {
                // A bitrate restart may select a retained image with no new capture.
                let (width, height) = frame.output_dimensions;
                if self.dimensions != (width, height) {
                    self.encoder = Some(
                        Encoder::new(&EncoderConfig {
                            width,
                            height,
                            fps: self.fps,
                            codec: self.codec,
                            bitrate_bps: self.bitrate.encoder_open_bitrate_bps(),
                            max_bitrate_bps: self.bitrate.ceiling_bps(),
                            h264_profile: H264Profile::ConstrainedBaseline,
                            ..EncoderConfig::default()
                        })
                        .map_err(MediaError::VideoEncoder)?,
                    );
                    self.dimensions = (width, height);
                }
                frame.source.timestamp_ns = timestamp;
                let encoder = self
                    .encoder
                    .as_mut()
                    .expect("encoder initialized for frame dimensions");
                if keyframe {
                    encoder.request_keyframe();
                }
                encoder
                    .encode(&frame.source)
                    .map_err(MediaError::VideoEncoder)
            },
        ) {
            append_video(packets, encoded?, self.fps);
        }
        Ok(())
    }

    pub(crate) fn stop(mut self) -> Result<(), MediaError> {
        self.close()
    }

    fn close(&mut self) -> Result<(), MediaError> {
        // Encoder registrations and retained surfaces must go before capture.
        self.encoder = None;
        self.retained.clear();
        self.scaler = FrameScaler::default();
        if let Some(capture) = self.capture.take() {
            capture.stop()?;
        }
        Ok(())
    }
}

/// Audio can end independently of the display. Deliver everything encoded so
/// far and stop polling a failed audio stream on subsequent video ticks.
fn append_audio(
    packets: &mut Vec<Packet>,
    opus: &mut Option<OpusEncoder>,
    clock: &mut AudioClock,
    mut next_frame: impl FnMut() -> Result<Option<AudioFrame>, CaptureError>,
) {
    let Some(encoder) = opus.as_mut() else { return };
    let mut encoded = Vec::new();
    let result = (|| -> Result<(), MediaError> {
        while let Some(frame) = next_frame()? {
            encoded.extend(encoder.encode(&frame.samples)?);
        }
        Ok(())
    })();
    clock.append(packets, encoded, Instant::now());
    if let Err(error) = result {
        tracing::warn!(%error, "desktop audio stopped while video continues");
        *opus = None;
    }
}

/// Use PCM durations within each capture batch and retain gaps when the endpoint
/// stops supplying samples, without synthesizing or transmitting silence.
struct AudioClock {
    origin: Instant,
    next: u64,
}

impl AudioClock {
    fn new() -> Self {
        Self {
            origin: Instant::now(),
            next: 0,
        }
    }

    fn append(&mut self, packets: &mut Vec<Packet>, encoded: Vec<OpusPacket>, now: Instant) {
        let Some(first) = encoded.first() else { return };
        let elapsed = u64::try_from(now.duration_since(self.origin).as_nanos()).unwrap_or(u64::MAX);
        let batch_duration = encoded.iter().map(|packet| packet.duration_ns).sum();
        let start = elapsed.saturating_sub(batch_duration);
        // The encoder can still hold a partial Opus frame. Sub-frame capture
        // and encoder scheduling jitter must not introduce gaps in continuous PCM.
        if start.saturating_sub(self.next) > first.duration_ns {
            self.next = start;
        }
        for packet in encoded {
            packets.push(Packet::Audio(
                packet.data.into(),
                Duration::from_nanos(packet.duration_ns),
                self.next,
            ));
            self.next += packet.duration_ns;
        }
    }
}

/// Cap acquisition for backends that do not pace it on display ticks.
#[cfg(any(not(windows), test))]
struct VideoCadence {
    period: Duration,
    next: Option<Instant>,
}

#[cfg(any(not(windows), test))]
impl VideoCadence {
    fn new(fps: f64) -> Self {
        Self {
            period: Duration::from_secs_f64(1.0 / fps),
            next: None,
        }
    }

    fn wait(&self, now: Instant) -> Duration {
        self.next
            .map_or(Duration::ZERO, |next| next.saturating_duration_since(now))
    }

    fn poll(&mut self, now: Instant) -> bool {
        if self.wait(now) != Duration::ZERO {
            return false;
        }
        // Advance on a fixed grid from the previous deadline. Measuring the next
        // period from `now` would add each frame's capture and encode time to
        // every interval, so the stream settles below the configured rate.
        self.next = Some(match self.next {
            // A deadline more than one period behind means capture or encoding
            // stalled. Resynchronize instead of bursting to catch up.
            Some(next) if next + self.period > now => next + self.period,
            _ => now + self.period,
        });
        true
    }
}

impl Drop for CapturePipeline {
    fn drop(&mut self) {
        if let Err(error) = self.close() {
            tracing::warn!(%error, "desktop capture cleanup failed");
        }
    }
}

fn append_video(packets: &mut Vec<Packet>, encoded: Vec<EncodedPacket>, fps: f64) {
    for packet in encoded {
        if packet.data.is_empty() {
            continue;
        }
        let duration = if packet.duration_ns == 0 {
            Duration::from_secs_f64(1.0 / fps)
        } else {
            Duration::from_nanos(packet.duration_ns)
        };
        packets.push(Packet::Video(
            packet.data.into(),
            duration,
            packet.timestamp_ns,
            packet.is_keyframe,
        ));
    }
}

/// Holds exactly one capture-owned surface until a newer frame replaces it.
/// The generic frame lets scheduling and ownership be exercised without a GPU.
struct RetainedVideoFrame<T> {
    latest: Option<(T, u64, Instant)>,
    last_timestamp: Option<u64>,
    keyframe_requested: bool,
}

impl<T> RetainedVideoFrame<T> {
    fn clear(&mut self) {
        self.latest = None;
        self.keyframe_requested = true;
        // Keep timestamps monotonic across a desktop/encoder replacement.
    }

    fn new() -> Self {
        Self {
            latest: None,
            last_timestamp: None,
            keyframe_requested: false,
        }
    }

    fn submit<R>(
        &mut self,
        captured: Option<(T, u64)>,
        display_timestamp_ns: Option<u64>,
        now: Instant,
        encode: impl FnOnce(&mut T, u64, bool) -> R,
    ) -> Option<R> {
        let fresh = captured.is_some();
        if let Some((frame, timestamp)) = captured {
            self.latest = Some((frame, timestamp, now));
        }
        if !fresh && display_timestamp_ns.is_none() && !self.keyframe_requested {
            return None;
        }
        let (frame, captured_timestamp, captured_at) = self.latest.as_mut()?;
        let mut timestamp = display_timestamp_ns.unwrap_or_else(|| {
            let elapsed =
                u64::try_from(now.duration_since(*captured_at).as_nanos()).unwrap_or(u64::MAX);
            captured_timestamp.saturating_add(elapsed)
        });
        if let Some(previous) = self.last_timestamp {
            // MF uses 100 ns ticks; preserve ordering after its time conversion.
            timestamp = timestamp.max(previous.saturating_add(100));
        }
        self.last_timestamp = Some(timestamp);
        let keyframe = std::mem::take(&mut self.keyframe_requested);
        Some(encode(frame, timestamp, keyframe))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_exit_keeps_already_encoded_video_and_audio_and_stops_audio_polling() {
        let mut opus = Some(OpusEncoder::new(&OpusEncoderConfig::default()).unwrap());
        let mut clock = AudioClock::new();
        let video = || Packet::Video(vec![1].into(), Duration::from_millis(16), 0, true);
        let mut packets = vec![video()];
        let frame = AudioFrame {
            samples: vec![0.1; 960 * 2],
            sample_rate: 48_000,
            channels: 2,
            timestamp_ns: 0,
        };
        let mut frames = [Ok(Some(frame)), Err(CaptureError::StreamEnded)].into_iter();
        append_audio(&mut packets, &mut opus, &mut clock, || {
            frames.next().unwrap()
        });
        assert!(matches!(
            packets.as_slice(),
            [Packet::Video(..), Packet::Audio(..)]
        ));

        let mut next_batch = vec![video()];
        append_audio(&mut next_batch, &mut opus, &mut clock, || {
            panic!("polled ended audio")
        });
        assert!(matches!(next_batch.as_slice(), [Packet::Video(..)]));
    }

    #[test]
    fn opus_clock_preserves_sample_spacing_batches_and_idle_gaps() {
        let mut clock = AudioClock::new();
        let mut packets = Vec::new();
        for (batch_end_ms, count) in [(44, 2), (61, 1), (140, 4), (2_100, 0), (2_140, 2)] {
            let encoded = (0..count)
                .map(|_| OpusPacket {
                    data: vec![1],
                    duration_ns: 20_000_000,
                })
                .collect();
            clock.append(
                &mut packets,
                encoded,
                clock.origin + Duration::from_millis(batch_end_ms),
            );
        }
        let times_ms: Vec<_> = packets
            .iter()
            .map(|packet| match packet {
                Packet::Audio(_, _, pts) => pts / 1_000_000,
                Packet::Video(..) => panic!("expected audio"),
            })
            .collect();
        assert_eq!(times_ms, [0, 20, 40, 60, 80, 100, 120, 2100, 2120]);
    }

    #[test]
    #[ignore = "requires an interactive desktop and hardware H.264 encoder"]
    fn preview_capture_encodes_bounded_frames() {
        let display = deskfleet_capture::displays()
            .unwrap()
            .into_iter()
            .next()
            .unwrap();
        let mut pipeline = CapturePipeline::new(
            DesktopConfig {
                display_id: display.id,
                force_codec: false,
                fps: 1.0,
                bitrate_bps: 150_000,
                max_bitrate_bps: 0,
                max_width: Some(320),
                max_height: Some(180),
            },
            Codec::H264,
            false,
        )
        .unwrap();
        let started = Instant::now();
        let mut frames = 0;
        while started.elapsed() < Duration::from_secs(3) {
            // Windows should emit idle samples without requesting keyframes.
            let batch = pipeline.poll(!cfg!(windows), false).unwrap();
            frames += batch
                .packets
                .iter()
                .filter(|packet| matches!(packet, Packet::Video(..)))
                .count();
        }
        #[cfg(windows)]
        assert!(frames >= 2, "display ticks must continue to submit video");
        assert!(frames > 0, "the local preview encoder must produce video");
        assert!(
            frames <= 4,
            "preview emitted {frames} frames in three seconds"
        );
        assert!(pipeline.dimensions.0 > 0 && pipeline.dimensions.0 <= 320);
        assert!(pipeline.dimensions.1 > 0 && pipeline.dimensions.1 <= 180);
        // Exercise the unsupported-retarget restart on a tick with no new pixels.
        let dimensions = pipeline.dimensions;
        pipeline.restart_encoder();
        pipeline
            .encode_tick(
                VideoTick {
                    frame: None,
                    display_timestamp_ns: None,
                },
                &mut Vec::new(),
            )
            .unwrap();
        assert!(pipeline.encoder.is_some());
        assert_eq!(pipeline.dimensions, dimensions);
        eprintln!(
            "local preview: {}x{}, {frames} H.264 frames in {:?}",
            pipeline.dimensions.0,
            pipeline.dimensions.1,
            started.elapsed()
        );
        pipeline.stop().unwrap();
    }
    #[test]
    fn preview_cadence_limits_capture_to_one_frame_per_second() {
        let now = Instant::now();
        let mut cadence = VideoCadence::new(1.0);
        assert!(cadence.poll(now));
        for millis in [1, 200, 500, 999] {
            assert!(!cadence.poll(now + Duration::from_millis(millis)));
        }
        assert!(cadence.poll(now + Duration::from_secs(1)));
    }

    #[test]
    fn display_ticks_use_one_timestamp_for_fresh_and_repeated_frames() {
        let mut retained = RetainedVideoFrame::new();
        let now = Instant::now();
        let mut output = Vec::new();
        let mut encode = |image: &mut u8, pts, keyframe| output.push((*image, pts, keyframe));

        // No usable pixels at startup. A pending request survives until a fresh image.
        retained.keyframe_requested = true;
        assert!(retained.submit(None, Some(0), now, &mut encode).is_none());
        retained.submit(Some((1, 90)), Some(100), now, &mut encode);
        retained.submit(None, Some(200), now, &mut encode);
        // A new desktop image replaces the repeated one on this very tick,
        // regardless of when its capture timestamp was sampled.
        retained.submit(Some((2, 175)), Some(300), now, &mut encode);
        // The next admitted tick follows a pause: no catch-up samples.
        retained.keyframe_requested = true;
        retained.submit(None, Some(1_000_000), now, &mut encode);
        assert_eq!(
            output,
            [
                (1, 100, true),
                (1, 200, false),
                (2, 300, false),
                (2, 1_000_000, true)
            ]
        );
    }

    #[test]
    fn capture_rate_does_not_decay_by_the_time_spent_encoding_each_frame() {
        let start = Instant::now();
        let mut cadence = VideoCadence::new(60.0);
        let period = Duration::from_secs_f64(1.0 / 60.0);
        // Each frame costs 8 ms of capture and encoding before the next poll.
        let work = Duration::from_millis(8);
        let mut now = start;
        let mut frames = 0;
        while now.duration_since(start) < Duration::from_secs(1) {
            if cadence.poll(now) {
                frames += 1;
                now += work;
            } else {
                now += cadence.wait(now).min(Duration::from_millis(5));
            }
        }
        // Measuring each period from `now` would add the 8 ms to every interval
        // and settle near 1/(16.7 + 8) ms ≈ 40 fps.
        assert!(
            frames >= 59,
            "expected the configured 60 fps, captured {frames}"
        );
        assert!(frames <= 61, "capture must not exceed its target: {frames}");
        let _ = period;
    }

    #[test]
    fn a_long_stall_resynchronizes_instead_of_bursting_to_catch_up() {
        let now = Instant::now();
        let mut cadence = VideoCadence::new(60.0);
        assert!(cadence.poll(now));
        // A one-second stall leaves the deadline far in the past.
        let resumed = now + Duration::from_secs(1);
        assert!(cadence.poll(resumed));
        // The next frame waits a full period rather than firing immediately.
        assert!(cadence.wait(resumed) > Duration::from_millis(10));
        assert!(!cadence.poll(resumed));
    }

    #[test]
    fn consecutive_deadlines_stay_on_a_fixed_grid() {
        let start = Instant::now();
        let mut cadence = VideoCadence::new(50.0);
        let period = Duration::from_secs_f64(1.0 / 50.0);
        assert!(cadence.poll(start));
        let first = cadence.next.unwrap();
        // Poll 3 ms late; the following deadline must still be one period on
        // from the previous deadline, not from this later observation.
        assert!(cadence.poll(first + Duration::from_millis(3)));
        assert_eq!(cadence.next.unwrap(), first + period);
    }

    #[test]
    fn desktop_change_discards_old_pixels_even_when_a_keyframe_is_requested() {
        let now = Instant::now();
        let mut retained = RetainedVideoFrame::new();
        assert_eq!(
            retained.submit(Some((7, 1_000)), None, now, |frame, _, _| *frame),
            Some(7)
        );
        retained.clear();
        assert!(
            retained
                .submit(None, Some(1_010), now, |_: &mut u8, _, _| panic!(
                    "old desktop must not be encoded"
                ))
                .is_none()
        );
        assert_eq!(
            retained.submit(Some((8, 0)), None, now, |frame, timestamp, keyframe| (
                *frame, timestamp, keyframe
            )),
            Some((8, 1_100, true))
        );
    }
    #[test]
    fn keyframe_feedback_resubmits_unchanged_frame_without_repeating_idle_polls() {
        let start = Instant::now();
        let mut retained = RetainedVideoFrame::new();
        let mut submitted = Vec::new();
        let mut encode = |frame: &mut u8, timestamp, keyframe| {
            submitted.push((*frame, timestamp, keyframe));
        };

        retained.submit(Some((7, 1_000)), None, start, &mut encode);
        assert!(
            retained
                .submit(None, None, start + Duration::from_millis(10), &mut encode)
                .is_none()
        );
        retained.keyframe_requested = true;
        retained.submit(None, None, start + Duration::from_millis(20), &mut encode);
        assert!(
            retained
                .submit(None, None, start + Duration::from_millis(30), &mut encode)
                .is_none()
        );
        retained.keyframe_requested = true;
        retained.submit(None, None, start + Duration::from_millis(40), &mut encode);
        // A newly queued capture may predate the most recent repeated frame.
        retained.submit(
            Some((8, 30_001_000)),
            None,
            start + Duration::from_millis(50),
            &mut encode,
        );
        assert_eq!(
            submitted,
            [
                (7, 1_000, false),
                (7, 20_001_000, true),
                (7, 40_001_000, true),
                (8, 40_001_100, false),
            ]
        );
        assert!(
            submitted
                .windows(2)
                .all(|pair| pair[0].1 / 100 < pair[1].1 / 100)
        );
    }

    #[test]
    fn retains_surface_until_replaced_and_coalesces_feedback_before_first_frame() {
        use std::cell::Cell;
        use std::rc::Rc;

        struct Surface(Rc<Cell<usize>>);
        impl Drop for Surface {
            fn drop(&mut self) {
                self.0.set(self.0.get() + 1);
            }
        }

        let dropped = Rc::new(Cell::new(0));
        let mut retained = RetainedVideoFrame::new();
        let now = Instant::now();
        retained.keyframe_requested = true;
        assert!(
            retained
                .submit(None, None, now, |_: &mut Surface, _, _| panic!(
                    "no capture yet"
                ))
                .is_none()
        );
        assert!(
            retained
                .submit(None, None, now, |_: &mut Surface, _, _| panic!(
                    "no capture yet"
                ))
                .is_none()
        );
        let keyframe = retained.submit(
            Some((Surface(Rc::clone(&dropped)), 0)),
            None,
            now,
            |_, _, keyframe| keyframe,
        );
        assert_eq!(keyframe, Some(true));
        assert_eq!(dropped.get(), 0);
        retained.submit(
            None,
            Some(10_000_000),
            now + Duration::from_millis(10),
            |_, _, _| {},
        );
        assert_eq!(
            dropped.get(),
            0,
            "a repeated frame must retain the same surface"
        );
        retained.submit(
            Some((Surface(Rc::clone(&dropped)), 20_000_000)),
            None,
            now + Duration::from_millis(20),
            |_, _, _| {},
        );
        assert_eq!(
            dropped.get(),
            1,
            "only the replaced surface returns to capture"
        );
        drop(retained);
        assert_eq!(dropped.get(), 2);
    }
}
