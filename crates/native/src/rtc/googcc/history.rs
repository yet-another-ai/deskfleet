//! Correlate feedback by transport sequence. A newer RTCP datagram can
//! overtake an older one, so only TWCC's explicitly missing packets are loss.

use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};

use goog_cc::transport::{PacketResult, SentPacket, TransportPacketsFeedback};
use goog_cc::units::{DataSize, Timestamp};
use rtc::interceptor::Acknowledgement;

use super::Departure;

const HORIZON: Duration = Duration::from_secs(2);
const SEQUENCE_SPACE: i64 = 1 << 16;

#[derive(Default)]
struct ReceiverClock(Option<i64>);

impl ReceiverClock {
    fn unwrap(&mut self, arrival: Duration) -> Timestamp {
        // TWCC has a 24-bit reference in 64 ms ticks. Deltas can cross
        // either side of the wrap, including when feedback is reordered.
        const PERIOD: i64 = (1 << 24) * 64_000;
        let raw = arrival.as_micros() as i64;
        let previous = self.0.unwrap_or(raw);
        let delta = (raw - previous + PERIOD / 2).rem_euclid(PERIOD) - PERIOD / 2;
        let time = previous + delta;
        self.0 = Some(time);
        Timestamp::from_micros(time)
    }
}

struct Tracked {
    packet: SentPacket,
    repair: bool,
    cumulative_bytes: i64,
    reported_missing: bool,
}

struct ClockAnchor {
    observed: Timestamp,
    arrival: Timestamp,
    ambiguous: bool,
}

impl ClockAnchor {
    fn offset(&self) -> i64 {
        self.observed.us() - self.arrival.us()
    }
}

pub(super) struct History {
    epoch: Instant,
    clock: ReceiverClock,
    latest: Option<i64>,
    // Preserve send-time boundaries even once the packets in a burst are ACKed.
    departures: VecDeque<(Timestamp, i64)>,
    anchor: Option<ClockAnchor>,
    sent: BTreeMap<i64, Tracked>,
    sent_bytes: i64,
    accounted_bytes: i64,
    pending_loss: Vec<PacketResult>,
}

impl History {
    pub(super) fn new(epoch: Instant) -> Self {
        Self {
            epoch,
            clock: ReceiverClock::default(),
            latest: None,
            departures: VecDeque::new(),
            anchor: None,
            sent: BTreeMap::new(),
            sent_bytes: 0,
            accounted_bytes: 0,
            pending_loss: Vec::new(),
        }
    }

    pub(super) fn timestamp(&self, now: Instant) -> Timestamp {
        Timestamp::from_micros(now.saturating_duration_since(self.epoch).as_micros() as i64)
    }

    pub(super) fn send(&mut self, packet: Departure) -> SentPacket {
        let id = self.latest.map_or(i64::from(packet.seq), |last| {
            last + i64::from(packet.seq.wrapping_sub(last as u16))
        });
        self.latest = Some(id);
        self.sent_bytes += packet.bytes as i64;
        let sent = SentPacket {
            send_time: self.timestamp(packet.now),
            size: DataSize::from_bytes(packet.bytes as i64),
            pacing_info: packet.info,
            audio: packet.audio,
            sequence_number: id,
            data_in_flight: DataSize::from_bytes(self.sent_bytes - self.accounted_bytes),
            ..Default::default()
        };
        if self
            .departures
            .back()
            .is_none_or(|&(at, _)| at < sent.send_time)
        {
            self.departures.push_back((sent.send_time, id));
        }
        self.sent.insert(
            id,
            Tracked {
                packet: sent,
                repair: packet.repair,
                cumulative_bytes: self.sent_bytes,
                reported_missing: false,
            },
        );
        sent
    }

