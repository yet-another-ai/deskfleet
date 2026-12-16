//! Native WebRTC transport adapted from desk-fleet's media-plane streamer.
//!
//! The daemon supplies authenticated signaling and owns each peer. No capture
//! backend or display is initialized by this module. Encoded frames stay in Rust
//! when written to the media tracks.

mod channels;
mod codecs;
mod congestion;
mod events;
mod feedback;
mod h265_payloader;
mod input_channels;
mod lan;
mod lan_nic;
pub mod mobile_ports;
mod pacing;
mod ports;
mod pyrowave_payloader;
mod receive;
mod recovery;
mod repair;
mod runtime;
mod sample_track;
mod types;

pub use congestion::{
    BitrateController, DEFAULT_VIDEO_CEILING_BPS, INITIAL_BITRATE_BPS, MIN_BITRATE_BPS,
    PYROWAVE_DEFAULT_CEILING_BPS, PYROWAVE_DOWNGRADE_BANDWIDTH_BPS, PYROWAVE_INITIAL_BITRATE_BPS,
    PYROWAVE_MIN_BANDWIDTH_BPS, bitrate_ceiling,
};
pub use lan::{
    BW_PROBE_CHANNEL, LanProbeOutcome, is_intranet_ip, pyrowave_downgrade_bandwidth_bps,
    pyrowave_min_bandwidth_bps,
};

#[cfg(test)]
mod tests;

use parking_lot::Mutex as StdMutex;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use bytes::Bytes;
pub use channels::MAX_DATA_MESSAGE_SIZE;
pub use receive::{AudioReceiver, ReceivedVideoPacket, VideoReceiver};
use rtc::interceptor::Slot;
use rtc::media::Sample;
use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use sample_track::SampleTrack;
use tokio::sync::{Mutex, Semaphore, broadcast, watch};
use tokio::task::JoinHandle;
pub use types::{
    IceCandidate, IceServer, LanPathStatus, PeerConfig, PeerError, PeerEvent, PeerState, Result,
    VideoCodec,
};
use webrtc::media_stream::track_local::{TrackLocal, TrackLocalEvent};
use webrtc::peer_connection::{
    CongestionFeedback, PeerConnection, PeerConnectionBuilder, RTCConfigurationBuilder,
    RTCIceCandidateInit, RTCIceServer, RTCIceTransportPolicy, RTCSessionDescription, Registry,
    SettingEngineBuilder, configure_congestion_control, register_default_interceptors,
};

const EVENT_CAPACITY: usize = 4_096;
const SCTP_MAX_RECEIVE_BUFFER_BYTES: u32 = 8 * 1024 * 1024;
// Initial ICE checking lasts 30 seconds. Budget for its 150 scheduled checks
// at the default 200 ms cadence plus early checks triggered by trickle ICE.
const ICE_MAX_BINDING_REQUESTS: u16 = 300;
// Give a signaled host candidate a head start over a working peer-reflexive pair.
const ICE_PRFLX_ACCEPTANCE_MIN_WAIT: Duration = Duration::from_millis(100);
const _: () = assert!(channels::DATA_EVENT_CAPACITY < EVENT_CAPACITY);

/// One independently owned peer connection. Call [`close`](Self::close) when
/// its session ends; dropping it schedules best-effort asynchronous cleanup.
pub struct Peer {
    pc: Arc<dyn PeerConnection>,
    video: Option<Arc<SampleTrack>>,
    audio: Option<Arc<SampleTrack>>,
    audio_enabled: AtomicBool,
    video_codec: Option<VideoCodec>,
    receiving_video: bool,
    video_receiver: StdMutex<Option<VideoReceiver>>,
    audio_receiver: StdMutex<Option<AudioReceiver>>,
    channels: channels::Channels,
    ports: ports::Forwarding,
    probe_channel: lan::ProbeChannelSlot,
    events: broadcast::Sender<PeerEvent>,
    receiver: Mutex<broadcast::Receiver<PeerEvent>>,
    data_permits: Arc<Semaphore>,
    keyframe_requested: Arc<AtomicBool>,
    /// TWCC/GCC target bitrate (bits/sec) for sending video peers; `None` otherwise.
    target_bitrate: Option<watch::Receiver<f64>>,
    pacing: Option<pacing::PacingHandle>,
    #[cfg(feature = "host")]
    media_failure: StdMutex<Option<(String, Option<String>)>>,
    #[cfg(feature = "host")]
    split_input_channels: std::sync::OnceLock<bool>,
    closing: AtomicBool,
    closed: watch::Sender<bool>,
    close_lock: Mutex<()>,
    readers: Mutex<Vec<JoinHandle<()>>>,
    runtime: tokio::runtime::Handle,
}

