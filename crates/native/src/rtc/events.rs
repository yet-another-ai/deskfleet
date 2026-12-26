use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast};
use webrtc::data_channel::DataChannel;
use webrtc::media_stream::track_remote::TrackRemote;
use webrtc::peer_connection::{
    PeerConnectionEventHandler, RTCIceGatheringState, RTCPeerConnectionIceEvent,
    RTCPeerConnectionState,
};

use super::{IceCandidate, PeerError, PeerEvent, PeerState, Result, channels, ports};

/// Only the queue slot owns a permit. Tokio clones the event for delivery
/// and drops the slot on last receive, eviction, or receiver teardown.
pub(super) struct QueuedEvent {
    pub(super) event: PeerEvent,
    _slot: Option<OwnedSemaphorePermit>,
}

impl Clone for QueuedEvent {
    fn clone(&self) -> Self {
        Self {
            event: self.event.clone(),
            _slot: None,
        }
    }
}

#[derive(Clone)]
pub(super) struct EventSender {
    queue: broadcast::Sender<QueuedEvent>,
    permits: Arc<Semaphore>,
}

impl EventSender {
    pub(super) fn channel() -> (Self, broadcast::Receiver<QueuedEvent>) {
        let (queue, receiver) = broadcast::channel(super::EVENT_CAPACITY);
        (
            Self {
                queue,
                permits: Arc::new(Semaphore::new(channels::DATA_EVENT_CAPACITY)),
            },
            receiver,
        )
    }

    pub(super) fn send(&self, event: PeerEvent) -> Result<()> {
        debug_assert!(!matches!(event, PeerEvent::Data { .. }));
        self.enqueue(event, None)
    }

    pub(super) async fn send_data(
        &self,
        label: &str,
        data: bytes::Bytes,
        is_string: bool,
    ) -> Result<()> {
        let slot = Arc::clone(&self.permits)
            .acquire_owned()
            .await
            .map_err(|_| PeerError::Closed)?;
        self.enqueue(
            PeerEvent::Data {
                label: label.to_owned(),
                data,
                is_string,
            },
            Some(slot),
        )
    }

    fn enqueue(&self, event: PeerEvent, slot: Option<OwnedSemaphorePermit>) -> Result<()> {
        self.queue
            .send(QueuedEvent { event, _slot: slot })
            .map(|_| ())
            .map_err(|_| PeerError::Closed)
    }

    pub(super) fn close_data(&self) {
        self.permits.close();
    }

    #[cfg(test)]
    pub(super) fn subscribe(&self) -> broadcast::Receiver<QueuedEvent> {
        self.queue.subscribe()
    }
}

pub(super) struct Handler {
    pub(super) channels: channels::Channels,
    pub(super) events: EventSender,
    pub(super) keyframe: Arc<AtomicBool>,
    pub(super) has_video: bool,
    pub(super) incoming_video: Option<super::receive::IncomingTrack>,
    pub(super) incoming_audio: Option<super::receive::IncomingTrack>,
    pub(super) ports: ports::Forwarding,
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
            Ok(_) => channels::register(Arc::clone(&channel), &self.channels, &self.events).await,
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

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;

    #[tokio::test]
    async fn data_permits_return_on_delivery_eviction_and_receiver_drop() {
        let (events, mut receiver) = EventSender::channel();
        let capacity = channels::DATA_EVENT_CAPACITY;
        let send = || events.send_data("data", Bytes::from_static(b"x"), false);
        send().await.unwrap();
        let delivered = receiver.recv().await.unwrap();
        assert_eq!(events.permits.available_permits(), capacity);
        assert!(matches!(delivered.event, PeerEvent::Data { .. }));

        send().await.unwrap();
        assert_eq!(events.permits.available_permits(), capacity - 1);
        for _ in 0..super::super::EVENT_CAPACITY {
            events.send(PeerEvent::KeyframeRequested).unwrap();
        }
        assert!(matches!(
            receiver.recv().await,
            Err(broadcast::error::RecvError::Lagged(1))
        ));
        assert_eq!(events.permits.available_permits(), capacity);
        send().await.unwrap();
        drop(receiver);
        assert_eq!(events.permits.available_permits(), capacity);
        assert!(matches!(send().await, Err(PeerError::Closed)));
        assert_eq!(events.permits.available_permits(), capacity);
    }
}
