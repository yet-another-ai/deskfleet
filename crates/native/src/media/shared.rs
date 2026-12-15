//! Registration-owned capture sources and independently cancellable viewers.

use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use deskfleet_encoder::Codec;
use tokio::sync::{broadcast, oneshot, watch};
use tokio::task::JoinHandle;

use super::budget::CaptureBudget;
use super::keyframes::KeyframeRequests;
use super::{CaptureSource, DesktopConfig, FIRST_FRAME_TIMEOUT, MediaError, Packet};
use crate::rtc::{Peer, VideoCodec};

/// Keep video buffering shallow so slow viewers jump to a fresh IDR instead of building latency.
const VIDEO_BUFFER_CAPACITY: usize = 8;
/// Hold independent 20 ms Opus packets separately so audio neither blocks nor evicts video.
const AUDIO_BUFFER_CAPACITY: usize = 16;

#[derive(Clone)]
struct VideoPacket {
    data: bytes::Bytes,
    duration: Duration,
    timestamp_ns: u64,
    keyframe: bool,
}

impl From<VideoPacket> for Packet {
    fn from(packet: VideoPacket) -> Self {
        Self::Video(
            packet.data,
            packet.duration,
            packet.timestamp_ns,
            packet.keyframe,
        )
    }
}

#[derive(Clone)]
struct AudioPacket {
    data: bytes::Bytes,
    duration: Duration,
    timestamp_ns: u64,
}

impl From<AudioPacket> for Packet {
    fn from(packet: AudioPacket) -> Self {
        Self::Audio(packet.data, packet.duration, packet.timestamp_ns)
    }
}

struct Subscription {
    membership: Membership,
    video: broadcast::Receiver<VideoPacket>,
    audio: Option<broadcast::Receiver<AudioPacket>>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Profile {
    display: u32,
    codec: &'static str,
    audio: bool,
    fps: u64,
    bitrate: u32,
    max_bitrate: u32,
    bounds: (Option<u32>, Option<u32>),
}

impl Profile {
    fn new(config: &DesktopConfig, codec: Codec, audio: bool) -> Self {
        Self {
            display: config.display_id,
            codec: codec.as_str(),
            audio,
            fps: config.fps.to_bits(),
            bitrate: config.bitrate_bps,
            max_bitrate: config.max_bitrate_bps,
            bounds: (config.max_width, config.max_height),
        }
    }
}

/// Own one pool per authorized Machine registration, never across Teams/backends.
/// Creating a pool does not acquire desktop access or initialize media hardware.
#[derive(Default)]
pub struct DesktopStreamPool {
    sources: Mutex<HashMap<Profile, Weak<Source>>>,
}

impl DesktopStreamPool {
    /// Attach an authorized viewer, sharing capture only for an identical media profile.
    pub async fn start(
        &self,
        peer: Arc<Peer>,
        config: DesktopConfig,
    ) -> Result<DesktopStream, MediaError> {
        let codec = match peer.video_codec() {
            Some(VideoCodec::H264) => Codec::H264,
            Some(VideoCodec::H265) => Codec::H265,
            Some(VideoCodec::Av1) => Codec::AV1,
            Some(VideoCodec::PyroWave) => Codec::PyroWave,
            None => return Err(MediaError::InvalidConfig("peer has no video track")),
        };
        let mut config = config;
        if codec == Codec::PyroWave
            && config.max_width.is_none()
            && config.max_height.is_none()
            && config.bitrate_bps <= crate::rtc::DEFAULT_VIDEO_CEILING_BPS
        {
            // Default PyroWave LAN streams to a high-bandwidth ceiling when
            // callers omit an explicit high bitrate.
            config.bitrate_bps = crate::rtc::PYROWAVE_DEFAULT_CEILING_BPS;
            if config.max_bitrate_bps != 0 && config.max_bitrate_bps < config.bitrate_bps {
                config.max_bitrate_bps = config.bitrate_bps;
            }
        }
        let audio = peer.has_audio();
        let source_config = config.clone();
        self.start_with(peer, config, codec, audio, move || {
            CaptureSource::open(source_config, codec, audio).map(|source| Box::new(source) as _)
        })
        .await
    }

