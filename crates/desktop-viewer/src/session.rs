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
            peer.create_desktop_input_channels().await?;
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
            let receive_peer = Arc::clone(&peer);
            let decode = tokio::spawn(async move {
                let result = receive(
                    receiver,
                    receive_peer,
                    frames,
                    decode_proxy.clone(),
                    &mut decode_shutdown,
                    video_ready_tx,
                    (width, height),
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
                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                codec: codec.into(),
            });
            let mut input_wire = crate::input_wire::Sender::default();
            let mut input_flush = tokio::time::interval(std::time::Duration::from_millis(16));
            input_flush.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut input_open = false;
            let mut input_ready = false;
            let mut input_paused = false;
            let mut audio_enabled = audio && !audio_muted;
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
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
                                        input_wire.send(&peer, &InputEvent::ReleaseAll).await?;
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
                                    input_wire.send(&peer, &InputEvent::Clipboard { text }).await?;
                                }
                            },
                            Some(Command::Input { event }) => {
                                if control && input_open && input_ready && (!input_paused || matches!(event, InputEvent::ReleaseAll)) {
                                    input_wire.send(&peer, &event).await?;
                                }
                            },
                            Some(Command::Text { text, paste_code, paste_shift }) => {
                                if control && input_open && input_ready && !input_paused
                                    && let Some(events) = crate::input_text::paste_events(text, paste_code, paste_shift)
                                {
                                    input.clear()?;
                                    for event in events {
                                        if !input_wire.send(&peer, &event).await? {
                                            // A rejected KeyV may follow synthetic modifier presses.
                                            // Release those without replaying the rejected paste.
                                            input_wire.send(&peer, &InputEvent::ReleaseAll).await?;
                                            break;
                                        }
                                    }
                                }
                            },
                            Some(Command::PauseInput { paused }) => {
                                input.clear()?;
                                if control && input_open && input_ready {
                                    input_wire.send(&peer, &InputEvent::ReleaseAll).await?;
                                }
                                input_paused = paused;
                            },
                            Some(Command::Start { .. }) => return Err("viewer already started".into()),
                        },
                        _ = input_flush.tick(), if input_wire.pending() => {
                            input_wire.flush(&peer).await?;
                        },
                        event = input.recv() => {
                            if let Some(event) = event? {
                                if control && input_open && input_ready && (!input_paused || matches!(event, InputEvent::ReleaseAll)) {
                                    input_wire.send(&peer, &event).await?;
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
                                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                                let _ = proxy.send_event(WindowEvent::Connected(true));
                            }
                            Some(PeerEvent::StateChanged(PeerState::Disconnected)) => {
                                connected = false;
                                connected_tx.send_replace(false);
                                protocol::emit(json!({"type":"disconnected"}))?;
                                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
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
                            Some(PeerEvent::DataChannelClosed { label }) if matches!(label.as_str(), "deskfleet-input" | "deskfleet-pointer" | "deskfleet-clipboard") => {
                                input_open = false;
                                input_ready = false;
                                if control {
                                    return Err("desktop input channel closed".into());
                                }
                                deferred_configuration = None;
                                configuration.fail(false, audio_enabled, "Desktop input channel closed")?;
                            },
                            Some(PeerEvent::Data { label, data, is_string }) if input_open && (label == "deskfleet-input" || label == "deskfleet-clipboard") => {
                                use crate::input_reply::Reply;
                                let reply = crate::input_reply::parse(&data, is_string)?;
                                if (label == "deskfleet-clipboard") != matches!(reply, Reply::Clipboard { .. }) {
                                    return Err("desktop reply is on the wrong channel".into());
                                }
                                match reply {
                                    Reply::Ready => {
                                        input_ready = true;
                                        protocol::emit(json!({"type":"inputReady"}))?;
                                        #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                                        let _ = proxy.send_event(WindowEvent::InputReady);
                                    }
                                    Reply::Error { error, reason } => {
                                        failure_reason = reason;
                                        return Err(error.into());
                                    }
                                    Reply::ResetInput => {
                                        if control && input_ready {
                                            input.clear()?;
                                            input_wire.send(&peer, &InputEvent::ReleaseAll).await?;
                                        }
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
                                            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
                                            protocol::emit(json!({"type":"clipboard", "text":text}))?;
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
                    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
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
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
            let _ = proxy.send_event(WindowEvent::InputEnabled(false));
            if input_open {
                let _ = input_wire.send(&peer, &InputEvent::ReleaseAll).await;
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