    pub(super) fn expire(&mut self, now: Instant) {
        let cutoff = self.timestamp(now).us() - HORIZON.as_micros() as i64;
        while let Some((&id, sent)) = self.sent.first_key_value()
            && sent.packet.send_time.us() < cutoff
        {
            self.accounted_bytes = self.accounted_bytes.max(sent.cumulative_bytes);
            self.sent.remove(&id);
        }
        self.pending_loss
            .retain(|p| p.sent_packet.send_time.us() >= cutoff);
        while self
            .departures
            .front()
            .is_some_and(|&(at, _)| at.us() < cutoff)
        {
            self.departures.pop_front();
        }
        if self.departures.is_empty() {
            self.anchor = None;
        }
    }

    // A TWCC report is a contiguous sequence range. Resolve its cycle once
    // so a missing status and the timed packet after it stay together even
    // if only the first part of that range has been sent again.
    fn report_base(&mut self, now: Timestamp, feedback: &[Acknowledgement]) -> Option<i64> {
        let latest = self.latest?;
        let &(_, oldest) = self.departures.front()?;
        let first = feedback.first()?.sequence_number;
        let last = feedback.last()?.sequence_number;
        let end = latest - i64::from((latest as u16).wrapping_sub(last));
        let mut base = end - i64::from(last.wrapping_sub(first));
        let overlaps = end - SEQUENCE_SPACE >= oldest;
        let timed = feedback
            .iter()
            .rev()
            .find_map(|ack| ack.arrival.map(|arrival| (ack.sequence_number, arrival)));
        let Some((seq, arrival)) = timed else {
            return (!overlaps).then_some(base);
        };
        // The receiver saw this packet before we saw its report. The
        // smallest recent difference bounds its local arrival time
        // without requiring synchronized clocks or a fixed RTCP delay.
        let current = ClockAnchor {
            observed: now,
            arrival: self.clock.unwrap(arrival),
            ambiguous: overlaps && self.anchor.is_none(),
        };
        let Some(previous) = &self.anchor else {
            self.anchor = Some(current);
            return (!overlaps).then_some(base);
        };
        if previous.ambiguous && current.arrival <= previous.arrival && overlaps {
            return None;
        }
        let sent_by = current.arrival.us() + previous.offset();
        // Age the estimate on the receiver clock. A delayed report can
        // arrive much later locally while describing the same burst.
        if current.offset() <= previous.offset()
            || (current.arrival - previous.arrival).us() >= HORIZON.as_micros() as i64
        {
            self.anchor = Some(current);
        }
        let index = self
            .departures
            .partition_point(|&(at, _)| at.us() <= sent_by);
        if let Some(&(_, after)) = self.departures.get(index) {
            while base + i64::from(seq.wrapping_sub(first)) >= after {
                base -= SEQUENCE_SPACE;
            }
        }
        Some(base)
    }