impl Peer {
    /// Create a peer with optional sending tracks and caller-provided ICE
    /// servers. The default configuration supports DataChannels only.
    pub async fn new(config: PeerConfig) -> Result<Self> {
        let media = codecs::media_engine(&config)?;
        Self::with_media_engine(config, media).await
    }

    async fn with_media_engine(
        config: PeerConfig,
        media: webrtc::peer_connection::MediaEngine,
    ) -> Result<Self> {
        Self::build(config, media, false).await
    }

    /// Create a receive-only video peer for a native viewer. The selected codec
    /// is advertised in the offer, and no local media track is created.
    ///
    /// Take the single packet consumer with [`Self::take_video_receiver`].
    /// When requested, an independent receive-only Opus track is also negotiated.
    pub async fn new_video_receiver(config: PeerConfig) -> Result<Self> {
        if config.video.is_none() {
            return Err(PeerError::VideoReceive(
                "video reception requires a video codec",
            ));
        }
        let media = codecs::media_engine(&config)?;
        Self::build(config, media, true).await
    }

    async fn build(
        config: PeerConfig,
        media: webrtc::peer_connection::MediaEngine,
        receiving_video: bool,
    ) -> Result<Self> {
        Self::build_with_udp_addrs(config, media, receiving_video, vec!["0.0.0.0:0", "[::]:0"])
            .await
    }

    #[cfg(test)]
    async fn new_loopback_for_test(config: PeerConfig, receiving_video: bool) -> Result<Self> {
        let media = codecs::media_engine(&config)?;
        Self::build_with_udp_addrs(config, media, receiving_video, vec!["127.0.0.1:0"]).await
    }

