//! Control/signaling and transport never wait for the window's presentation queue.

use std::sync::Arc;
#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
use std::time::{Duration, Instant};

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::{Peer, PeerConfig, PeerEvent, PeerState, VideoCodec, VideoReceiver};
use serde_json::json;
use tokio::sync::{mpsc, watch};

use crate::frame::FrameStore;
use crate::input_queue;
use crate::protocol::{self, Candidate, Command};
#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
use crate::stream_stats::{self, DecodeTotals, Meter};
use crate::{Error, Frame, WindowEvent, WindowNotifier};

#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
#[path = "decode_input.rs"]
mod decode_input;

pub(crate) type Frames = Arc<FrameStore>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PeerExit {
    Stop,
    Close,
}

/// A terminal peer failure preserving any structured host error classification.
pub(crate) struct PeerFailure {
    pub(crate) message: String,
    pub(crate) reason: Option<String>,
}

impl PeerFailure {
    #[cfg(test)]
    pub(crate) fn new(message: impl Into<String>, reason: Option<String>) -> Self {
        Self {
            message: message.into(),
            reason,
        }
    }
}

/// A consumed lifecycle command must survive an error reported during teardown.
pub(crate) struct PeerOutcome {
    pub(crate) exit: Option<PeerExit>,
    pub(crate) result: Result<(), PeerFailure>,
}

pub(crate) async fn run(
    commands: mpsc::Receiver<Command>,
    input: input_queue::Receiver,
    frames: Frames,
    proxy: WindowNotifier,
    shutdown: watch::Receiver<bool>,
) -> Result<(), Error> {
    crate::session_manager::run(commands, input, frames, proxy, shutdown).await
}