    pub(super) fn feedback(
        &mut self,
        now: Instant,
        feedback: Vec<Acknowledgement>,
    ) -> Option<(TransportPacketsFeedback, Duration)> {
        let feedback_time = self.timestamp(now);
        let first = feedback.first()?.sequence_number;
        let base = self.report_base(feedback_time, &feedback)?;
        let mut rtt = None;
        let mut packets = std::mem::take(&mut self.pending_loss);
        for ack in feedback {
            let id = base + i64::from(ack.sequence_number.wrapping_sub(first));
            let Some(tracked) = self.sent.get_mut(&id) else {
                continue;
            };
            // Advancing the feedback frontier releases bytes in flight even
            // when a whole earlier report went missing. Keep its timestamps
            // available for a late report without charging those bytes twice.
            self.accounted_bytes = self.accounted_bytes.max(tracked.cumulative_bytes);
            let sent_packet = tracked.packet;
            let receive_time = if ack.arrived {
                let Some(arrival) = ack.arrival else { continue };
                self.sent.remove(&id);
                let age = (feedback_time - sent_packet.send_time).us().max(0) as u64;
                rtt = Some(rtt.unwrap_or(age).min(age));
                self.clock.unwrap(arrival)
            } else {
                // Receivers can revise a missing status when a late packet
                // arrives. Report loss once and accept that later correction.
                if tracked.reported_missing {
                    continue;
                }
                tracked.reported_missing = true;
                // Same-SSRC repairs reuse the original RTP sequence number.
                // SRTP replay protection can discard a redundant copy before
                // TWCC sees it. Count every send, but only a received repair
                // supplies an unambiguous second delivery observation.
                if tracked.repair {
                    continue;
                }
                Timestamp::plus_infinity()
            };
            packets.push(PacketResult {
                sent_packet,
                receive_time,
                ..Default::default()
            });
        }
        // The controller needs one timed arrival to estimate RTT. Carry an
        // all-loss report into the next group, bounded by the history horizon.
        let Some(rtt) = rtt else {
            self.pending_loss = packets;
            return None;
        };
        packets
            .retain(|p| p.is_received() || self.sent.contains_key(&p.sent_packet.sequence_number));
        Some((
            TransportPacketsFeedback {
                feedback_time,
                packet_feedbacks: packets,
                data_in_flight: DataSize::from_bytes(self.sent_bytes - self.accounted_bytes),
                ..Default::default()
            },
            Duration::from_micros(rtt),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use goog_cc::transport::PacedPacketInfo;
    use rtc::rtcp::transport_feedbacks::cc_feedback_report::Ecn;

    fn packet(now: Instant, seq: u16) -> Departure {
        Departure {
            now,
            seq,
            audio: false,
            repair: false,
            bytes: 1200,
            info: PacedPacketInfo::default(),
        }
    }

    fn ack(seq: u16, micros: u64) -> Acknowledgement {
        Acknowledgement::received(seq, Some(Duration::from_micros(micros)), Ecn::NotEct)
    }

    #[test]
    fn delayed_loss_and_correction_stay_in_the_previous_cycle() {
        let start = Instant::now();
        let mut history = History::new(start);
        for seq in 0..=2 {
            history.send(packet(start, seq));
        }
        history
            .feedback(start + Duration::from_millis(70), vec![ack(2, 50_000)])
            .unwrap();
        let next = start + Duration::from_millis(1300);
        history.send(packet(next, u16::MAX));
        history.send(packet(next, 0));
        history.send(packet(next, 1));
        let now = next + Duration::from_millis(90);
        history.expire(now);
        // This report even advances the receiver clock after the gap.
        let (old, rtt) = history
            .feedback(now, vec![Acknowledgement::lost(0), ack(1, 60_000)])
            .unwrap();
        assert_eq!(rtt, now - start);
        assert_eq!(old.packet_feedbacks.len(), 2);
        assert_eq!(old.packet_feedbacks[0].sent_packet.sequence_number, 0);
        assert!(!old.packet_feedbacks[0].is_received());
        assert_eq!(old.packet_feedbacks[1].sent_packet.sequence_number, 1);
        assert_eq!(old.data_in_flight.bytes(), 3 * 1200);
        assert!(history.feedback(now, vec![ack(1, 60_000)]).is_none());

        let (current, rtt) = history
            .feedback(now, vec![ack(0, 1_340_000), ack(1, 1_341_000)])
            .unwrap();
        assert_eq!(rtt, now - next);
        assert_eq!(current.packet_feedbacks.len(), 2);
        assert_eq!(
            current.packet_feedbacks[0].sent_packet.sequence_number,
            65536
        );
        assert_eq!(current.data_in_flight.bytes(), 0);
        let (late, _) = history.feedback(now, vec![ack(0, 45_000)]).unwrap();
        assert_eq!(late.packet_feedbacks[0].sent_packet.sequence_number, 0);
        assert_eq!(late.data_in_flight.bytes(), 0);
    }

    #[test]
    fn an_ambiguous_report_cannot_release_or_mark_newer_packets_lost() {
        let start = Instant::now();
        let mut history = History::new(start);
        history.send(packet(start, 1));
        let next = start + Duration::from_millis(1300);
        history.send(packet(next, 0));
        history.send(packet(next, 1));
        assert!(
            history
                .feedback(next, vec![Acknowledgement::lost(1)])
                .is_none()
        );
        assert!(history.feedback(next, vec![ack(1, 40_000)]).is_none());
        assert!(history.feedback(next, vec![ack(1, 40_000)]).is_none());
        assert_eq!(history.accounted_bytes, 0);
        assert!(history.pending_loss.is_empty());
        let (report, _) = history
            .feedback(next + Duration::from_millis(90), vec![ack(1, 1_340_000)])
            .unwrap();
        assert_eq!(report.packet_feedbacks.len(), 1);
        assert_eq!(
            report.packet_feedbacks[0].sent_packet.sequence_number,
            65537
        );
    }

    #[test]
    fn overtaking_feedback_at_sequence_and_clock_wrap_preserves_the_probe() {
        let start = Instant::now();
        let mut history = History::new(start);
        let mut probe = packet(start, u16::MAX);
        probe.info = PacedPacketInfo::new(17, 5, 8400);
        history.send(probe);
        history.send(packet(start + Duration::from_millis(2), 0));
        history.send(packet(start + Duration::from_millis(4), 1));
        let now = start + Duration::from_millis(100);
        let (newer, rtt) = history.feedback(now, vec![ack(0, 1000)]).unwrap();
        assert_eq!(newer.packet_feedbacks.len(), 1);
        assert_eq!(newer.packet_feedbacks[0].sent_packet.sequence_number, 65536);
        assert_eq!(newer.data_in_flight.bytes(), 1200);
        assert_eq!(rtt, Duration::from_millis(98));

        let before_wrap = (1 << 24) * 64_000 - 1000;
        let (earlier, _) = history
            .feedback(now, vec![ack(u16::MAX, before_wrap)])
            .unwrap();
        assert_eq!(earlier.data_in_flight.bytes(), 1200);
        let late = earlier.packet_feedbacks[0];
        assert_eq!(late.sent_packet.pacing_info.probe_cluster_id, 17);
        assert_eq!(
            (newer.packet_feedbacks[0].receive_time - late.receive_time).us(),
            2000
        );
        assert!(history.feedback(now, vec![ack(0, 1000)]).is_none());
    }

    #[test]
    fn an_unobserved_duplicate_is_not_a_second_media_loss() {
        let start = Instant::now();
        let mut history = History::new(start);
        history.send(packet(start, 0));
        history.send(Departure {
            repair: true,
            ..packet(start, 1)
        });
        history.send(packet(start, 2));
        let now = start + Duration::from_millis(80);
        let (report, _) = history
            .feedback(
                now,
                vec![
                    Acknowledgement::lost(0),
                    Acknowledgement::lost(1),
                    ack(2, 5000),
                ],
            )
            .unwrap();
        assert_eq!(report.packet_feedbacks.len(), 2);
        assert_eq!(report.packet_feedbacks[0].sent_packet.sequence_number, 0);
        assert!(!report.packet_feedbacks[0].is_received());
        let (repair, _) = history.feedback(now, vec![ack(1, 6000)]).unwrap();
        assert!(repair.packet_feedbacks[0].is_received());
        assert_eq!(repair.data_in_flight.bytes(), 0);
    }

    #[test]
    fn missing_packets_can_arrive_late_and_untimed_feedback_cannot_supply_rtt() {
        let start = Instant::now();
        let mut history = History::new(start);
        for seq in 1..=4 {
            history.send(packet(start, seq));
        }
        let now = start + Duration::from_millis(90);
        let missing = Acknowledgement::lost(1);
        let untimed = Acknowledgement::received(2, None, Ecn::NotEct);
        assert!(history.feedback(now, vec![missing, untimed]).is_none());
        let (report, _) = history.feedback(now, vec![missing, ack(3, 2500)]).unwrap();
        assert_eq!(report.packet_feedbacks.len(), 2);
        assert!(!report.packet_feedbacks[0].is_received());
        let (late, _) = history.feedback(now, vec![ack(1, 3000)]).unwrap();
        assert_eq!(late.packet_feedbacks[0].sent_packet.sequence_number, 1);
        assert_eq!(late.data_in_flight.bytes(), 1200);
        history.expire(now + HORIZON);
        assert!(
            history
                .feedback(now + HORIZON, vec![ack(4, 5000)])
                .is_none()
        );
        assert_eq!(history.sent_bytes, history.accounted_bytes);
    }
}
