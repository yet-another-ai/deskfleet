//! Keep draining the RTP track while the GPU decodes an independent PyroWave
//! frame. Inter-frame codecs need every packet in order to retain references.

use async_channel::{Receiver, Sender};
use deskfleet_native::rtc::{ReceivedVideoPacket, VideoCodec};
use std::time::{Duration, Instant};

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

    /// Keep fragments in sequence order. In-order RTP only appends. A frame is
    /// bounded well below half of the sequence space, including across wrap.
    fn insert_packet(&mut self, packet: ReceivedVideoPacket) -> bool {
        let seq = packet.sequence_number;
        let last = self.rest.last().unwrap_or(&self.first).sequence_number;
        if (seq.wrapping_sub(last) as i16) > 0 {
            self.rest.push(packet);
            return true;
        }
        let first = self.first.sequence_number;
        if (seq.wrapping_sub(first) as i16) < 0 {
            self.rest
                .insert(0, std::mem::replace(&mut self.first, packet));
            return true;
        }
        if seq == first {
            return false;
        }
        match self
            .rest
            .binary_search_by_key(&seq.wrapping_sub(first), |p| {
                p.sequence_number.wrapping_sub(first)
            }) {
            Ok(_) => false,
            Err(index) => {
                self.rest.insert(index, packet);
                true
            }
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

    /// An idle last picture can still present surviving blocks after a loss.
    pub(super) fn flush_expired(
        &mut self,
        now: Instant,
    ) -> Result<(), async_channel::SendError<Batch>> {
        if let Some(frame) = &mut self.frame
            && frame.marker.is_some_and(|(_, at)| {
                now.saturating_duration_since(at) >= Duration::from_millis(10)
            })
        {
            frame.finish(&self.sender)?;
        }
        Ok(())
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
    expected_first: Option<u16>,
    marker: Option<(u16, Instant)>,
    bytes: usize,
}

impl PyroWaveFrame {
    fn push(
        &mut self,
        packet: ReceivedVideoPacket,
        sender: &Sender<Batch>,
    ) -> Result<(), async_channel::SendError<Batch>> {
        let timestamp = packet.timestamp;
        let seq = packet.sequence_number;
        let marker = packet.marker.then_some((seq, packet.received_at));
        if self.timestamp != Some(timestamp) {
            if self
                .timestamp
                .is_some_and(|previous| (timestamp.wrapping_sub(previous) as i32) <= 0)
            {
                return Ok(());
            }
            // A newer timestamp closes the reorder window for the previous frame.
            self.finish(sender)?;
            self.expected_first = self.marker.take().map(|(seq, _)| seq.wrapping_add(1));
            self.timestamp = Some(timestamp);
            self.bytes = packet.data.len();
            if self.bytes <= MAX_FRAME_BYTES {
                self.batch = Some(Batch::new(packet));
            }
        } else if let Some(batch) = &mut self.batch {
            let len = packet.data.len();
            if !batch.insert_packet(packet) {
                return Ok(());
            }
            self.bytes += len;
            if self.bytes > MAX_FRAME_BYTES || batch.rest.len() >= MAX_FRAME_PACKETS {
                self.batch = None;
            }
        }
        // Even a discarded oversized frame can establish the next frame's start.
        self.marker = self.marker.or(marker);
        if let Some(first) = self.expected_first
            && let Some((end, _)) = self.marker
            && let Some(batch) = &self.batch
            && batch.first.sequence_number == first
            && usize::from(end.wrapping_sub(first)) == batch.rest.len()
        {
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
                    .send(packet(
                        timestamp,
                        (timestamp as u16 - 1) * 400 + seq,
                        seq == 399,
                    ))
                    .await
                    .unwrap();
            }
        }
        let batch = batches.try_recv().unwrap();
        assert_eq!(
            (batch.first.timestamp, batch.first.sequence_number),
            (3, 800)
        );
        assert_eq!(batch.rest.len(), 399);
        assert!(
            batch
                .rest
                .iter()
                .enumerate()
                .all(|(i, p)| p.timestamp == 3 && usize::from(p.sequence_number) == 801 + i)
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
        // With the previous marker missing, only the next timestamp closes this frame.
        assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));
        input.send(packet(101, 5, false)).await.unwrap();
        let next = batches.try_recv().unwrap();
        assert_eq!(next.first.sequence_number, 3);
        assert_eq!(next.rest.len(), 1);
        assert_eq!(next.rest[0].sequence_number, 4);
    }

    #[tokio::test]
    async fn initial_marker_can_precede_the_header_and_another_packet_across_wrap() {
        let (mut input, batches) = channel(VideoCodec::PyroWave);
        let marker = packet(1, 0, true);
        let at = marker.received_at;
        input.send(marker).await.unwrap();
        input.send(packet(1, 65534, false)).await.unwrap();
        input.send(packet(1, 65535, false)).await.unwrap();
        assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));

        input.flush_expired(at + Duration::from_millis(10)).unwrap();
        let seqs: Vec<_> = batches
            .try_recv()
            .unwrap()
            .into_packets()
            .map(|p| p.sequence_number)
            .collect();
        assert_eq!(seqs, [65534, 65535, 0]);
        input.send(packet(2, 1, true)).await.unwrap();
        assert_eq!(batches.try_recv().unwrap().first.sequence_number, 1);
    }

    #[tokio::test]
    async fn early_marker_waits_for_missing_packets_across_sequence_wrap() {
        let (mut input, batches) = channel(VideoCodec::PyroWave);
        let marker = packet(1, 65533, true);
        let at = marker.received_at;
        input.send(marker).await.unwrap();
        input.flush_expired(at + Duration::from_millis(10)).unwrap();
        assert!(batches.try_recv().is_ok());

        // First, middle and penultimate packets can all follow the marker.
        for seq in [65535, 2, 1, 1, 0] {
            input.send(packet(2, seq, seq == 2)).await.unwrap();
            assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));
        }
        input.send(packet(2, 65534, false)).await.unwrap();
        let seqs: Vec<_> = batches
            .try_recv()
            .unwrap()
            .into_packets()
            .map(|p| p.sequence_number)
            .collect();
        assert_eq!(seqs, [65534, 65535, 0, 1, 2]);
        input.send(packet(2, 2, true)).await.unwrap();
        assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));
    }

    #[tokio::test]
    async fn idle_poll_flushes_an_incomplete_marked_frame_after_the_reorder_budget() {
        let (mut input, batches) = channel(VideoCodec::PyroWave);
        input.send(packet(1, 20, false)).await.unwrap();
        let marker = packet(1, 22, true);
        let at = marker.received_at;
        input.send(marker).await.unwrap();
        input.flush_expired(at).unwrap();
        assert!(matches!(batches.try_recv(), Err(TryRecvError::Empty)));
        input.flush_expired(at + Duration::from_millis(10)).unwrap();
        let batch = batches.try_recv().unwrap();
        assert_eq!(batch.first.sequence_number, 20);
        assert_eq!(batch.rest[0].sequence_number, 22);
        input.send(packet(2, 23, true)).await.unwrap();
        assert_eq!(batches.try_recv().unwrap().first.sequence_number, 23);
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