    async fn build_with_udp_addrs(
        config: PeerConfig,
        mut media: webrtc::peer_connection::MediaEngine,
        receiving_video: bool,
        udp_addrs: Vec<&'static str>,
    ) -> Result<Self> {
        let sending_video = config.video.is_some() && !receiving_video;
        // Send-side GCC + TWCC + pacer only when this peer emits video. The
        // estimator is boxed into the interceptor chain; ReportingEstimator
        // publishes targets for the capture worker. Defaults still supply NACK,
        // RTCP reports, and a TWCC receiver (replacing the one congestion
        // control installed at the same slot).
        let (registry, target_bitrate, pacing) = if sending_video {
            let (estimator, target_rx) = congestion::reporting_gcc_for(config.video);
            let initial_bps = if config.video == Some(VideoCodec::PyroWave) {
                f64::from(PYROWAVE_INITIAL_BITRATE_BPS)
            } else {
                f64::from(INITIAL_BITRATE_BPS)
            };
            let (pacer, handle) = pacing::DesktopPacer::new(initial_bps);
            let registry = configure_congestion_control(
                Registry::new(),
                estimator.with_pacing(handle.clone()),
                CongestionFeedback::Twcc,
                &mut media,
            )?;
            (
                registry.with(Slot::Pacer, pacer),
                Some(target_rx),
                Some(handle),
            )
        } else {
            (Registry::new(), None, None)
        };
        let interceptors = register_default_interceptors(registry, &mut media)?
            .with(Slot::from(14_000), feedback::KeyframeFeedback::default());
        let interceptors = if receiving_video && config.video != Some(VideoCodec::PyroWave) {
            interceptors.with(
                Slot::NackGenerator,
                rtc::interceptor::NackGeneratorBuilder::new()
                    .with_interval(Duration::from_millis(15))
                    .with_max_nacks_per_packet(1)
                    .build(),
            )
        } else {
            interceptors
        };
        let rtc_config = RTCConfigurationBuilder::default()
            .with_ice_servers(
                config
                    .ice_servers
                    .into_iter()
                    .map(|server| RTCIceServer {
                        urls: server.urls,
                        username: server.username,
                        credential: server.credential,
                    })
                    .collect(),
            )
            .with_ice_transport_policy(if config.relay_only {
                RTCIceTransportPolicy::Relay
            } else {
                RTCIceTransportPolicy::All
            })
            .build();
        let (events, receiver) = broadcast::channel(EVENT_CAPACITY);
        let data_permits = Arc::new(Semaphore::new(channels::DATA_EVENT_CAPACITY));
        let (closed, _) = watch::channel(false);
        let (incoming_video, video_receiver) = match (receiving_video, config.video) {
            (true, Some(codec)) => {
                let (incoming, receiver) = receive::channel(codec, closed.subscribe());
                (Some(incoming), Some(receiver))
            }
            _ => (None, None),
        };
        let (incoming_audio, audio_receiver) = (receiving_video && config.audio)
            .then(|| receive::audio_channel(closed.subscribe()))
            .unzip();
        let keyframe_requested = Arc::new(AtomicBool::new(sending_video));
        let channels = Arc::new(Mutex::new(HashMap::new()));
        let ports = ports::Forwarding::default();
        let pc_slot = lan::PeerConnectionSlot::default();
        let probe_channel = lan::ProbeChannelSlot::default();
        let pc: Arc<dyn PeerConnection> = Arc::new(
            PeerConnectionBuilder::new()
                .with_runtime(Arc::new(runtime::BufferedRuntime::default()))
                .with_setting_engine(
                    SettingEngineBuilder::new()
                        .with_sctp_max_receive_buffer_size(SCTP_MAX_RECEIVE_BUFFER_BYTES)
                        .with_ice_connection_attempts(None, Some(ICE_MAX_BINDING_REQUESTS))
                        .with_prflx_acceptance_min_wait(Some(ICE_PRFLX_ACCEPTANCE_MIN_WAIT))
                        .build(),
                )
                .with_configuration(rtc_config)
                .with_media_engine(media)
                .with_interceptor_registry(interceptors)
                .with_handler(Arc::new(events::Handler {
                    channels: Arc::clone(&channels),
                    events: events.clone(),
                    data_permits: Arc::clone(&data_permits),
                    keyframe: Arc::clone(&keyframe_requested),
                    has_video: sending_video,
                    incoming_video,
                    incoming_audio,
                    ports: ports.clone(),
                    pc_slot: pc_slot.clone(),
                    closed: closed.subscribe(),
                }))
                .with_data_channel_send_buffer_limit(channels::MAX_BUFFERED_AMOUNT)
                .with_udp_addrs(udp_addrs)
                .build()
                .await?,
        );
        pc_slot.set(&pc);
        let mut peer = Self {
            pc,
            video: None,
            audio: None,
            audio_enabled: AtomicBool::new(true),
            video_codec: config.video,
            receiving_video,
            video_receiver: StdMutex::new(video_receiver),
            audio_receiver: StdMutex::new(audio_receiver),
            channels,
            ports,
            probe_channel,
            events,
            receiver: Mutex::new(receiver),
            data_permits,
            keyframe_requested,
            target_bitrate,
            pacing,
            #[cfg(feature = "host")]
            media_failure: StdMutex::new(None),
            #[cfg(feature = "host")]
            split_input_channels: std::sync::OnceLock::new(),
            closing: AtomicBool::new(false),
            closed,
            close_lock: Mutex::new(()),
            readers: Mutex::new(Vec::new()),
            runtime: tokio::runtime::Handle::current(),
        };
        if receiving_video {
            use rtc::rtp_transceiver::{RTCRtpTransceiverDirection, RTCRtpTransceiverInit};
            for kind in std::iter::once(RtpCodecKind::Video)
                .chain(config.audio.then_some(RtpCodecKind::Audio))
            {
                peer.pc
                    .add_transceiver_from_kind(
                        kind,
                        Some(RTCRtpTransceiverInit {
                            direction: RTCRtpTransceiverDirection::Recvonly,
                            ..Default::default()
                        }),
                    )
                    .await?;
            }
        } else if let Some(codec) = config.video {
            let track = Arc::new(
                SampleTrack::new(
                    peer.pc.as_ref(),
                    codecs::video_capability(codec),
                    "video",
                    RtpCodecKind::Video,
                    peer.pacing.clone(),
                )
                .await?,
            );
            peer.readers.lock().await.push(rtcp_reader(
                track.track.clone(),
                peer.events.clone(),
                Arc::clone(&peer.keyframe_requested),
            ));
            peer.video = Some(track);
        }
        if config.audio && !receiving_video {
            peer.audio = Some(Arc::new(
                SampleTrack::new(
                    peer.pc.as_ref(),
                    codecs::audio_capability(),
                    "audio",
                    RtpCodecKind::Audio,
                    // Audio RTP bypasses the video pacer queue; never block on video receipts.
                    None,
                )
                .await?,
            ));
        }
        Ok(peer)
    }

