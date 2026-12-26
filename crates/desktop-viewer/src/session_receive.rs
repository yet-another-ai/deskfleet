//! Receive, reorder, decode and observe video independently of input/signaling.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use deskfleet_native::rtc::{Peer, VideoCodec, VideoReceiver};
use serde_json::json;
use tokio::sync::watch;

use super::Frames;
use crate::protocol;
use crate::stream_stats::{self, DecodeTotals, Meter};
use crate::{Error, Frame, WindowEvent, WindowNotifier};

#[path = "decode_input.rs"]
mod decode_input;

#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
enum ActiveDecoder {
    PyroWave(Box<crate::pyrowave_decoder::PyroWaveRtpDecoder>),
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
    Platform(Box<deskfleet_gstreamer_media::RtpVideoDecoder>),
    #[cfg(target_env = "ohos")]
    Platform(Box<crate::ohos_decoder::RtpVideoDecoder>),
    #[cfg(target_os = "windows")]
    Platform(Box<crate::windows_decoder::RtpVideoDecoder>),
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    Platform(Box<crate::macos_decoder::RtpVideoDecoder>),
    #[cfg(target_os = "android")]
    Platform(Box<crate::android_decoder::RtpVideoDecoder>),
}

#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
impl ActiveDecoder {
    fn open(
        payload_type: u8,
        codec: VideoCodec,
        width: u32,
        height: u32,
        frames: &Frames,
    ) -> Result<Self, Error> {
        if codec == VideoCodec::PyroWave {
            return Ok(Self::PyroWave(Box::new(
                crate::pyrowave_decoder::PyroWaveRtpDecoder::new(payload_type, Arc::clone(frames))?,
            )));
        }
        #[cfg(not(any(target_os = "windows", target_os = "android", target_env = "ohos")))]
        let _ = (width, height);
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        return Ok(Self::Platform(Box::new(
            deskfleet_gstreamer_media::RtpVideoDecoder::with_codec(
                payload_type,
                linux_codec(codec),
            )?,
        )));
        #[cfg(target_env = "ohos")]
        return Ok(Self::Platform(Box::new(
            crate::ohos_decoder::RtpVideoDecoder::with_codec(payload_type, codec, width, height)?,
        )));
        #[cfg(target_os = "windows")]
        return Ok(Self::Platform(Box::new(
            crate::windows_decoder::RtpVideoDecoder::with_codec(
                payload_type,
                codec,
                width,
                height,
            )?,
        )));
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        return Ok(Self::Platform(Box::new(
            crate::macos_decoder::RtpVideoDecoder::with_codec(payload_type, codec)?,
        )));
        #[cfg(target_os = "android")]
        return Ok(Self::Platform(Box::new(
            crate::android_decoder::RtpVideoDecoder::with_codec(
                payload_type,
                codec,
                width,
                height,
            )?,
        )));
    }

    fn try_push(&mut self, packet: &[u8]) -> Result<bool, Error> {
        match self {
            Self::PyroWave(decoder) => decoder.try_push(packet),
            Self::Platform(decoder) => Ok(decoder.try_push(packet)?),
        }
    }

    fn next_frame(
        &mut self,
        timeout: Duration,
        frames: &Frames,
        decoded: &AtomicU64,
    ) -> Result<Option<Frame>, Error> {
        #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
        let _ = (frames, decoded);
        match self {
            Self::PyroWave(decoder) => decoder.next_frame(timeout),
            Self::Platform(decoder) => {
                #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
                {
                    Ok(decoder.next_frame(timeout)?.map(|frame| Frame {
                        width: frame.width,
                        height: frame.height,
                        pixels: crate::FramePixels::Bgra(frame.pixels),
                        ready_at: Instant::now(),
                    }))
                }
                #[cfg(not(all(target_os = "linux", not(target_env = "ohos"))))]
                {
                    let mut demand = crate::rtp_video::OutputDemand {
                        pending: !frames.lock().is_empty(),
                        skipped: 0,
                        #[cfg(any(
                            target_os = "windows",
                            target_os = "android",
                            target_env = "ohos"
                        ))]
                        target: frames.gpu_target(),
                    };
                    let frame = decoder.next_frame(timeout, &mut demand)?;
                    if demand.skipped > 0 {
                        frames.lock().coalesced += demand.skipped;
                        decoded.fetch_add(demand.skipped, Ordering::Relaxed);
                    }
                    Ok(frame)
                }
            }
        }
    }

    fn set_reorder_window(&self, window: Duration) -> Result<(), Error> {
        match self {
            Self::PyroWave(_) => Ok(()),
            Self::Platform(decoder) => Ok(decoder.set_reorder_window(window)?),
        }
    }

    fn take_keyframe_request(&mut self) -> bool {
        match self {
            Self::PyroWave(decoder) => decoder.take_keyframe_request(),
            Self::Platform(decoder) => decoder.take_keyframe_request(),
        }
    }

    fn stop(&mut self) -> Result<(), Error> {
        match self {
            Self::PyroWave(decoder) => decoder.stop(),
            Self::Platform(decoder) => Ok(decoder.stop()?),
        }
    }
}

