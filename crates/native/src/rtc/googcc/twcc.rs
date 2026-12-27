//! Expand the parsed RTCP report for DeskFleet's send history. The RTC core's
//! own feedback converter is private to its congestion controller.

use std::time::Duration;

use rtc::rtcp::transport_feedbacks::transport_layer_cc::{
    PacketStatusChunk, SymbolTypeTcc, TransportLayerCc,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Acknowledgement {
    pub(super) sequence_number: u16,
    pub(super) arrived: bool,
    pub(super) arrival: Option<Duration>,
}

impl Acknowledgement {
    pub(super) fn lost(sequence_number: u16) -> Self {
        Self {
            sequence_number,
            arrived: false,
            arrival: None,
        }
    }

    pub(super) fn received(sequence_number: u16, arrival: Option<Duration>) -> Self {
        Self {
            sequence_number,
            arrived: true,
            arrival,
        }
    }
}

pub(super) fn acknowledgements(report: &TransportLayerCc) -> Vec<Acknowledgement> {
    use SymbolTypeTcc::*;

    let count = usize::from(report.packet_status_count);
    let mut acks = Vec::with_capacity(count);
    let mut sequence = report.base_sequence_number;
    // TWCC counts 64 ms ticks. rtc-rtcp expands signed deltas to microseconds.
    let mut micros = u64::from(report.reference_time) * 64_000;
    let mut deltas = report.recv_deltas.iter();
    for chunk in &report.packet_chunks {
        // The final status vector can have trailing unused symbols.
        let remaining = count - acks.len();
        if remaining == 0 {
            break;
        }
        let mut push = |symbol| {
            let ack = match symbol {
                PacketNotReceived => Acknowledgement::lost(sequence),
                PacketReceivedSmallDelta | PacketReceivedLargeDelta => {
                    let arrival = deltas.next().map(|delta| {
                        micros = micros.saturating_add_signed(delta.delta);
                        Duration::from_micros(micros)
                    });
                    Acknowledgement::received(sequence, arrival)
                }
                // An untimed arrival must never count as a loss.
                _ => Acknowledgement::received(sequence, None),
            };
            acks.push(ack);
            sequence = sequence.wrapping_add(1);
        };
        match chunk {
            PacketStatusChunk::RunLengthChunk(run) => {
                for _ in 0..remaining.min(usize::from(run.run_length)) {
                    push(run.packet_status_symbol);
                }
            }
            PacketStatusChunk::StatusVectorChunk(vector) => {
                for &symbol in vector.symbol_list.iter().take(remaining) {
                    push(symbol);
                }
            }
            _ => break,
        }
    }
    acks
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc::rtcp::transport_feedbacks::transport_layer_cc::{
        RecvDelta, RunLengthChunk, StatusVectorChunk,
    };

    #[test]
    fn feedback_keeps_signed_timing_and_sequence_wrap_and_ignores_padding() {
        use SymbolTypeTcc::*;
        let report = TransportLayerCc::default()
            .with_base_sequence_number(65533)
            .with_reference_time(1)
            .with_packet_status_count(5)
            .with_packet_chunks(vec![
                PacketStatusChunk::RunLengthChunk(
                    RunLengthChunk::default()
                        .with_packet_status_symbol(PacketNotReceived)
                        .with_run_length(2),
                ),
                PacketStatusChunk::StatusVectorChunk(
                    StatusVectorChunk::default().with_symbol_list(vec![
                        PacketReceivedSmallDelta,
                        PacketReceivedWithoutDelta,
                        PacketReceivedLargeDelta,
                        PacketNotReceived,
                    ]),
                ),
            ])
            .with_recv_deltas(vec![
                RecvDelta::default().with_delta(250),
                RecvDelta::default().with_delta(-500),
            ]);

        assert_eq!(
            acknowledgements(&report),
            [
                Acknowledgement::lost(65533),
                Acknowledgement::lost(65534),
                Acknowledgement::received(65535, Some(Duration::from_micros(64_250))),
                Acknowledgement::received(0, None),
                Acknowledgement::received(1, Some(Duration::from_micros(63_750))),
            ]
        );
    }
}