    fn ensure_open(&self) -> Result<()> {
        if self.closing.load(Ordering::Acquire) {
            Err(PeerError::Closed)
        } else {
            Ok(())
        }
    }

    pub fn video_codec(&self) -> Option<VideoCodec> {
        self.video_codec
    }

    /// Transfer ownership of the receive-only video consumer. This succeeds
    /// once per receiver peer; it does not consume signaling or input events.
    pub fn take_video_receiver(&self) -> Result<VideoReceiver> {
        self.ensure_open()?;
        self.video_receiver
            .lock()
            .take()
            .ok_or(PeerError::VideoReceive(
                "video receiver is unavailable or already taken",
            ))
    }

    /// Take the single Opus consumer for a receiver configured with audio.
    pub fn take_audio_receiver(&self) -> Result<AudioReceiver> {
        self.ensure_open()?;
        self.audio_receiver
            .lock()
            .take()
            .ok_or(PeerError::MissingTrack("received audio"))
    }

    pub fn has_audio(&self) -> bool {
        self.audio.is_some()
    }

    /// Whether this peer currently sends audio on its negotiated track.
    pub fn audio_enabled(&self) -> bool {
        self.has_audio() && self.audio_enabled.load(Ordering::Relaxed)
    }

    /// The selected ICE pair's measured RTT, without LAN classification or probing.
    pub async fn round_trip_time(&self) -> Option<Duration> {
        lan::round_trip_time(self.pc.as_ref()).await
    }

    /// Keep the negotiated track while switching this viewer's audio delivery.
    /// Shared capture and the other viewers' audio are unaffected.
    pub fn set_audio_enabled(&self, enabled: bool) -> Result<()> {
        self.ensure_open()?;
        if enabled && self.audio.is_none() {
            return Err(PeerError::MissingTrack("audio"));
        }
        self.audio_enabled.store(enabled, Ordering::Relaxed);
        Ok(())
    }

    /// True as soon as explicit shutdown begins.
    pub fn is_closed(&self) -> bool {
        self.closing.load(Ordering::Acquire)
    }

    /// Consume a coalesced encoder keyframe request without taking signaling or
    /// DataChannel events away from the daemon's event consumer.
    pub fn take_keyframe_request(&self) -> bool {
        self.keyframe_requested.swap(false, Ordering::Relaxed)
    }

    #[cfg(any(feature = "host", test))]
    pub(crate) fn begin_video_keyframe(&self) {
        if let Some(handle) = &self.pacing {
            handle.begin_keyframe();
        }
    }

    #[cfg(any(feature = "host", test))]
    pub(crate) fn video_send_congested(&self) -> bool {
        self.pacing
            .as_ref()
            .is_some_and(pacing::PacingHandle::is_congested)
    }

    /// Subscribe to the send-side GCC target bitrate (bits/sec).
    ///
    /// Only sending video peers install congestion control. Receivers and
    /// DataChannel-only peers return `None`.
    pub fn subscribe_target_bitrate(&self) -> Option<watch::Receiver<f64>> {
        self.target_bitrate.clone()
    }