pub(crate) async fn run_peer(
    start: Command,
    codecs: &[VideoCodec],
    commands: &mut mpsc::Receiver<Command>,
    input: &mut input_queue::Receiver,
    frames: Frames,
    proxy: WindowNotifier,
    mut shutdown: watch::Receiver<bool>,
) -> PeerOutcome {
    let mut exit = None;
    let mut failure_reason = None;
    let result: Result<(), Error> = async {
        let Command::Start {
            title,
            ice_servers,
            relay_only,
            mut control,
            audio,
            audio_muted,
            codec,
            width,
            height,
            #[cfg(target_os = "ios")]
            clipboard,
            force_codec,
            pyrowave_probe_delay_ms,
        } = start
        else {
            return Err("expected viewer start command".into());
        };
        let codec = VideoCodec::from(codec);
        if !codecs.contains(&codec) || width == 0 || height == 0 {
            return Err("unsupported viewer codec or invalid display dimensions".into());
        }
        let peer = Arc::new(
            Peer::new_video_receiver(PeerConfig {
                video: Some(codec),
                audio,
                relay_only,
                ice_servers: ice_servers.into_iter().map(Into::into).collect(),
            })
            .await?,
        );
        let result: Result<(), Error> = async {
            // Negotiate input once so the settings checkbox can enable it without
            // interrupting the video. Authorization still gates every input event.
            peer.create_data_channel("deskfleet-input".into()).await?;
            // Pre-negotiate the reserved LAN bandwidth probe channel only when
            // PyroWave auto-upgrade or active PyroWave health checks apply.
            let monitor_lan = !force_codec
                && (pyrowave_probe_delay_ms.is_some() || codec == VideoCodec::PyroWave);
            if monitor_lan {
                peer.create_lan_probe_channel().await?;
            }
            let offer = peer.create_offer().await?;
            protocol::emit(json!({"type":"offer", "sdp":offer}))?;
            let receiver = peer.take_video_receiver()?;
            let decode_proxy = proxy.clone();
            let (decode_stop, mut decode_shutdown) = watch::channel(false);
            let mute = Arc::new(std::sync::atomic::AtomicBool::new(audio_muted));
            let playback = if audio {
                let receiver = peer.take_audio_receiver()?;
                let mute = Arc::clone(&mute);
                let shutdown = decode_stop.subscribe();
                Some(tokio::spawn(async move {
                    if let Err(error) = crate::audio::receive(receiver, mute, shutdown).await {
                        tracing::warn!(%error, "native viewer audio stopped");
                    }
                }))
            } else { None };
            let (video_ready_tx, video_ready_rx) = watch::channel(false);
            let (connected_tx, connected_rx) = watch::channel(false);
            let decode = tokio::spawn(async move {
                let result = receive(
                    receiver,
                    frames,
                    decode_proxy.clone(),
                    &mut decode_shutdown,
                    video_ready_tx,
                    width,
                    height,
                )
                .await;
                if let Err(error) = &result {
                    let _ = protocol::emit(json!({"type":"error", "reason":"decoder", "error":error.to_string()}));
                }
                result
            });
            let lan_monitor = if monitor_lan {
                Some(tokio::spawn(crate::pyrowave_lan::monitor(
                    Arc::clone(&peer),
                    codec,
                    pyrowave_probe_delay_ms.unwrap_or_default(),
                    connected_rx,
                    video_ready_rx,
                    decode_stop.subscribe(),
                )))
            } else {
                None
            };
            let _ = proxy.send_event(WindowEvent::Start {
                title,
                control,
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                codec: codec.into(),
            });
            let mut input_open = false;
            let mut input_ready = false;
            let mut input_paused = false;
            let mut audio_enabled = audio && !audio_muted;
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let mut rendered_input_enabled = false;
            input.clear()?;
            let mut configuration = crate::input_configuration::Configuration::default();
            let mut deferred_configuration = None;
            let mut answered = false;
            let mut connected = false;
            let loop_result: Result<(), Error> = async {
                loop {
                    tokio::select! {
                        _ = shutdown.changed() => { exit = Some(PeerExit::Close); break; },
                        command = commands.recv() => match command {
                            Some(Command::Answer { sdp }) => {
                                if answered { return Err("viewer already applied an answer".into()); }
                                peer.accept_answer(sdp).await?;
                                answered = true;
                                protocol::emit(json!({"type":"answerApplied"}))?;
                            },
                            Some(Command::Candidate { candidate }) => peer.add_ice_candidate(candidate.into()).await?,
                            Some(Command::Close) | None => { exit = Some(PeerExit::Close); break; },
                            Some(Command::Stop) => { exit = Some(PeerExit::Stop); break; },
                            Some(Command::Configure { control: enabled, audio: next_audio }) => {
                                if enabled != control {
                                    input.clear()?;
                                    // Always release before changing authorization on the ordered channel.
                                    if input_open {
                                        crate::input_wire::send(&peer, &InputEvent::ReleaseAll).await?;
                                    }
                                    control = false;
                                }
                                let message = configuration.request(enabled, audio && next_audio)?;
                                if input_open {
                                    peer.send_text("deskfleet-input", &message).await?;
                                } else {
                                    deferred_configuration = Some(message);
                                }
                            },
                            Some(Command::Ui { state }) => {
                                mute.store(state.audio_muted, std::sync::atomic::Ordering::Relaxed);
                                crate::session_manager::ui(&proxy, state);
                            },
                            Some(Command::Clipboard { text }) => {
                                if control && input_open && input_ready && !input_paused && !text.is_empty() && text.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES {
                                    crate::input_wire::send(&peer, &InputEvent::Clipboard { text }).await?;
                                }
                            },
                            Some(Command::Input { event }) => {
                                if control && input_open && input_ready && (!input_paused || matches!(event, InputEvent::ReleaseAll)) {
                                    crate::input_wire::send(&peer, &event).await?;
                                }
                            },
                            Some(Command::Text { text, paste_code, paste_shift }) => {
                                if control && input_open && input_ready && !input_paused
                                    && let Some(events) = crate::input_text::paste_events(text, paste_code, paste_shift)
                                {
                                    input.clear()?;
                                    for event in events {
                                        if !crate::input_wire::send(&peer, &event).await? {
                                            // Never paste stale remote clipboard contents after rejection.
                                            break;
                                        }
                                    }
                                }
                            },
                            Some(Command::PauseInput { paused }) => {
                                input.clear()?;
                                if control && input_open && input_ready {
                                    crate::input_wire::send(&peer, &InputEvent::ReleaseAll).await?;
                                }
                                input_paused = paused;
                            },
                            Some(Command::Start { .. }) => return Err("viewer already started".into()),
                        },
                        event = input.recv() => {
                            if let Some(event) = event? {
                                if control && input_open && input_ready && (!input_paused || matches!(event, InputEvent::ReleaseAll)) {
                                    crate::input_wire::send(&peer, &event).await?;
                                }
                            } else { break; }
                        },
                        _ = tokio::time::sleep_until(configuration.deadline()), if configuration.pending() => {
                            configuration.fail(control, audio_enabled, "Desktop settings update timed out")?;
                            deferred_configuration = None;
                        },
                        event = peer.next_event() => match event? {
                            Some(PeerEvent::IceCandidate(Some(candidate))) => {
                                protocol::emit(json!({"type":"candidate", "candidate":Candidate::from(candidate)}))?;
                            }
                            Some(PeerEvent::StateChanged(PeerState::Connected)) if !connected => {
                                connected = true;
                                connected_tx.send_replace(true);
                                protocol::emit(json!({"type":"connected"}))?;
                                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                                let _ = proxy.send_event(WindowEvent::Connected(true));
                            }
                            Some(PeerEvent::StateChanged(PeerState::Disconnected)) => {
                                connected = false;
                                connected_tx.send_replace(false);
                                protocol::emit(json!({"type":"disconnected"}))?;
                                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                                let _ = proxy.send_event(WindowEvent::Connected(false));
                            }
                            Some(PeerEvent::StateChanged(PeerState::Failed | PeerState::Closed)) => {
                                return Err("native WebRTC connection ended".into());
                            }
                            Some(PeerEvent::DataChannelOpen { label }) if label == "deskfleet-input" => {
                                input_open = true;
                                if let Some(message) = deferred_configuration.take() {
                                    peer.send_text("deskfleet-input", &message).await?;
                                }
                            },
                            Some(PeerEvent::DataChannelClosed { label }) if label == "deskfleet-input" => {
                                input_open = false;
                                input_ready = false;
                                if control {
                                    return Err("desktop input channel closed".into());
                                }
                                deferred_configuration = None;
                                configuration.fail(false, audio_enabled, "Desktop input channel closed")?;
                            },
                            Some(PeerEvent::Data { label, data, is_string }) if input_open && label == "deskfleet-input" => {
                                use crate::input_reply::Reply;
                                match crate::input_reply::parse(&data, is_string)? {
                                    Reply::Ready => {
                                        input_ready = true;
                                        protocol::emit(json!({"type":"inputReady"}))?;
                                        #[cfg(not(any(target_os = "android", target_os = "ios")))]
                                        let _ = proxy.send_event(WindowEvent::InputReady);
                                    }
                                    Reply::Error { error, reason } => {
                                        failure_reason = reason;
                                        return Err(error.into());
                                    }
                                    Reply::InputError { error } => {
                                        protocol::emit(json!({"type":"inputError", "error":error}))?;
                                    }
                                    Reply::Configured { request_id, control: enabled, audio: next_audio } => {
                                        if configuration.reply(request_id, enabled, next_audio, None)? {
                                            if enabled != control {
                                                input.clear()?;
                                            }
                                            control = enabled;
                                            audio_enabled = next_audio;
                                            input_ready = true;
                                        }
                                    }
                                    Reply::ConfigurationError { request_id, control: enabled, audio: next_audio, error } => {
                                        if configuration.reply(request_id, enabled, next_audio, Some(error))? {
                                            if enabled != control {
                                                input.clear()?;
                                            }
                                            control = enabled;
                                            audio_enabled = next_audio;
                                            input_ready = true;
                                        }
                                    }
                                    Reply::Clipboard { text } => {
                                        if control && !text.is_empty() && text.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES {
                                            #[cfg(target_os = "ios")]
                                            if let Some(clipboard) = &clipboard {
                                                clipboard.receive(&text);
                                            }
                                            #[cfg(any(target_os = "android", target_os = "ios"))]
                                            protocol::emit(json!({"type":"clipboard", "text":text}))?;
                                            #[cfg(not(any(target_os = "android", target_os = "ios")))]
                                            let _ = proxy.send_event(WindowEvent::RemoteClipboard(text));
                                        }
                                    }
                                    Reply::TextInputFocus {
                                        focused,
                                        secure,
                                        activated,
                                    } => {
                                        #[cfg(any(target_os = "android", target_os = "ios"))]
                                        if control {
                                            protocol::emit(json!({"type":"textInputFocus", "focused":focused, "secure":secure, "activated":activated}))?;
                                        }
                                        #[cfg(not(any(target_os = "android", target_os = "ios")))]
                                        let _ = (focused, secure, activated);
                                    }
                                }
                            },
                            Some(PeerEvent::Error { message, .. }) => return Err(message.into()),
                            None => return Err("native WebRTC connection ended".into()),
                            _ => {},
                        },
                    }
                    #[cfg(any(target_os = "android", target_os = "ios"))]
                    {
                        let enabled = control && input_open && input_ready && !input_paused;
                        if enabled != rendered_input_enabled {
                            let _ = proxy.send_event(WindowEvent::InputEnabled(enabled));
                            rendered_input_enabled = enabled;
                        }
                    }
                }
                Ok(())
            }.await;
            #[cfg(target_os = "ios")]
            if let Some(clipboard) = &clipboard {
                clipboard.stop();
            }
            #[cfg(any(target_os = "android", target_os = "ios"))]
            let _ = proxy.send_event(WindowEvent::InputEnabled(false));
            if input_open {
                let _ = crate::input_wire::send(&peer, &InputEvent::ReleaseAll).await;
            }
            decode_stop.send_replace(true);
            if let Some(monitor) = lan_monitor {
                monitor.abort();
                let _ = monitor.await;
            }
            let closed = peer.close().await;
            let decoded = decode.await;
            if let Some(playback) = playback { playback.await?; }
            loop_result?;
            closed?;
            decoded??;
            Ok(())
        }.await;
        // Also close if negotiation failed before entering the command loop.
        #[cfg(target_os = "ios")]
        if let Some(clipboard) = &clipboard {
            clipboard.stop();
        }
        let closed = peer.close().await;
        result?;
        closed?;
        Ok(())
    }.await;
    PeerOutcome {
        exit,
        result: result.map_err(|error| PeerFailure {
            message: error.to_string(),
            reason: failure_reason,
        }),
    }
}

