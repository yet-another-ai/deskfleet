//! Recovery while the normal in-order reader is blocked on a missing packet.

use super::{Assembler, OutputDemand, VideoCodec};

impl Assembler {
    /// Only recheck a picture when an insertion could have closed it. Neither
    /// polling an idle gap nor receiving a long in-order FU walks the backlog.
    pub(super) fn consider_refresh(&mut self, seq: u16) {
        let marker = self.packets[&seq].marker;
        let after = seq.wrapping_add(1);
        if !marker && !self.packets.contains_key(&after) {
            return;
        }
        if let Some(start) = self.refresh_start(seq) {
            self.restart = Some(start);
        }
        // A late marker can also establish the start of the following picture.
        if marker && let Some(start) = self.refresh_start(after) {
            self.restart = Some(start);
        }
    }

    fn refresh_start(&self, seq: u16) -> Option<u16> {
        let timestamp = self.packets.get(&seq)?.timestamp;
        let mut start = seq;
        loop {
            let prev = start.wrapping_sub(1);
            let packet = self.packets.get(&prev)?;
            if packet.marker {
                if packet.timestamp == timestamp {
                    return None;
                }
                break;
            }
            if packet.timestamp != timestamp {
                return None;
            }
            start = prev;
        }
        // The preceding marker and an uninterrupted run through this marker
        // prove both boundaries, including on multi-slice and reordered IDRs.
        let end = self.picture_end(start)?;
        let first = &self.packets[&start].payload;
        // Avoid copying delta pictures while a remote repair is in flight.
        match self.codec {
            VideoCodec::H264 if matches!(first[0] & 31, 1..=4) => return None,
            VideoCodec::H264 if first[0] & 31 == 28 && first.get(1).is_some_and(|h| h & 31 < 5) => {
                return None;
            }
            VideoCodec::H265 if (first[0] >> 1) & 63 < 16 => return None,
            VideoCodec::Av1 if first[0] & 8 == 0 => return None,
            _ => {}
        }
        // Use the real depacketizers with isolated parameter and fragment
        // state. A failed probe must leave the pending repair intact.
        let mut picture = Self::for_codec(self.payload_type, self.codec);
        for offset in 0..=end.wrapping_sub(start) {
            picture
                .append(&self.packets[&start.wrapping_add(offset)].payload)
                .ok()?;
        }
        if picture.fragment || !picture.idr || picture.bytes.len() > super::MAX_PICTURE {
            return None;
        }
        let independent = match self.codec {
            VideoCodec::H264 | VideoCodec::H265 => {
                !picture.sps.is_empty()
                    && !picture.pps.is_empty()
                    && (self.codec == VideoCodec::H264 || !picture.vps.is_empty())
            }
            VideoCodec::Av1 => crate::av1_obu::is_refresh(&picture.bytes),
            VideoCodec::PyroWave => false,
        };
        independent.then_some(start)
    }

    fn picture_end(&self, mut seq: u16) -> Option<u16> {
        let timestamp = self.packets.get(&seq)?.timestamp;
        loop {
            let packet = self.packets.get(&seq)?;
            if packet.timestamp != timestamp {
                return None;
            }
            if packet.marker {
                return Some(seq);
            }
            seq = seq.wrapping_add(1);
        }
    }
}

impl OutputDemand {
    /// Reference pictures still reach the codec. Save a readback only when
    /// the renderer already has a candidate and the next picture is buffered
    /// through its marker. Always publish the tail, even on an idle desktop.
    pub(crate) fn skip_readback(&mut self, assembler: &Assembler) -> bool {
        if self.pending
            && !assembler.waiting
            && assembler.timestamp.is_none()
            && assembler
                .next
                .and_then(|seq| assembler.picture_end(seq))
                .is_some()
        {
            self.skipped += 1;
            return true;
        }
        false
    }
}