    /// Record a media failure and wake the daemon event loop.
    ///
    /// The latest failure stays available to the `startDesktop` caller because
    /// that RPC can return before the event loop forwards the same failure.
    #[cfg(feature = "host")]
    pub(crate) fn report_media_error(&self, message: String, reason: Option<&str>) {
        let reason = reason.map(str::to_owned);
        *self.media_failure.lock() = Some((message.clone(), reason.clone()));
        let _ = self.events.send(PeerEvent::Error { message, reason });
    }

    /// Take the media failure reported by the capture worker, if any.
    #[cfg(feature = "host")]
    pub fn take_media_failure(&self) -> Option<(String, Option<String>)> {
        self.media_failure.lock().take()
    }

    /// Create an SDP offer and begin trickling ICE candidates through events.
    pub async fn create_offer(&self) -> Result<String> {
        self.ensure_open()?;
        let offer = self.pc.create_offer(None).await?;
        let sdp = offer.sdp.clone();
        self.pc.set_local_description(offer).await?;
        Ok(sdp)
    }

    /// Pin reply routing for the lifetime of this peer, including control toggles.
    #[cfg(feature = "host")]
    pub fn select_desktop_input_channels(&self, split: bool) {
        let _ = self.split_input_channels.set(split);
    }

    #[cfg(feature = "host")]
    pub(crate) fn split_input_channels(&self) -> Option<bool> {
        self.split_input_channels.get().copied()
    }

    /// Accept a remote offer and produce an answer. Add remote ICE candidates
    /// after this method resolves, then continue consuming local ICE events.
    pub async fn answer_offer(&self, sdp: String) -> Result<String> {
        self.ensure_open()?;
        let offer = RTCSessionDescription::offer(sdp)?;
        codecs::validate_remote_video(&offer, self.video_codec, self.receiving_video)?;
        self.pc.set_remote_description(offer).await?;
        let answer = self.pc.create_answer(None).await?;
        let sdp = answer.sdp.clone();
        self.pc.set_local_description(answer).await?;
        Ok(sdp)
    }

    pub async fn accept_answer(&self, sdp: String) -> Result<()> {
        self.ensure_open()?;
        let answer = RTCSessionDescription::answer(sdp)?;
        codecs::validate_remote_video(&answer, self.video_codec, self.receiving_video)?;
        self.pc.set_remote_description(answer).await?;
        Ok(())
    }

    pub async fn add_ice_candidate(&self, candidate: IceCandidate) -> Result<()> {
        self.ensure_open()?;
        self.pc
            .add_ice_candidate(RTCIceCandidateInit {
                candidate: candidate.candidate,
                sdp_mid: candidate.sdp_mid,
                sdp_mline_index: candidate.sdp_mline_index,
                username_fragment: candidate.username_fragment,
                ..Default::default()
            })
            .await?;
        Ok(())
    }

    /// Create an ordered, reliable DataChannel before making the initial offer.
    pub async fn create_data_channel(&self, label: String) -> Result<()> {
        self.ensure_open()?;
        if label == ports::CHANNEL || label == lan::BW_PROBE_CHANNEL {
            return Err(PeerError::PortForwarding(
                "use the dedicated reserved channel API",
            ));
        }
        if label.is_empty() || label.len() > 65_535 {
            return Err(PeerError::InvalidDataChannelLabel);
        }
        let channel = self.pc.create_data_channel(&label, None).await?;
        if let Err(error) = channels::register(
            Arc::clone(&channel),
            &self.channels,
            &self.events,
            Arc::clone(&self.data_permits),
        )
        .await
        {
            channel.close().await?;
            return Err(error);
        }
        Ok(())
    }

    /// Pre-create the reserved LAN bandwidth probe DataChannel before making
    /// an SDP offer. Probe traffic is only ever sent if both endpoints confirm
    /// a direct unmetered intranet path after ICE connects.
    pub async fn create_lan_probe_channel(&self) -> Result<()> {
        self.ensure_open()?;
        let channel = self
            .pc
            .create_data_channel(lan::BW_PROBE_CHANNEL, None)
            .await?;
        self.probe_channel.set(channel).await;
        Ok(())
    }

    /// Inspect live ICE stats to check whether the active candidate pair is a
    /// direct `host` ↔ `host` intranet path with LAN-grade RTT.
    pub async fn lan_path_status(&self) -> LanPathStatus {
        lan::path_status(self.pc.as_ref()).await
    }

