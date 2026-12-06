//! Single-consumer RTP tracks. Reordering and playout belong to the decoder.

use parking_lot::Mutex;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use rtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication;
use rtc::shared::marshal::Marshal;
use tokio::sync::{oneshot, watch};
use webrtc::media_stream::track_remote::{TrackRemote, TrackRemoteEvent};

use super::{PeerError, Result, VideoCodec};

/// One complete RTP datagram, including its header, for a decoder's RTP source.
/// Sequence numbers and timestamps retain their on-the-wire wrapping values.
#[derive(Debug)]
pub struct ReceivedVideoPacket {
    pub data: Bytes,
    pub sequence_number: u16,
    pub timestamp: u32,
    pub ssrc: u32,
    pub payload_type: u8,
    pub marker: bool,
    /// Time this consumer read the packet, not a kernel receive timestamp.
    pub received_at: Instant,
}

/// An independently owned, single-consumer receive-only video track.
///
/// Read packets continuously on the transport/decoder task, independently of
/// presentation backpressure. No extra media queue is inserted here. Closing
/// or dropping the owning peer cancels reads, including before the first track.
pub struct VideoReceiver {
    stream: TrackReader,
    codec: VideoCodec,
    ssrc: Option<u32>,
}

/// A receive-only Opus RTP track. Payloads retain their wire sequence and timestamps.
pub struct AudioReceiver(TrackReader);

enum TrackState {
    Pending(oneshot::Receiver<Arc<dyn TrackRemote>>),
    Ready(Arc<dyn TrackRemote>),
}

struct TrackReader {
    state: TrackState,
    closed: watch::Receiver<bool>,
    ended: bool,
}

pub(super) struct IncomingTrack(Mutex<Option<oneshot::Sender<Arc<dyn TrackRemote>>>>);

fn track_channel(closed: watch::Receiver<bool>) -> (IncomingTrack, TrackReader) {
    let (sender, receiver) = oneshot::channel();
    (
        IncomingTrack(Mutex::new(Some(sender))),
        TrackReader {
            state: TrackState::Pending(receiver),
            closed,
            ended: false,
        },
    )
}

pub(super) fn channel(
    codec: VideoCodec,
    closed: watch::Receiver<bool>,
) -> (IncomingTrack, VideoReceiver) {
    let (incoming, stream) = track_channel(closed);
    (
        incoming,
        VideoReceiver {
            stream,
            codec,
            ssrc: None,
        },
    )
}

pub(super) fn audio_channel(closed: watch::Receiver<bool>) -> (IncomingTrack, AudioReceiver) {
    let (incoming, stream) = track_channel(closed);
    (incoming, AudioReceiver(stream))
}

impl IncomingTrack {
    pub(super) fn accept(&self, track: Arc<dyn TrackRemote>) {
        if let Some(sender) = self.0.lock().take() {
            let _ = sender.send(track);
        }
    }
}

impl VideoReceiver {
    pub fn codec(&self) -> VideoCodec {
        self.codec
    }

    /// Read a packet without applying a presentation clock or discarding an
    /// encoded frame. Returns `None` after the track or owning peer ends.
    /// Cancelling this future before it resolves does not discard a packet.
    pub async fn next_packet(&mut self) -> Result<Option<ReceivedVideoPacket>> {
        let Some(packet) = self.stream.next_packet().await? else {
            return Ok(None);
        };
        self.ssrc = Some(packet.header.ssrc);
        Ok(Some(ReceivedVideoPacket {
            data: packet.marshal()?.freeze(),
            sequence_number: packet.header.sequence_number,
            timestamp: packet.header.timestamp,
            ssrc: packet.header.ssrc,
            payload_type: packet.header.payload_type,
            marker: packet.header.marker,
            received_at: Instant::now(),
        }))
    }

    /// Request a decoder refresh after loss or a decode failure. The first RTP
    /// packet must have been read so its SSRC identifies the remote sender.
    pub async fn request_keyframe(&self) -> Result<()> {
        if self.stream.ended || *self.stream.closed.borrow() {
            return Err(PeerError::Closed);
        }
        let TrackState::Ready(track) = &self.stream.state else {
            return Err(PeerError::MissingTrack("received video"));
        };
        let ssrc = self.ssrc.ok_or(PeerError::MissingTrack("received video"))?;
        track
            .write_rtcp(vec![Box::new(PictureLossIndication {
                sender_ssrc: 0,
                media_ssrc: ssrc,
            })])
            .await?;
        Ok(())
    }
}

impl AudioReceiver {
    /// Return the next RTP packet, or None once the remote track or peer closes.
    pub async fn next_packet(&mut self) -> Result<Option<rtc::rtp::Packet>> {
        self.0.next_packet().await
    }
}

impl TrackReader {
    async fn next_packet(&mut self) -> Result<Option<rtc::rtp::Packet>> {
        if self.ended || *self.closed.borrow() {
            return Ok(None);
        }
        let track = loop {
            match &mut self.state {
                TrackState::Ready(track) => break Arc::clone(track),
                TrackState::Pending(pending) => {
                    let track = tokio::select! {
                        biased;
                        _ = self.closed.changed() => return Ok(None),
                        track = pending => track.map_err(|_| PeerError::MissingTrack("incoming media"))?,
                    };
                    self.state = TrackState::Ready(track);
                }
            }
        };
        loop {
            let event = tokio::select! {
                biased;
                _ = self.closed.changed() => return Ok(None),
                event = track.poll() => event,
            };
            match event {
                Some(TrackRemoteEvent::OnRtpPacket(packet)) => {
                    return Ok(Some(packet));
                }
                Some(TrackRemoteEvent::OnError) => {
                    self.ended = true;
                    return Err(PeerError::TrackFailed);
                }
                None | Some(TrackRemoteEvent::OnEnding | TrackRemoteEvent::OnEnded) => {
                    self.ended = true;
                    return Ok(None);
                }
                _ => {}
            }
        }
    }
}
