//! Keep draining the RTP track while the GPU decodes an independent PyroWave
//! frame. Inter-frame codecs need every packet in order to retain references.

use async_channel::{Receiver, Sender};
use deskfleet_native::rtc::{ReceivedVideoPacket, VideoCodec};

pub(super) struct Batch {
    pub(super) first: ReceivedVideoPacket,
    rest: Vec<ReceivedVideoPacket>,
}

impl Batch {
    fn new(first: ReceivedVideoPacket) -> Self {
        Self {
            first,
            rest: Vec::new(),
        }
    }

    pub(super) fn into_packets(self) -> impl Iterator<Item = ReceivedVideoPacket> {
        std::iter::once(self.first).chain(self.rest)
    }
}

pub(super) struct DecodeInput {
    sender: Sender<Batch>,
    frame: Option<PyroWaveFrame>,
}

pub(super) fn channel(codec: VideoCodec) -> (DecodeInput, Receiver<Batch>) {
    let frame = (codec == VideoCodec::PyroWave).then(PyroWaveFrame::default);
    // One complete intra frame can wait behind the one being decoded.
    let (sender, receiver) = async_channel::bounded(if frame.is_some() { 1 } else { 32 });
    (DecodeInput { sender, frame }, receiver)
}

impl DecodeInput {
    pub(super) async fn send(
        &mut self,
        packet: ReceivedVideoPacket,
    ) -> Result<(), async_channel::SendError<Batch>> {
        match &mut self.frame {
            Some(frame) => frame.push(packet, &self.sender),
            None => self.sender.send(Batch::new(packet)).await,
        }
    }
}

// A PyroWave frame's encoded payload is capped at 4 MiB by the sender.
// Leave headroom for RTP headers and cap packet metadata independently.
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_FRAME_PACKETS: usize = 8192;

#[derive(Default)]
struct PyroWaveFrame {
    timestamp: Option<u32>,
    batch: Option<Batch>,
    bytes: usize,
}

impl PyroWaveFrame {
    fn push(
        &mut self,
        packet: ReceivedVideoPacket,
        sender: &Sender<Batch>,
    ) -> Result<(), async_channel::SendError<Batch>> {
        let timestamp = packet.timestamp;
        let marker = packet.marker;
        if self.timestamp != Some(timestamp) {
            if self
                .timestamp
                .is_some_and(|previous| (timestamp.wrapping_sub(previous) as i32) <= 0)
            {
                return Ok(());
            }
            // A missing marker still leaves usable intra blocks in this frame.
            self.finish(sender)?;
            self.timestamp = Some(timestamp);
            self.bytes = packet.data.len();
            if self.bytes <= MAX_FRAME_BYTES {
                self.batch = Some(Batch::new(packet));
            }
        } else if let Some(batch) = &mut self.batch {
            self.bytes += packet.data.len();
            if self.bytes > MAX_FRAME_BYTES || batch.rest.len() + 1 >= MAX_FRAME_PACKETS {
                self.batch = None;
                return Ok(());
            }
            batch.rest.push(packet);
        }
        if marker {
            self.finish(sender)?;
        }
        Ok(())
    }

    fn finish(&mut self, sender: &Sender<Batch>) -> Result<(), async_channel::SendError<Batch>> {
        if let Some(batch) = self.batch.take() {
            // Skip only a whole, unconsumed intra frame when decoding falls behind.
            sender.force_send(batch)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_channel::TryRecvError;
    use bytes::Bytes;
    use std::time::Instant;

    fn packet(timestamp: u32, sequence_number: u16, marker: bool) -> ReceivedVideoPacket {
        ReceivedVideoPacket {
            data: Bytes::from_static(&[1]),
            timestamp,
            sequence_number,
            marker,
            ssrc: 1,
            payload_type: 106,
            received_at: Instant::now(),
        }
    }

    #[tokio::test]
    async fn busy_intra_decoder_gets_the_latest_frame_with_all_its_packets() {
        let (mut input, batches) = channel(VideoCodec::PyroWave);
        // Desktop-sized frames can exceed the WebRTC track's 256-packet queue.
        for timestamp in 1..=3 {
            for seq in 0..400 {
                input
                    .send(packet(timestamp, seq, seq == 399))
                    .await
                    .unwrap();
            }
        }
        let batch = batches.try_recv().unwrap();
        assert_eq!((batch.first.timestamp, batch.first.sequence_number), (3, 0));
        assert_eq!(batch.rest.len(), 399);
        assert!(
            batch
                .rest
                .iter()
                .enumerate()
                .all(|(i, p)| p.timestamp == 3 && usize::from(p.sequence_number) == i + 1)
        );
        assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));
    }

    #[tokio::test]
    async fn missing_marker_flushes_on_timestamp_wrap_and_late_packets_stay_in_their_frame() {
        let (mut input, batches) = channel(VideoCodec::PyroWave);
        input.send(packet(u32::MAX, 1, false)).await.unwrap();
        input.send(packet(100, 3, false)).await.unwrap();
        assert_eq!(batches.try_recv().unwrap().first.sequence_number, 1);
        input.send(packet(u32::MAX, 2, true)).await.unwrap();
        input.send(packet(100, 4, true)).await.unwrap();
        let next = batches.try_recv().unwrap();
        assert_eq!(next.first.sequence_number, 3);
        assert_eq!(next.rest.len(), 1);
        assert_eq!(next.rest[0].sequence_number, 4);
    }

    #[tokio::test]
    async fn oversized_intra_frame_is_discarded_and_next_timestamp_recovers() {
        let (mut input, batches) = channel(VideoCodec::PyroWave);
        for seq in 0..=MAX_FRAME_PACKETS as u16 {
            input.send(packet(1, seq, false)).await.unwrap();
        }
        input.send(packet(1, 9000, true)).await.unwrap();
        assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));
        input.send(packet(2, 9001, true)).await.unwrap();
        assert_eq!(batches.try_recv().unwrap().first.sequence_number, 9001);
    }

    #[tokio::test]
    async fn inter_frame_codecs_apply_backpressure_and_preserve_packet_order() {
        let (mut input, batches) = channel(VideoCodec::H265);
        for seq in 0..32 {
            input.send(packet(100, seq, false)).await.unwrap();
        }
        let send = input.send(packet(101, 32, true));
        tokio::pin!(send);
        tokio::select! {
            biased;
            _ = &mut send => panic!("a full inter-frame queue must backpressure"),
            _ = std::future::ready(()) => {}
        }
        assert_eq!(batches.try_recv().unwrap().first.sequence_number, 0);
        send.await.unwrap();
        for seq in 1..=32 {
            assert_eq!(batches.try_recv().unwrap().first.sequence_number, seq);
        }
    }
}