    /// Measure available throughput over the reserved LAN probe channel if and
    /// only if this peer is connected over a direct, unmetered intranet link.
    ///
    /// Both endpoints report whether their LAN check or metered connection
    /// prevented sending probe traffic.
    pub async fn probe_lan_bandwidth(&self) -> Result<LanProbeOutcome> {
        self.ensure_open()?;
        let Some(channel) = self.probe_channel.get().await else {
            return Ok(LanProbeOutcome::Unavailable);
        };
        lan::run_probe_client(channel, self.closed.subscribe(), self.pc.as_ref()).await
    }

    /// Authorize the responder before applying its offer. The daemon supplies
    /// the immutable grant's absolute expiry, in Unix milliseconds.
    pub async fn enable_port_forwarding(&self, expires_at_ms: u64) -> Result<()> {
        let _close = self.close_lock.lock().await;
        self.ensure_open()?;
        self.ports.enable(expires_at_ms).await
    }

    /// Listen on loopback (127.0.0.1 and ::1 when IPv6 is available) and create
    /// the forwarding channel before making an offer. Zero selects an available
    /// local port. Targets are loopback only.
    pub async fn listen_port_forward(
        &self,
        local_port: u16,
        target_host: &str,
        target_port: u16,
    ) -> Result<u16> {
        let _close = self.close_lock.lock().await;
        self.ensure_open()?;
        let port = self
            .ports
            .listen(local_port, target_host, target_port)
            .await?;
        let result = async {
            let channel = self.pc.create_data_channel(ports::CHANNEL, None).await?;
            self.ports.attach(channel, self.events.clone()).await
        }
        .await;
        if let Err(error) = result {
            self.ports.close().await;
            return Err(error);
        }
        Ok(port)
    }

    /// Reject messages above 64 KiB or writes that exceed the 8 MiB send budget.
    /// A full send buffer is reported as [`PeerError::Backpressure`].
    pub async fn send_data(&self, label: &str, data: Bytes) -> Result<()> {
        self.ensure_open()?;
        channels::send_data(&self.channels, label, data).await
    }

    /// Wait for SCTP capacity on an ordered writer. Closing the peer wakes pending sends.
    pub async fn send_data_when_writable(&self, label: &str, data: Bytes) -> Result<()> {
        self.ensure_open()?;
        channels::send_data_when_writable(&self.channels, label, data).await
    }

    pub async fn send_text(&self, label: &str, text: &str) -> Result<()> {
        self.ensure_open()?;
        channels::send_text(&self.channels, label, text).await
    }

    /// Send one complete encoded access unit using the configured video codec.
    /// H.264/H.265 input is Annex B; AV1 input is an encoded OBU stream.
    pub async fn write_video(&self, data: Bytes, duration: Duration) -> Result<()> {
        self.write_sample(self.video.as_deref(), "video", data, duration, None)
            .await
    }

    /// Preserve capture-time gaps when raw frames are skipped under send pressure.
    #[cfg(feature = "host")]
    pub(crate) async fn write_video_at(
        &self,
        data: Bytes,
        duration: Duration,
        timestamp_ns: u64,
    ) -> Result<()> {
        self.write_sample(
            self.video.as_deref(),
            "video",
            data,
            duration,
            Some(timestamp_ns),
        )
        .await
    }

    /// Send one Opus packet, with the duration of the encoded PCM frames.
    pub async fn write_audio(&self, data: Bytes, duration: Duration) -> Result<()> {
        self.write_audio_at(data, duration, None).await
    }

    pub(crate) async fn write_audio_at(
        &self,
        data: Bytes,
        duration: Duration,
        timestamp_ns: Option<u64>,
    ) -> Result<()> {
        if !self.audio_enabled.load(Ordering::Relaxed) {
            self.ensure_open()?;
            let track = self
                .audio
                .as_ref()
                .ok_or(PeerError::MissingTrack("audio"))?;
            if data.is_empty() || duration.is_zero() {
                return Err(PeerError::InvalidSample);
            }
            track.skip_sample(duration, timestamp_ns).await;
            return Ok(());
        }
        self.write_sample(self.audio.as_deref(), "audio", data, duration, timestamp_ns)
            .await
    }