    async fn start_with(
        &self,
        viewer: Arc<dyn Viewer>,
        config: DesktopConfig,
        codec: Codec,
        audio: bool,
        open: impl FnOnce() -> Result<Box<dyn Capture>, MediaError> + Send + 'static,
    ) -> Result<DesktopStream, MediaError> {
        config.validate()?;
        let profile = Profile::new(&config, codec, audio);
        let mut open = Some(open);
        let subscription = loop {
            let source = {
                let mut sources = self.sources.lock();
                sources.retain(|_, source| source.strong_count() > 0);
                if let Some(source) = sources.get(&profile).and_then(Weak::upgrade) {
                    source
                } else {
                    let source = Arc::new(Source::new(codec));
                    sources.insert(profile.clone(), Arc::downgrade(&source));
                    source
                }
            };
            if let Some(subscription) = source.attach(Arc::clone(&viewer), audio) {
                // Only the first subscriber starts the worker. Attach and start are
                // synchronous, so cancellation cannot leave an unstarted source behind.
                source.start(&mut open);
                break subscription;
            }
            // Last-detach has committed to shutdown. Wait for hardware release before
            // replacing that source, avoiding a temporary extra encoder on reconnect.
            let _ = source.finished().await;
            let mut sources = self.sources.lock();
            if sources
                .get(&profile)
                .is_some_and(|entry| entry.ptr_eq(&Arc::downgrade(&source)))
            {
                sources.remove(&profile);
            }
        };
        let Subscription {
            membership,
            video,
            audio,
        } = subscription;
        let (shutdown, shutdown_rx) = watch::channel(());
        let (ready, started) = oneshot::channel();
        let source = Arc::clone(&membership.source);
        let auto_pyrowave = codec == Codec::PyroWave && !config.force_codec;
        let delivery = tokio::spawn(async move {
            let mut media = tokio::select! {
                biased;
                result = deliver(&source, &viewer, video, audio, shutdown_rx, ready) => result,
                Some(error) = sustained_low_bandwidth(&source, viewer.as_ref()), if auto_pyrowave => Err(error),
            };
            let last = membership.detach();
            let completion = if last {
                source.finished().await.map(Some)
            } else {
                Ok(source.completion.borrow().clone())
            };
            let cleanup = match completion {
                Ok(Some(outcome)) => {
                    media = media.and(outcome.media.map_err(MediaError::Shared));
                    outcome.cleanup.map_err(MediaError::Shared)
                }
                Ok(None) => Ok(()),
                Err(error) => Err(error),
            };
            if let Err(error) = media.as_ref().and(cleanup.as_ref()) {
                viewer.report_error(error);
            }
            DeliveryOutcome { media, cleanup }
        });
        let stream = DesktopStream {
            shutdown: Some(shutdown),
            delivery: Some(delivery),
        };
        match started.await {
            Ok(()) => Ok(stream),
            Err(_) => {
                let outcome = stream.finish().await?;
                outcome.media?;
                outcome.cleanup?;
                Err(MediaError::Startup)
            }
        }
    }
}

/// One viewer's subscription. Stopping it leaves the shared source alive while
/// other viewers remain; the final stop waits for capture/encoder cleanup.
pub struct DesktopStream {
    shutdown: Option<watch::Sender<()>>,
    delivery: Option<JoinHandle<DeliveryOutcome>>,
}

struct DeliveryOutcome {
    media: Result<(), MediaError>,
    cleanup: Result<(), MediaError>,
}

impl DesktopStream {
    /// Start a standalone source when no registration-owned pool is supplied.
    pub async fn start(peer: Arc<Peer>, config: DesktopConfig) -> Result<Self, MediaError> {
        DesktopStreamPool::default().start(peer, config).await
    }

