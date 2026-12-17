use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{SyncSender, TrySendError};
use std::time::Instant;

use rtc::interceptor::{
    Acknowledgement, Interceptor, Packet, StreamInfo, TaggedPacket, convert_twcc,
};
use rtc::rtcp::transport_feedbacks::transport_layer_cc::TransportLayerCc;
use rtc::rtp::extension::transport_cc_extension::TransportCcExtension;
use rtc::sansio::Protocol;
use rtc::shared::marshal::{MarshalSize, Unmarshal};
use webrtc::error::Error;

use super::{Batch, Departure, PacingControl, interval};

struct Stream {
    extension: u8,
    audio: bool,
}

pub(in crate::rtc) struct Transport {
    streams: HashMap<u32, Stream>,
    reads: VecDeque<TaggedPacket>,
    writes: VecDeque<TaggedPacket>,
    controller: PacingControl,
    batches: SyncSender<Batch>,
    sent: Vec<Departure>,
    deadline: Option<Instant>,
}

impl Transport {
    pub(super) fn new(batches: SyncSender<Batch>, controller: PacingControl) -> Self {
        Self {
            streams: HashMap::new(),
            reads: VecDeque::new(),
            writes: VecDeque::new(),
            controller,
            batches,
            sent: Vec::new(),
            deadline: None,
        }
    }

    fn flush(&mut self, now: Instant, feedback: Vec<Acknowledgement>) -> Result<(), Error> {
        let process = self.deadline.is_some_and(|deadline| deadline <= now);
        if process {
            self.deadline = Some(now + interval());
        }
        // The same driver runs ICE, input and media. Under CPU pressure, skip
        // a measurement batch instead of blocking the driver. Feedback for
        // unrecorded sends will have no history entry and cannot imply loss.
        match self.batches.try_send(Batch {
            now,
            sent: std::mem::take(&mut self.sent),
            feedback,
            process,
        }) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(_)) => {
                tracing::debug!("desktop GoogCC measurement queue full");
                Ok(())
            }
            Err(TrySendError::Disconnected(_)) => {
                Err(Error::Other("desktop GoogCC worker stopped".into()))
            }
        }
    }
}

impl Protocol<TaggedPacket, TaggedPacket, ()> for Transport {
    type Rout = TaggedPacket;
    type Wout = TaggedPacket;
    type Eout = ();
    type Error = Error;
    type Time = Instant;

    fn handle_write(&mut self, message: TaggedPacket) -> Result<(), Error> {
        if let Packet::Rtp(packet) = &message.message.packet {
            let header = &packet.header;
            let info = self
                .controller
                .0
                .lock()
                .released
                .remove(&(message.now, header.ssrc, header.sequence_number))
                .unwrap_or_default();
            if let Some(stream) = self.streams.get(&header.ssrc)
                && let Some(mut data) = header.get_extension(stream.extension)
                && let Ok(cc) = TransportCcExtension::unmarshal(&mut data)
            {
                self.sent.push(Departure {
                    now: message.now,
                    seq: cc.transport_sequence,
                    audio: stream.audio,
                    repair: message
                        .message
                        .has(&rtc::interceptor::Attribute::Retransmission),
                    bytes: packet.marshal_size(),
                    info,
                });
                if self.deadline.is_none() {
                    self.deadline = Some(message.now + interval());
                    self.flush(message.now, Vec::new())?;
                } else if self.sent.len() >= 256 {
                    self.flush(message.now, Vec::new())?;
                }
            }
        }
        self.writes.push_back(message);
        Ok(())
    }

    fn poll_write(&mut self) -> Option<TaggedPacket> {
        self.writes.pop_front()
    }

    fn handle_read(&mut self, message: TaggedPacket) -> Result<(), Error> {
        if self.deadline.is_some()
            && let Packet::Rtcp(packets) = &message.message.packet
        {
            for packet in packets {
                if let Some(twcc) = packet.as_any().downcast_ref::<TransportLayerCc>() {
                    // A status vector's final chunk can include unused symbols.
                    let mut acks = convert_twcc(twcc);
                    acks.truncate(usize::from(twcc.packet_status_count));
                    if !acks.is_empty() {
                        self.flush(message.now, acks)?;
                    }
                }
            }
        }
        self.reads.push_back(message);
        Ok(())
    }

    fn poll_read(&mut self) -> Option<TaggedPacket> {
        self.reads.pop_front()
    }

    fn handle_timeout(&mut self, now: Instant) -> Result<(), Error> {
        if self.deadline.is_some_and(|deadline| deadline <= now) {
            self.flush(now, Vec::new())?;
        }
        Ok(())
    }

    fn poll_timeout(&mut self) -> Option<Instant> {
        self.deadline
    }
}

impl Interceptor for Transport {
    fn bind_local_stream(&mut self, info: &StreamInfo) {
        if let Some(extension) = info
            .rtp_header_extensions
            .iter()
            .find(|ext| ext.uri == rtc::sdp::extmap::TRANSPORT_CC_URI)
        {
            self.streams.insert(
                info.ssrc,
                Stream {
                    extension: extension.id as u8,
                    audio: crate::rtc::pacing::is_audio_stream(info),
                },
            );
        }
    }

    fn unbind_local_stream(&mut self, info: &StreamInfo) {
        self.streams.remove(&info.ssrc);
    }
    fn bind_remote_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_remote_stream(&mut self, _info: &StreamInfo) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn a_full_measurement_queue_leaves_the_peer_driver_and_next_tick_live() {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut transport = Transport::new(tx, PacingControl(Default::default()));
        let now = Instant::now();
        transport.deadline = Some(now);
        transport
            .flush(now, vec![Acknowledgement::lost(1)])
            .unwrap();
        transport.handle_timeout(now + interval()).unwrap();
        let next = transport.poll_timeout().unwrap();
        assert!(next > now + interval());
        assert_eq!(rx.try_recv().unwrap().feedback[0].sequence_number, 1);
        transport.handle_timeout(next).unwrap();
        assert_eq!(rx.try_recv().unwrap().now, next);
    }
}