#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
pub(super) async fn receive(
    mut receiver: VideoReceiver,
    peer: Arc<Peer>,
    frames: Frames,
    proxy: WindowNotifier,
    shutdown: &mut watch::Receiver<bool>,
    (width, height): (u32, u32),
    sink: protocol::Sink,
) -> Result<(), Error> {
    let codec = receiver.codec();
    let (mut packets, incoming) = decode_input::channel(codec);
    use crate::receive_health::{Health, INITIAL_WINDOW, Recovery, Timing};
    // Requests carry the decoded-frame generation so a completed picture can
    // invalidate a stale decoder request before it causes a redundant IDR.
    let keyframe = Arc::new(AtomicU64::new(0));
    let reorder_ms = Arc::new(AtomicU64::new(INITIAL_WINDOW.as_millis() as u64));
    let decode_reorder = Arc::clone(&reorder_ms);
    let request = Arc::clone(&keyframe);
    let stopped = Arc::new(AtomicBool::new(false));
    let stop = Arc::clone(&stopped);
    // Decoded count and packed `width << 32 | height` for the Monitor panel.
    let decoded = Arc::new(AtomicU64::new(0));
    let decoded_size = Arc::new(AtomicU64::new(0));
    let (decoded_count, decoded_extent) = (Arc::clone(&decoded), Arc::clone(&decoded_size));
    // The window survives peer changes. Reset the counters before the first
    // decoded frame can reach it.
    let started = Instant::now();
    frames.submissions.lock().begin_peer(started);
    let (skipped_base, coalesced_base) = {
        let queue = frames.lock();
        (queue.dropped, queue.coalesced)
    };
    let mut meter = Meter::new(started);
    let decoded_frames = Arc::clone(&frames);
    let worker_sink = sink.clone();
    let mut worker = tokio::task::spawn_blocking(move || -> Result<(), Error> {
        let Ok(first_batch) = incoming.recv_blocking() else {
            return Ok(());
        };
        let mut decoder = ActiveDecoder::open(
            first_batch.first.payload_type,
            codec,
            width,
            height,
            &decoded_frames,
        )?;
        let mut pending = first_batch.into_packets().peekable();
        let mut announced = false;
        let mut applied_reorder = 0;
        while !stop.load(Ordering::Acquire) {
            let window = decode_reorder.load(Ordering::Relaxed);
            if window != applied_reorder {
                decoder.set_reorder_window(Duration::from_millis(window))?;
                applied_reorder = window;
            }
            if pending.peek().is_none() {
                match incoming.try_recv() {
                    Ok(batch) => pending = batch.into_packets().peekable(),
                    Err(async_channel::TryRecvError::Closed) => break,
                    Err(async_channel::TryRecvError::Empty) => {}
                }
            }
            let mut backpressured = false;
            if let Some(packet) = pending.peek() {
                if decoder.try_push(&packet.data)? {
                    pending.next();
                } else {
                    backpressured = true;
                }
            }
            // Only block waiting for decoded output when no input is immediately pending.
            let timeout = if backpressured || (pending.peek().is_none() && incoming.is_empty()) {
                Duration::from_millis(2)
            } else {
                Duration::ZERO
            };
            if let Some(frame) = decoder.next_frame(timeout, &decoded_frames, &decoded_count)? {
                if !announced {
                    worker_sink.emit(json!({"type":"videoReady"}))?;
                    announced = true;
                }
                tracing::debug!(
                    width = frame.width,
                    height = frame.height,
                    "viewer frame decoded"
                );
                decoded_count.fetch_add(1, Ordering::Relaxed);
                decoded_extent.store(
                    (u64::from(frame.width) << 32) | u64::from(frame.height),
                    Ordering::Relaxed,
                );
                let notify = {
                    let mut queue = decoded_frames.lock();
                    let was_empty = queue.is_empty();
                    queue.push(frame);
                    was_empty
                };
                if notify && proxy.send_event(WindowEvent::FrameReady).is_err() {
                    break;
                }
            }
            if decoder.take_keyframe_request() {
                request.store(
                    decoded_count.load(Ordering::Relaxed).saturating_add(1),
                    Ordering::Release,
                );
            }
        }
        decoder.stop()?;
        Ok(())
    });
    let mut keyframe_poll = tokio::time::interval(Duration::from_millis(20));
    let mut stats_tick = tokio::time::interval(Duration::from_secs(1));
    stats_tick.tick().await;
    let mut keyframe_requests = 0;
    let mut timing = Timing::default();
    let mut recovery = Recovery::default();
    let mut health = Health::default();
    let mut keyframe_recoveries = 0_u64;
    let mut recovery_total_ms = 0_u64;
    if frames.is_surface_attached() {
        stream_stats::publish(Default::default());
    }
    let mut completed = None;
    let result: Result<(), Error> = async {
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                result = &mut worker => { completed = Some(result); break; },
                packet = receiver.next_packet() => match packet? {
                    Some(packet) => {
                        recovery.packet(packet.received_at);
                        health.packet(packet.received_at);
                        meter.packet(packet.data.len(), packet.sequence_number, packet.timestamp, packet.received_at);
                        tokio::select! {
                            _ = shutdown.changed() => break,
                            sent = packets.send(packet) => if sent.is_err() { break; },
                        }
                    }
                    None => break,
                },
                _ = keyframe_poll.tick() => {
                    if packets.flush_expired(Instant::now()).is_err() { break; }
                    let now = Instant::now();
                    let count = decoded.load(Ordering::Relaxed);
                    let attempts = recovery.attempts;
                    if let Some(elapsed) = recovery.decoded(count, now) && attempts > 0 {
                        keyframe_recoveries += 1;
                        let recovery_ms = elapsed.as_millis() as u64;
                        recovery_total_ms = recovery_total_ms.saturating_add(recovery_ms);
                        tracing::info!(recovery_ms, attempts, keyframe_recoveries, "viewer video recovery completed");
                    }
                    let requested = keyframe.swap(0, Ordering::AcqRel);
                    if requested > count {
                        recovery.request(now);
                    }
                    if recovery.due(now, &timing) {
                        keyframe_requests += 1;
                        tracing::debug!(attempt = recovery.attempts, reorder_ms = timing.window.as_millis() as u64, "requesting viewer keyframe recovery");
                        receiver.request_keyframe().await?;
                    }
                },
                _ = stats_tick.tick() => {
                    let size = decoded_size.load(Ordering::Relaxed);
                    let now = Instant::now();
                    let submissions = frames.submissions.lock().sample(now);
                    let (evictions, coalesced) = {
                        let queue = frames.lock();
                        (queue.dropped.saturating_sub(skipped_base), queue.coalesced.saturating_sub(coalesced_base))
                    };
                    let totals = DecodeTotals {
                        decoded: decoded.load(Ordering::Relaxed),
                        submissions,
                        size: ((size >> 32) as u32, size as u32),
                        skipped: evictions + coalesced,
                        keyframe_requests,
                    };
                    let stats = meter.sample(now, totals);
                    let rtt = tokio::time::timeout(Duration::from_millis(50), peer.round_trip_time()).await.ok().flatten();
                    timing.update(rtt, stats.jitter_ms);
                    reorder_ms.store(timing.window.as_millis() as u64, Ordering::Relaxed);
                    if let Some((state, elapsed)) = health.sample(now, totals.decoded) {
                        tracing::info!(state, duration_ms = elapsed.as_millis() as u64, freezes = health.freezes, recoveries = health.recoveries, "viewer video progress changed");
                    }
                    tracing::debug!(
                        rtt_ms = rtt.map(|value| value.as_millis() as u64),
                        jitter_ms = stats.jitter_ms,
                        reorder_ms = timing.window.as_millis() as u64,
                        bitrate_bps = stats.bitrate_bps,
                        decoded_fps = stats.decoded_fps, submitted_fps = stats.fps,
                        queue_evictions = evictions, coalesced_frames = coalesced,
                        skipped_frames = stats.skipped_frames,
                        max_submit_gap_ms = submissions.max_gap.as_secs_f64() * 1000.,
                        last_submit_age_ms = submissions.age.map(|age| age.as_millis() as u64),
                        packet_loss = stats.packet_loss,
                        keyframe_requests, keyframe_recoveries, recovery_total_ms,
                        freezes = health.freezes, recoveries = health.recoveries,
                        media_idle_ms = health.media_idle(now).map(|value| value.as_millis() as u64),
                        "viewer receive health"
                    );
                    if frames.is_surface_attached() {
                        stream_stats::publish(stats);
                    }
                },
            }
        }
        Ok(())
    }.await;
    if frames.is_surface_attached() {
        stream_stats::publish(Default::default());
    }
    stopped.store(true, Ordering::Release);
    drop(packets);
    match completed {
        Some(result) => result??,
        None => worker.await??,
    }
    result
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
)))]
pub(super) async fn receive(
    _receiver: VideoReceiver,
    _peer: Arc<Peer>,
    _frames: Frames,
    _proxy: WindowNotifier,
    _shutdown: &mut watch::Receiver<bool>,
    _size: (u32, u32),
    _sink: protocol::Sink,
) -> Result<(), Error> {
    Err("native desktop decoding is supported on Linux, Windows, macOS, Android, and iOS".into())
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
fn linux_codec(codec: VideoCodec) -> deskfleet_gstreamer_media::Codec {
    match codec {
        VideoCodec::H264 => deskfleet_gstreamer_media::Codec::H264,
        VideoCodec::H265 => deskfleet_gstreamer_media::Codec::H265,
        VideoCodec::Av1 => deskfleet_gstreamer_media::Codec::Av1,
        VideoCodec::PyroWave => unreachable!("PyroWave uses its own GPU decoder"),
    }
}