    pub fn is_finished(&self) -> bool {
        self.delivery.as_ref().is_none_or(JoinHandle::is_finished)
    }

    /// Wait for release without replaying a media failure already reported to the peer.
    pub async fn stop(self) -> Result<(), MediaError> {
        self.finish().await?.cleanup
    }

    async fn finish(mut self) -> Result<DeliveryOutcome, MediaError> {
        self.shutdown.take();
        match self.delivery.take() {
            Some(delivery) => Ok(delivery.await?),
            None => Ok(DeliveryOutcome {
                media: Ok(()),
                cleanup: Ok(()),
            }),
        }
    }
}

impl Drop for DesktopStream {
    fn drop(&mut self) {
        self.shutdown.take();
        if let Some(delivery) = &self.delivery {
            delivery.abort();
        }
    }
}

// These two boundaries let ownership and fan-out be tested without GPU access
// or a negotiated network connection. Production capture stays on one OS thread.
trait Capture {
    fn poll(
        &mut self,
        keyframe: bool,
        budget: Option<CaptureBudget>,
        video_paused: bool,
    ) -> Result<super::CaptureBatch, MediaError>;
    fn stop(self: Box<Self>) -> Result<(), MediaError>;
}

impl Capture for CaptureSource {
    fn poll(
        &mut self,
        keyframe: bool,
        budget: Option<CaptureBudget>,
        video_paused: bool,
    ) -> Result<super::CaptureBatch, MediaError> {
        CaptureSource::poll(self, keyframe, budget, video_paused)
    }

    fn stop(self: Box<Self>) -> Result<(), MediaError> {
        CaptureSource::stop(*self)
    }
}

#[async_trait]
trait Viewer: Send + Sync {
    fn take_keyframe_request(&self) -> bool;
    fn target_bitrate(&self) -> Option<watch::Receiver<f64>>;
    fn video_send_congested(&self) -> bool;
    fn audio_enabled(&self) -> bool;
    fn report_error(&self, error: &MediaError);
    async fn write(&self, packet: Packet) -> Result<(), MediaError>;
}

#[async_trait]
impl Viewer for Peer {
    fn take_keyframe_request(&self) -> bool {
        self.take_keyframe_request()
    }
    fn target_bitrate(&self) -> Option<watch::Receiver<f64>> {
        self.subscribe_target_bitrate()
    }
    fn video_send_congested(&self) -> bool {
        self.video_send_congested()
    }
    fn audio_enabled(&self) -> bool {
        self.audio_enabled()
    }
    fn report_error(&self, error: &MediaError) {
        self.report_media_error(error.to_string(), error.fallback_reason());
    }
    async fn write(&self, packet: Packet) -> Result<(), MediaError> {
        match packet {
            Packet::Video(data, duration, timestamp_ns, keyframe) => {
                if keyframe {
                    self.begin_video_keyframe();
                }
                self.write_video_at(data, duration, timestamp_ns).await
            }
            Packet::Audio(data, duration, timestamp_ns) => {
                self.write_audio_at(data, duration, Some(timestamp_ns))
                    .await
            }
        }
        .map_err(|error| MediaError::Transport(error.to_string()))
    }
}

struct Member {
    viewer: Arc<dyn Viewer>,
    bitrate: Option<watch::Receiver<f64>>,
    audio: bool,
}

#[derive(Default)]
struct Members {
    next: u64,
    viewers: HashMap<u64, Member>,
}

#[derive(Clone)]
struct CaptureOutcome {
    media: Result<(), Arc<MediaError>>,
    cleanup: Result<(), Arc<MediaError>>,
}

impl CaptureOutcome {
    fn new(media: Result<(), MediaError>, cleanup: Result<(), MediaError>) -> Self {
        Self {
            media: media.map_err(Arc::new),
            cleanup: cleanup.map_err(Arc::new),
        }
    }
}

struct Source {
    pyrowave: bool,
    members: Mutex<Members>,
    started: AtomicBool,
    stopping: AtomicBool,
    keyframe: AtomicBool,
    encoder_started: AtomicBool,
    video_packets: broadcast::Sender<VideoPacket>,
    audio_packets: broadcast::Sender<AudioPacket>,
    video_ready: watch::Sender<bool>,
    completion: watch::Sender<Option<CaptureOutcome>>,
}

impl Source {
    fn new(codec: Codec) -> Self {
        Self {
            pyrowave: codec == Codec::PyroWave,
            members: Mutex::new(Members::default()),
            started: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
            keyframe: AtomicBool::new(true),
            encoder_started: AtomicBool::new(false),
            video_packets: broadcast::channel(VIDEO_BUFFER_CAPACITY).0,
            audio_packets: broadcast::channel(AUDIO_BUFFER_CAPACITY).0,
            video_ready: watch::channel(false).0,
            completion: watch::channel(None).0,
        }
    }

