//! Control/signaling and transport never wait for the window's presentation queue.

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::{Peer, PeerConfig, PeerEvent, PeerState, VideoCodec};
use serde_json::json;
use std::sync::Arc;
use tokio::sync::{mpsc, watch};

use crate::frame::FrameStore;
use crate::input_queue;
use crate::protocol::{self, Candidate, Command};
use crate::{Error, WindowEvent, WindowNotifier};

#[path = "session_receive.rs"]
mod receiver;
use receiver::receive;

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
    sink: protocol::Sink,
) -> Result<(), Error> {
    crate::session_manager::run(commands, input, frames, proxy, shutdown, sink).await
}

pub(crate) struct PeerHost {
    pub(crate) frames: Frames,
    pub(crate) proxy: WindowNotifier,
    pub(crate) shutdown: watch::Receiver<bool>,
    pub(crate) sink: protocol::Sink,
}

pub(crate) async fn run_peer(
    start: Command,
    codecs: &[VideoCodec],
    commands: &mut mpsc::Receiver<Command>,
    input: &mut input_queue::Receiver,
    host: PeerHost,
) -> PeerOutcome {
    let PeerHost {
        frames,
        proxy,
        mut shutdown,
        sink,
    } = host;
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
            peer.create_desktop_input_channels().await?;
            let offer = peer.create_offer().await?;
            sink.emit(json!({"type":"offer", "sdp":offer}))?;
            let receiver = peer.take_video_receiver()?;
            let decode_proxy = proxy.clone();
            let (decode_stop, mut decode_shutdown) = watch::channel(false);
            frames.set_user_audio_muted(audio_muted);
            let mute = frames.audio_mute();
            let playback = if audio {
                let receiver = peer.take_audio_receiver()?;
                let shutdown = decode_stop.subscribe();
                Some(tokio::spawn(async move {
                    if let Err(error) = crate::audio::receive(receiver, mute, shutdown).await {
                        tracing::warn!(%error, "native viewer audio stopped");
                    }
                }))
            } else { None };
            let receive_peer = Arc::clone(&peer);
            let decode_frames = Arc::clone(&frames);
            let decode_sink = sink.clone();
            let decode = tokio::spawn(async move {
                let result = receive(
                    receiver,
                    receive_peer,
                    decode_frames,
                    decode_proxy.clone(),
                    &mut decode_shutdown,
                    (width, height),
                    decode_sink.clone(),
                )
                .await;
                if let Err(error) = &result {
                    let _ = decode_sink.emit(json!({"type":"error", "reason":"decoder", "error":error.to_string()}));
                }
                result
            });
            let _ = proxy.send_event(WindowEvent::Start {
                title,
                control,
                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                codec: codec.into(),
            });
            let mut input_channel = crate::input_channel::InputChannel::default();
            let mut input_flush = tokio::time::interval(std::time::Duration::from_millis(16));
            input_flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut input_paused = false;
            let mut audio_enabled = audio && !audio_muted;
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
            let mut rendered_input_enabled = false;
            input.clear()?;
            let mut configuration = crate::input_configuration::Configuration::default();
            let mut deferred_configuration = None;
            let mut connected = false;
            let loop_result: Result<(), Error> = async {
                loop {
                    tokio::select! {
                        _ = shutdown.changed() => { exit = Some(PeerExit::Close); break; },
                        command = commands.recv() => match command {
                            Some(Command::Answer { sdp, input_protocol }) => {
                                input_channel.answer(input_protocol, peer.accept_answer(sdp)).await?;
                                if input_channel.view_only() {
                                    control = false;
                                    input.clear()?;
                                }
                                sink.emit(json!({"type":"answerApplied"}))?;
                            },
                            Some(Command::Candidate { candidate }) => peer.add_ice_candidate(candidate.into()).await?,
                            Some(Command::Close) | None => { exit = Some(PeerExit::Close); break; },
                            Some(Command::Stop) => { exit = Some(PeerExit::Stop); break; },
                            Some(Command::Configure { control: enabled, audio: next_audio }) => {
                                if enabled != control {
                                    input.clear()?;
                                    // Release before disabling. A viewer enabling control for
                                    // the first time cannot send any event before authorization.
                                    if let Some(input_wire) = input_channel.ready_sender(control) {
                                        input_wire.send(&sink, &peer, &InputEvent::ReleaseAll).await?;
                                    }
                                    control = false;
                                }
                                deferred_configuration = Some((enabled, configuration.request(enabled, audio && next_audio)?));
                            },
                            Some(Command::Ui { state }) => {
                                frames.set_user_audio_muted(state.audio_muted);
                                crate::session_manager::ui(&proxy, state);
                            },
                            Some(Command::Clipboard { text }) => {
                                if !input_paused && !text.is_empty() && text.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES
                                    && let Some(input_wire) = input_channel.ready_sender(control)
                                {
                                    input_wire.send(&sink, &peer, &InputEvent::Clipboard { text }).await?;
                                }
                            },
                            Some(Command::Input { event }) => {
                                if (!input_paused || matches!(event, InputEvent::ReleaseAll))
                                    && let Some(input_wire) = input_channel.ready_sender(control)
                                {
                                    input_wire.send(&sink, &peer, &event).await?;
                                }
                            },
                            Some(Command::Text { text, paste_code, paste_shift, secure }) => {
                                if !input_paused
                                    && let Some(input_wire) = input_channel.ready_sender(control)
                                    && let Some(events) = crate::input_text::commit_events(text, paste_code, paste_shift, secure)
                                {
                                    input.clear()?;
                                    for event in events {
                                        if !input_wire.send(&sink, &peer, &event).await? {
                                            // A rejected KeyV may follow synthetic modifier presses.
                                            // Release those without replaying the rejected paste.
                                            input_wire.send(&sink, &peer, &InputEvent::ReleaseAll).await?;
                                            break;
                                        }
                                    }
                                }
                            },
                            Some(Command::PauseInput { paused }) => {
                                input.clear()?;
                                if let Some(input_wire) = input_channel.ready_sender(control) {
                                    input_wire.send(&sink, &peer, &InputEvent::ReleaseAll).await?;
                                }
                                input_paused = paused;
                            },
                            Some(Command::Start { .. }) => return Err("viewer already started".into()),
                        },
                        _ = input_flush.tick(), if input_channel.pending_sender().is_some() => {
                            if let Some(input_wire) = input_channel.pending_sender() {
                                input_wire.flush(&peer).await?;
                            }
                        },
                        event = input.recv() => {
                            if let Some(event) = event? {
                                if (!input_paused || matches!(event, InputEvent::ReleaseAll))
                                    && let Some(input_wire) = input_channel.ready_sender(control)
                                {
                                    input_wire.send(&sink, &peer, &event).await?;
                                }
                            } else { break; }
                        },
                        _ = tokio::time::sleep_until(configuration.deadline()), if configuration.pending() => {
                            configuration.fail(&sink, control, audio_enabled, "Desktop settings update timed out")?;
                            deferred_configuration = None;
                        },
                        event = peer.next_event() => match event? {
                            Some(PeerEvent::IceCandidate(Some(candidate))) => {
                                sink.emit(json!({"type":"candidate", "candidate":Candidate::from(candidate)}))?;
                            }
                            Some(PeerEvent::StateChanged(PeerState::Connected)) if !connected => {
                                connected = true;
                                sink.emit(json!({"type":"connected"}))?;
                                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                                let _ = proxy.send_event(WindowEvent::Connected(true));
                            }
                            Some(PeerEvent::StateChanged(PeerState::Disconnected)) => {
                                connected = false;
                                sink.emit(json!({"type":"disconnected"}))?;
                                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                                let _ = proxy.send_event(WindowEvent::Connected(false));
                            }
                            Some(PeerEvent::StateChanged(PeerState::Failed | PeerState::Closed)) => {
                                return Err("native WebRTC connection ended".into());
                            }
                            Some(PeerEvent::DataChannelOpen { label }) if label == "deskfleet-input" => {
                                input_channel.opened();
                            },
                            Some(PeerEvent::DataChannelClosed { label }) if input_channel.closed(&label) => {
                                if control {
                                    return Err("desktop input channel closed".into());
                                }
                                deferred_configuration = None;
                                configuration.fail(&sink, false, audio_enabled, "Desktop input channel closed")?;
                            },
                            Some(PeerEvent::Data { label, data, is_string }) if input_channel.accepts_reply(&label) => {
                                use crate::input_reply::Reply;
                                let reply = input_channel.reply(&label, &data, is_string)?;
                                match reply {
                                    Reply::Ready if input_channel.view_only() => {}
                                    Reply::Ready => {
                                        input_channel.mark_ready();
                                        sink.emit(json!({"type":"inputReady"}))?;
                                        #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                                        let _ = proxy.send_event(WindowEvent::InputReady);
                                    }
                                    Reply::Error { error, reason } => {
                                        failure_reason = reason;
                                        return Err(error.into());
                                    }
                                    Reply::ResetInput => {
                                        if let Some(input_wire) = input_channel.ready_sender(control) {
                                            input.clear()?;
                                            input_wire.send(&sink, &peer, &InputEvent::ReleaseAll).await?;
                                        }
                                    }
                                    Reply::InputError { error } => {
                                        sink.emit(json!({"type":"inputError", "error":error}))?;
                                    }
                                    Reply::Configured { request_id, control: enabled, audio: next_audio } => {
                                        if configuration.reply(&sink, request_id, enabled, next_audio, None)? {
                                            if enabled != control {
                                                input.clear()?;
                                            }
                                            control = enabled;
                                            audio_enabled = next_audio;
                                            input_channel.mark_ready();
                                        }
                                    }
                                    Reply::ConfigurationError { request_id, control: enabled, audio: next_audio, error } => {
                                        if configuration.reply(&sink, request_id, enabled, next_audio, Some(error))? {
                                            if enabled != control {
                                                input.clear()?;
                                            }
                                            control = enabled;
                                            audio_enabled = next_audio;
                                            input_channel.mark_ready();
                                        }
                                    }
                                    Reply::Clipboard { text } => {
                                        if control && !text.is_empty() && text.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES {
                                            #[cfg(target_os = "ios")]
                                            if let Some(clipboard) = &clipboard {
                                                clipboard.receive(&text);
                                            }
                                            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
                                            sink.emit(json!({"type":"clipboard", "text":text}))?;
                                            #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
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
                                            sink.emit(json!({"type":"textInputFocus", "focused":focused, "secure":secure, "activated":activated}))?;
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
                    if input_channel.is_open() && let Some((enabled, message)) = deferred_configuration.take() {
                        if enabled && input_channel.view_only() {
                            configuration.fail(&sink, false, audio_enabled, "Desktop input is unavailable")?;
                        } else {
                            peer.send_text("deskfleet-input", &message).await?;
                        }
                    }
                    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
                    {
                        let enabled = input_channel.ready_sender(control).is_some() && !input_paused;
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
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
            let _ = proxy.send_event(WindowEvent::InputEnabled(false));
            if let Some(input_wire) = input_channel.ready_sender(control) {
                let _ = input_wire.send(&sink, &peer, &InputEvent::ReleaseAll).await;
            }
            decode_stop.send_replace(true);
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

pub(crate) fn supported_codecs() -> Result<Vec<VideoCodec>, Error> {
    #[cfg(target_os = "windows")]
    let mut codecs = crate::windows_decoder::supported_codecs()?;
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let mut codecs = crate::macos_decoder::supported_codecs()?;
    #[cfg(target_os = "android")]
    let mut codecs = crate::android_decoder::supported_codecs()?;
    #[cfg(target_env = "ohos")]
    let mut codecs = crate::ohos_decoder::supported_codecs()?;
    #[cfg(all(target_os = "linux", not(target_env = "ohos")))]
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