#[cfg(any(
    target_os = "linux",
    target_os = "windows",
    target_os = "macos",
    target_os = "android",
    target_os = "ios"
))]
enum ActiveDecoder {
    PyroWave(crate::pyrowave_decoder::PyroWaveRtpDecoder),
    #[cfg(target_os = "linux")]
    Platform(deskfleet_gstreamer_media::RtpVideoDecoder),
    #[cfg(target_os = "windows")]
    Platform(crate::windows_decoder::RtpVideoDecoder),
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    Platform(crate::macos_decoder::RtpVideoDecoder),
    #[cfg(target_os = "android")]
    Platform(crate::android_decoder::RtpVideoDecoder),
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
            return Ok(Self::PyroWave(
                crate::pyrowave_decoder::PyroWaveRtpDecoder::new(payload_type, Arc::clone(frames))?,
            ));
        }
        #[cfg(not(any(target_os = "windows", target_os = "android")))]
        let _ = (width, height);
        #[cfg(target_os = "linux")]
        return Ok(Self::Platform(
            deskfleet_gstreamer_media::RtpVideoDecoder::with_codec(
                payload_type,
                linux_codec(codec),
            )?,
        ));
        #[cfg(target_os = "windows")]
        return Ok(Self::Platform(
            crate::windows_decoder::RtpVideoDecoder::with_codec(
                payload_type,
                codec,
                width,
                height,
            )?,
        ));
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        return Ok(Self::Platform(
            crate::macos_decoder::RtpVideoDecoder::with_codec(payload_type, codec)?,
        ));
        #[cfg(target_os = "android")]
        return Ok(Self::Platform(
            crate::android_decoder::RtpVideoDecoder::with_codec(
                payload_type,
                codec,
                width,
                height,
            )?,
        ));
    }

    fn try_push(&mut self, packet: &[u8]) -> Result<bool, Error> {
        match self {
            Self::PyroWave(decoder) => decoder.try_push(packet),
            Self::Platform(decoder) => Ok(decoder.try_push(packet)?),
        }
    }

    fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, Error> {
        match self {
            Self::PyroWave(decoder) => decoder.next_frame(timeout),
            Self::Platform(decoder) => {
                #[cfg(target_os = "linux")]
                {
                    Ok(decoder.next_frame(timeout)?.map(|frame| Frame {
                        width: frame.width,
                        height: frame.height,
                        pixels: crate::FramePixels::Rgba(frame.pixels),
                        ready_at: Instant::now(),
                    }))
                }
                #[cfg(not(target_os = "linux"))]
                {
                    decoder.next_frame(timeout)
                }
            }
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
async fn receive(
    mut receiver: VideoReceiver,
    frames: Frames,
    proxy: WindowNotifier,
    shutdown: &mut watch::Receiver<bool>,
    video_ready: watch::Sender<bool>,
    width: u32,
    height: u32,
) -> Result<(), Error> {
    let codec = receiver.codec();
    let (mut packets, incoming) = decode_input::channel(codec);
    let keyframe = Arc::new(AtomicBool::new(false));
    let request = Arc::clone(&keyframe);
    let stopped = Arc::new(AtomicBool::new(false));
    let stop = Arc::clone(&stopped);
    // Decoded count and packed `width << 32 | height` for the Monitor panel.
    let decoded = Arc::new(AtomicU64::new(0));
    let decoded_size = Arc::new(AtomicU64::new(0));
    let (decoded_count, decoded_extent) = (Arc::clone(&decoded), Arc::clone(&decoded_size));
    let decoded_frames = Arc::clone(&frames);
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
        while !stop.load(Ordering::Acquire) {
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
            if let Some(frame) = decoder.next_frame(timeout)? {
                if !announced {
                    video_ready.send_replace(true);
                    protocol::emit(json!({"type":"videoReady"}))?;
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
                request.store(true, Ordering::Release);
            }
        }
        decoder.stop()?;
        Ok(())
    });
    let mut keyframe_poll = tokio::time::interval(Duration::from_millis(50));
    let mut stats_tick = tokio::time::interval(Duration::from_secs(1));
    stats_tick.tick().await;
    let mut meter = Meter::new(Instant::now());
    let mut keyframe_requests = 0;
    // The frame queue outlives each peer; skipped frames are per peer.
    let skipped_base = frames.lock().dropped;
    stream_stats::publish(Default::default());
    let mut completed = None;
    let result: Result<(), Error> = async {
        loop {
            tokio::select! {
                _ = shutdown.changed() => break,
                result = &mut worker => { completed = Some(result); break; },
                packet = receiver.next_packet() => match packet? {
                    Some(packet) => {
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
                    if keyframe.swap(false, Ordering::AcqRel) {
                        keyframe_requests += 1;
                        receiver.request_keyframe().await?;
                    }
                },
                _ = stats_tick.tick() => {
                    let size = decoded_size.load(Ordering::Relaxed);
                    let totals = DecodeTotals {
                        decoded: decoded.load(Ordering::Relaxed),
                        size: ((size >> 32) as u32, size as u32),
                        skipped: frames.lock().dropped.saturating_sub(skipped_base),
                        keyframe_requests,
                    };
                    stream_stats::publish(meter.sample(Instant::now(), totals));
                },
            }
        }
        Ok(())
    }.await;
    stream_stats::publish(Default::default());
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
async fn receive(
    _receiver: VideoReceiver,
    _frames: Frames,
    _proxy: WindowNotifier,
    _shutdown: &mut watch::Receiver<bool>,
    _video_ready: watch::Sender<bool>,
    _width: u32,
    _height: u32,
) -> Result<(), Error> {
    Err("native desktop decoding is supported on Linux, Windows, macOS, Android, and iOS".into())
}

pub(crate) fn supported_codecs() -> Result<Vec<VideoCodec>, Error> {
    #[cfg(target_os = "windows")]
    let mut codecs = crate::windows_decoder::supported_codecs()?;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let mut codecs = crate::macos_decoder::supported_codecs()?;
    #[cfg(target_os = "android")]
    let mut codecs = crate::android_decoder::supported_codecs()?;
    #[cfg(target_os = "linux")]
    let mut codecs: Vec<VideoCodec> = deskfleet_gstreamer_media::supported_decoder_codecs()?
        .into_iter()
        .map(|codec| match codec {
            deskfleet_gstreamer_media::Codec::H264 => VideoCodec::H264,
            deskfleet_gstreamer_media::Codec::H265 => VideoCodec::H265,
            deskfleet_gstreamer_media::Codec::Av1 => VideoCodec::Av1,
        })
        .collect();
    #[cfg(not(any(
        target_os = "linux",
        target_os = "windows",
        target_os = "macos",
        target_os = "android",
        target_os = "ios"
    )))]
    let mut codecs: Vec<VideoCodec> = Vec::new();

    if !codecs.is_empty()
        && crate::pyrowave_decoder::is_available()
        && !codecs.contains(&VideoCodec::PyroWave)
    {
        codecs.push(VideoCodec::PyroWave);
    }
    Ok(codecs)
}

#[cfg(target_os = "linux")]
fn linux_codec(codec: VideoCodec) -> deskfleet_gstreamer_media::Codec {
    match codec {
        VideoCodec::H264 => deskfleet_gstreamer_media::Codec::H264,
        VideoCodec::H265 => deskfleet_gstreamer_media::Codec::H265,
        VideoCodec::Av1 => deskfleet_gstreamer_media::Codec::Av1,
        VideoCodec::PyroWave => unreachable!("PyroWave uses its own GPU decoder"),
    }
}