    fn attach(self: &Arc<Self>, viewer: Arc<dyn Viewer>, audio: bool) -> Option<Subscription> {
        let mut members = self.members.lock();
        if self.stopping.load(Ordering::Relaxed) {
            return None;
        }
        let id = members.next;
        members.next += 1;
        let video = self.video_packets.subscribe();
        let audio_packets = audio.then(|| self.audio_packets.subscribe());
        members.viewers.insert(
            id,
            Member {
                bitrate: viewer.target_bitrate(),
                viewer,
                audio,
            },
        );
        self.keyframe.store(true, Ordering::Relaxed);
        Some(Subscription {
            membership: Membership {
                source: Arc::clone(self),
                id: Some(id),
            },
            video,
            audio: audio_packets,
        })
    }

    fn start(
        self: &Arc<Self>,
        open: &mut Option<impl FnOnce() -> Result<Box<dyn Capture>, MediaError> + Send + 'static>,
    ) {
        if self.started.swap(true, Ordering::Relaxed) {
            return;
        }
        let open = open.take().expect("new capture source requires a factory");
        let source = Arc::clone(self);
        let capture = tokio::task::spawn_blocking(move || source.capture(open));
        let source = Arc::clone(self);
        tokio::spawn(async move {
            let outcome = match capture.await {
                Ok(outcome) => outcome,
                Err(error) => {
                    // A panicked worker has not confirmed hardware cleanup.
                    let error = Arc::new(MediaError::from(error));
                    CaptureOutcome {
                        media: Err(Arc::clone(&error)),
                        cleanup: Err(error),
                    }
                }
            };
            // Fence attachment before publishing completion, including worker panics.
            let _members = source.members.lock();
            source.stopping.store(true, Ordering::Relaxed);
            source.completion.send_replace(Some(outcome));
        });
    }

    fn feedback(&self) -> (bool, Option<CaptureBudget>, bool) {
        let mut keyframe = self.keyframe.swap(false, Ordering::Relaxed);
        let mut budget: Option<CaptureBudget> = None;
        let mut video_paused = true;
        let mut members = self.members.lock();
        for member in members.viewers.values_mut() {
            keyframe |= member.viewer.take_keyframe_request();
            // One healthy viewer still needs current frames. A slow viewer has
            // its own bounded delivery and can recover without pausing others.
            video_paused &= member.viewer.video_send_congested();
            if let Some(bitrate) = &mut member.bitrate {
                let target = *bitrate.borrow_and_update();
                if let Some(target) = CaptureBudget::for_estimate(
                    target,
                    member.audio && member.viewer.audio_enabled(),
                    self.pyrowave,
                ) {
                    budget = Some(budget.map_or(target, |current| current.combine(target)));
                }
            }
        }
        (keyframe, budget, video_paused)
    }