    async fn write_sample(
        &self,
        track: Option<&SampleTrack>,
        kind: &'static str,
        data: Bytes,
        duration: Duration,
        timestamp_ns: Option<u64>,
    ) -> Result<()> {
        self.ensure_open()?;
        let track = track.ok_or(PeerError::MissingTrack(kind))?;
        if data.is_empty() || duration.is_zero() {
            return Err(PeerError::InvalidSample);
        }
        let sample = Sample {
            data,
            duration,
            ..Sample::new(std::time::Instant::now())
        };
        let mut closed = self.closed.subscribe();
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => return Err(PeerError::Closed),
            result = track.write_sample(&sample, timestamp_ns) => result?,
        }
        let elapsed = sample.timestamp.elapsed();
        if elapsed >= Duration::from_millis(150) {
            tracing::debug!(
                kind,
                encoded_bytes = sample.data.len(),
                elapsed_ms = elapsed.as_millis(),
                "desktop sample waited for paced send"
            );
        }

        Ok(())
    }

    /// Receive one event. The queue holds 4,096 events (with DataChannel reads
    /// gated to 2,048 queued frames); an overrun is reported as
    /// [`PeerError::EventsLagged`] so signaling cannot silently lose candidates.
    /// Returns `None` once close completes and queued events have been drained.
    pub async fn next_event(&self) -> Result<Option<PeerEvent>> {
        let mut receiver = self.receiver.lock().await;
        let mut closed = self.closed.subscribe();
        if *closed.borrow() {
            return match receiver.try_recv() {
                Ok(event) => {
                    if matches!(event, PeerEvent::Data { .. }) {
                        self.data_permits.add_permits(1);
                    }
                    Ok(Some(event))
                }
                Err(broadcast::error::TryRecvError::Lagged(count)) => {
                    Err(PeerError::EventsLagged(count))
                }
                Err(_) => Ok(None),
            };
        }
        tokio::select! {
            biased;
            event = receiver.recv() => match event {
                Ok(event) => {
                    if matches!(event, PeerEvent::Data { .. }) {
                        self.data_permits.add_permits(1);
                    }
                    Ok(Some(event))
                }
                Err(broadcast::error::RecvError::Lagged(count)) => Err(PeerError::EventsLagged(count)),
                Err(broadcast::error::RecvError::Closed) => Ok(None),
            },
            _ = closed.changed() => Ok(None),
        }
    }

    /// Close transports and wait for media feedback readers. Concurrent and
    /// repeated closes are safe; no event consumer is needed for shutdown.
    pub async fn close(&self) -> Result<()> {
        let _close = self.close_lock.lock().await;
        if *self.closed.borrow() {
            return Ok(());
        }
        self.closing.store(true, Ordering::Release);
        self.data_permits.close();
        self.ports.close().await;
        self.probe_channel.clear().await;
        let result = self.pc.close().await;
        let readers = std::mem::take(&mut *self.readers.lock().await);
        for task in readers {
            task.abort();
            let _ = task.await;
        }
        self.channels.lock().await.clear();
        self.closed.send_replace(true);
        result.map_err(PeerError::from)
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.data_permits.close();
        for task in self.readers.get_mut().drain(..) {
            task.abort();
        }
        if !*self.closed.borrow() {
            self.closed.send_replace(true);
            let pc = Arc::clone(&self.pc);
            let ports = self.ports.clone();
            self.runtime.spawn(async move {
                ports.close().await;
                if let Err(error) = pc.close().await {
                    tracing::warn!(%error, "closing dropped WebRTC peer failed");
                }
            });
        }
    }
}

fn rtcp_reader(
    track: Arc<dyn TrackLocal>,
    events: broadcast::Sender<PeerEvent>,
    keyframe: Arc<AtomicBool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(event) = track.poll().await {
            if let TrackLocalEvent::OnRtcpPacket(packets) = event
                && packets
                    .iter()
                    .any(|packet| feedback::is_keyframe_request(packet.as_ref()))
            {
                keyframe.store(true, Ordering::Relaxed);
                let _ = events.send(PeerEvent::KeyframeRequested);
            }
        }
    })
}
