use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use tokio::sync::{Semaphore, broadcast};
use webrtc::data_channel::DataChannel;
use webrtc::media_stream::track_remote::TrackRemote;
use webrtc::peer_connection::{
    PeerConnectionEventHandler, RTCIceGatheringState, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState,
};

use super::{IceCandidate, PeerEvent, PeerState, channels, lan, ports};

pub(super) struct Handler {
    pub(super) channels: channels::Channels,
    pub(super) events: broadcast::Sender<PeerEvent>,
    pub(super) data_permits: Arc<Semaphore>,
    pub(super) keyframe: Arc<AtomicBool>,
    pub(super) has_video: bool,
    pub(super) incoming_video: Option<super::receive::IncomingTrack>,
    pub(super) incoming_audio: Option<super::receive::IncomingTrack>,
    pub(super) ports: ports::Forwarding,
    pub(super) pc_slot: lan::PeerConnectionSlot,
    pub(super) closed: tokio::sync::watch::Receiver<bool>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        let incoming = match track.kind().await {
            RtpCodecKind::Video => self.incoming_video.as_ref(),
            RtpCodecKind::Audio => self.incoming_audio.as_ref(),
            _ => None,
        };
        if let Some(incoming) = incoming {
            incoming.accept(track);
        }
    }

    async fn on_ice_candidate(&self, event: RTCPeerConnectionIceEvent) {
        let event = match event.candidate.to_json() {
            Ok(candidate) => PeerEvent::IceCandidate(Some(IceCandidate {
                candidate: candidate.candidate,
                sdp_mid: candidate.sdp_mid.filter(|mid| !mid.is_empty()),
                sdp_mline_index: candidate.sdp_mline_index,
                username_fragment: candidate.username_fragment,
            })),
            Err(error) => PeerEvent::error(error.to_string()),
        };
        let _ = self.events.send(event);
    }

    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.events.send(PeerEvent::IceCandidate(None));
        }
    }

    async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
        let state = match state {
            RTCPeerConnectionState::Connecting => PeerState::Connecting,
            RTCPeerConnectionState::Connected => PeerState::Connected,
            RTCPeerConnectionState::Disconnected => PeerState::Disconnected,
            RTCPeerConnectionState::Failed => PeerState::Failed,
            RTCPeerConnectionState::Closed => PeerState::Closed,
            _ => PeerState::New,
        };
        tracing::debug!(?state, "peer connection state changed");
        let _ = self.events.send(PeerEvent::StateChanged(state));
        if self.has_video && state == PeerState::Connected {
            self.keyframe.store(true, Ordering::Relaxed);
            let _ = self.events.send(PeerEvent::KeyframeRequested);
        }
    }

    async fn on_data_channel(&self, channel: Arc<dyn DataChannel>) {
        let result = match channel.label().await {
            Ok(label) if label == ports::CHANNEL => {
                self.ports
                    .attach(Arc::clone(&channel), self.events.clone())
                    .await
            }
            Ok(label) if label == lan::BW_PROBE_CHANNEL => {
                lan::spawn_probe_responder(
                    Arc::clone(&channel),
                    self.pc_slot.clone(),
                    self.closed.clone(),
                );
                Ok(())
            }
            Ok(_) => {
                channels::register(
                    Arc::clone(&channel),
                    &self.channels,
                    &self.events,
                    Arc::clone(&self.data_permits),
                )
                .await
            }
            Err(error) => Err(error.into()),
        };
        if let Err(error) = result {
            let _ = self.events.send(PeerEvent::error(error.to_string()));
            if let Err(error) = channel.close().await {
                let _ = self.events.send(PeerEvent::error(error.to_string()));
            }
        }
    }
}