    fn capture(
        &self,
        open: impl FnOnce() -> Result<Box<dyn Capture>, MediaError>,
    ) -> CaptureOutcome {
        let mut capture = match open() {
            Ok(capture) => capture,
            Err(error) => return CaptureOutcome::new(Err(error), Ok(())),
        };
        let deadline = Instant::now() + FIRST_FRAME_TIMEOUT;
        let mut has_video = false;
        let mut keyframes = KeyframeRequests::default();
        let result = (|| {
            while !self.stopping.load(Ordering::Relaxed) {
                if !has_video && Instant::now() >= deadline {
                    return Err(self.startup_error());
                }
                let (keyframe, bitrate, video_paused) = self.feedback();
                let keyframe = keyframes.poll(keyframe, video_paused, Instant::now());
                let batch = capture.poll(keyframe, bitrate, video_paused)?;
                self.encoder_started
                    .store(batch.encoder_started, Ordering::Relaxed);
                for packet in batch.packets {
                    match packet {
                        Packet::Video(data, duration, timestamp_ns, keyframe) => {
                            if data.is_empty() {
                                continue;
                            }
                            let first_video = !has_video;
                            let _ = self.video_packets.send(VideoPacket {
                                data,
                                duration,
                                timestamp_ns,
                                keyframe,
                            });
                            if first_video {
                                has_video = true;
                                self.video_ready.send_replace(true);
                            }
                        }
                        Packet::Audio(data, duration, timestamp_ns) => {
                            // Viewers wait for video before consuming media.
                            // Warmup audio cannot be played yet and must not fill the queue.
                            if data.is_empty() || !has_video {
                                continue;
                            }
                            let _ = self.audio_packets.send(AudioPacket {
                                data,
                                duration,
                                timestamp_ns,
                            });
                        }
                    }
                }
            }
            Ok(())
        })();
        CaptureOutcome::new(result, capture.stop())
    }

    fn startup_error(&self) -> MediaError {
        if self.encoder_started.load(Ordering::Relaxed) {
            MediaError::EncoderStall
        } else {
            MediaError::FirstFrameTimeout
        }
    }

    async fn finished(&self) -> Result<CaptureOutcome, MediaError> {
        let mut completion = self.completion.subscribe();
        loop {
            if let Some(result) = completion.borrow_and_update().clone() {
                return Ok(result);
            }
            completion
                .changed()
                .await
                .map_err(|_| MediaError::Startup)?;
        }
    }

    async fn media_finished(&self) -> Result<(), MediaError> {
        self.finished().await?.media.map_err(MediaError::Shared)
    }
}

struct Membership {
    source: Arc<Source>,
    id: Option<u64>,
}

impl Membership {
    fn detach(mut self) -> bool {
        self.remove()
    }

    fn remove(&mut self) -> bool {
        let Some(id) = self.id.take() else {
            return false;
        };
        let mut members = self.source.members.lock();
        members.viewers.remove(&id);
        let last = members.viewers.is_empty();
        if last {
            self.source.stopping.store(true, Ordering::Relaxed);
        }
        last
    }
}

impl Drop for Membership {
    fn drop(&mut self) {
        self.remove();
    }
}

// Congestion belongs to a single RTC peer. Its codec choice must not stop
// other viewers sharing the same capture and encoder.
async fn sustained_low_bandwidth(source: &Source, viewer: &dyn Viewer) -> Option<MediaError> {
    let mut bitrate = viewer.target_bitrate()?;
    source
        .video_ready
        .subscribe()
        .wait_for(|ready| *ready)
        .await
        .ok()?;
    let threshold = crate::rtc::pyrowave_downgrade_bandwidth_bps() as f64;
    let below = |bps: &f64| bps.is_finite() && *bps > 0.0 && *bps < threshold;
    loop {
        bitrate.wait_for(below).await.ok()?;
        match tokio::time::timeout(Duration::from_secs(3), bitrate.wait_for(|bps| !below(bps)))
            .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(_)) => return None,
            Err(_) => break,
        }
    }
    tracing::info!(
        estimate_mbps = *bitrate.borrow() / 1e6,
        threshold_mbps = threshold / 1e6,
        "PyroWave send-side bandwidth stayed below the automatic downgrade threshold"
    );
    Some(MediaError::LowBandwidth)
}

async fn deliver(
    source: &Source,
    viewer: &Arc<dyn Viewer>,
    mut video: broadcast::Receiver<VideoPacket>,
    audio: Option<broadcast::Receiver<AudioPacket>>,
    mut shutdown: watch::Receiver<()>,
    ready: oneshot::Sender<()>,
) -> Result<(), MediaError> {
    // The producer owns the post-open first-output deadline and its encoder
    // failure classification. A viewer's deadline cannot consume that budget.
    let mut video_ready = source.video_ready.subscribe();
    tokio::select! {
        biased;
        _ = shutdown.changed() => return Ok(()),
        result = source.media_finished() => return result,
        result = video_ready.wait_for(|ready| *ready) => {
            result.map_err(|_| MediaError::Startup)?;
        }
    }
    let deadline = tokio::time::sleep(FIRST_FRAME_TIMEOUT);
    tokio::pin!(deadline);
    loop {
        let packet = tokio::select! {
            biased;
            _ = shutdown.changed() => return Ok(()),
            result = source.media_finished() => return result,
            _ = &mut deadline => {
                return Err(MediaError::Transport("desktop media delivery did not start within 30 seconds".to_owned()));
            }
            packet = video.recv() => match packet {
                Ok(packet) => packet,
                Err(broadcast::error::RecvError::Lagged(_)) => {
                    video = video.resubscribe();
                    source.keyframe.store(true, Ordering::Relaxed);
                    continue;
                }
                Err(broadcast::error::RecvError::Closed) => return Ok(()),
            },
        };
        if !packet.keyframe {
            continue;
        }
        tokio::select! {
            biased;
            _ = shutdown.changed() => return Ok(()),
            result = source.media_finished() => return result,
            _ = &mut deadline => {
                return Err(MediaError::Transport("desktop media delivery did not start within 30 seconds".to_owned()));
            }
            result = viewer.write(packet.into()) => result?,
        }
        break;
    }
    let _ = ready.send(());
    let streams = async {
        if let Some(audio) = audio {
            tokio::try_join!(
                deliver_video(source, viewer, video),
                deliver_audio(viewer, audio),
            )?;
            Ok(())
        } else {
            deliver_video(source, viewer, video).await
        }
    };
    tokio::select! {
        biased;
        _ = shutdown.changed() => Ok(()),
        result = source.media_finished() => result,
        result = streams => result,
    }
}

async fn deliver_video(
    source: &Source,
    viewer: &Arc<dyn Viewer>,
    mut packets: broadcast::Receiver<VideoPacket>,
) -> Result<(), MediaError> {
    let mut waiting_keyframe = false;
    loop {
        let packet = match packets.recv().await {
            Ok(packet) => packet,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                // Discard pending dependent deltas and recover at a fresh IDR
                // without building latency or interrupting audio delivery.
                packets = packets.resubscribe();
                waiting_keyframe = true;
                source.keyframe.store(true, Ordering::Relaxed);
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => return Ok(()),
        };
        if waiting_keyframe {
            if !packet.keyframe {
                continue;
            }
            waiting_keyframe = false;
        }
        viewer.write(packet.into()).await?;
    }
}

async fn deliver_audio(
    viewer: &Arc<dyn Viewer>,
    mut packets: broadcast::Receiver<AudioPacket>,
) -> Result<(), MediaError> {
    loop {
        let packet = match packets.recv().await {
            Ok(packet) => packet,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                // Opus frames are independent and carry absolute timestamps, so
                // jumping to the live edge preserves RTP timing without touching video.
                packets = packets.resubscribe();
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => return Ok(()),
        };
        viewer.write(packet.into()).await?;
    }
}

#[cfg(test)]
mod tests;
