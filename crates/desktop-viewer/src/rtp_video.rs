//! Bounded H.264, HEVC and AV1 RTP assembly for native platform decoders.

use bytes::Bytes;
use deskfleet_native::rtc::VideoCodec;
use rtc::rtp::codec::av1::Av1Depacketizer;
use rtc::rtp::packetizer::Depacketizer;
use std::collections::HashMap;
use std::time::{Duration, Instant};

#[path = "rtp_recovery.rs"]
mod recovery;

/// Snapshot of presentation demand for one decoder poll. Coalescing happens
/// after decoding references, before copying or uploading the output.
#[derive(Default)]
pub(crate) struct OutputDemand {
    pub(crate) pending: bool,
    pub(crate) skipped: u64,
    #[cfg(any(target_os = "windows", target_os = "android", target_env = "ohos"))]
    pub(crate) target: Option<std::sync::Arc<crate::GpuTarget>>,
}

const REORDER: Duration = Duration::from_millis(150);
const KEYFRAME_RETRY: Duration = Duration::from_secs(1);
const MAX_PACKETS: usize = 2048;
const MAX_REORDER_BYTES: usize = 4 * 1024 * 1024;
const MAX_PICTURE: usize = 8 * 1024 * 1024;

struct Packet {
    received: Instant,
    timestamp: u32,
    marker: bool,
    payload: Vec<u8>,
}

pub(crate) struct AccessUnit {
    pub bytes: Vec<u8>,
    pub timestamp: u32,
}

pub(crate) struct Assembler {
    codec: VideoCodec,
    payload_type: u8,
    ssrc: Option<u32>,
    next: Option<u16>,
    packets: HashMap<u16, Packet>,
    gap: Option<Instant>,
    restart: Option<u16>,
    reorder: Duration,
    queued_bytes: usize,
    timestamp: Option<u32>,
    bytes: Vec<u8>,
    fragment: bool,
    fragment_header: u8,
    fragment_start: usize,
    idr: bool,
    waiting: bool,
    next_keyframe_request: Option<Instant>,
    sps: Vec<u8>,
    pps: Vec<u8>,
    vps: Vec<u8>,
    fragment_second: u8,
    av1: Av1Depacketizer,
    av1_middle: Vec<u8>,
    av1_fragment_bytes: usize,
}

impl Assembler {
    #[cfg(test)]
    pub fn new(payload_type: u8) -> Self {
        Self::for_codec(payload_type, VideoCodec::H264)
    }

    pub fn for_codec(payload_type: u8, codec: VideoCodec) -> Self {
        Self {
            codec,
            payload_type,
            ssrc: None,
            next: None,
            packets: HashMap::new(),
            gap: None,
            restart: None,
            reorder: REORDER,
            queued_bytes: 0,
            timestamp: None,
            bytes: Vec::new(),
            fragment: false,
            fragment_header: 0,
            fragment_start: 0,
            idr: false,
            waiting: true,
            next_keyframe_request: None,
            sps: Vec::new(),
            pps: Vec::new(),
            vps: Vec::new(),
            fragment_second: 0,
            av1: Av1Depacketizer::new(),
            av1_middle: Vec::new(),
            av1_fragment_bytes: 0,
        }
    }

    /// Budget for network reordering and a retransmission round trip. Complete
    /// pictures still decode immediately; only a missing packet waits.
    pub fn set_reorder_window(&mut self, window: Duration) {
        self.reorder = window.clamp(Duration::from_millis(20), Duration::from_millis(500));
    }

    /// A full reorder window backpressures the producer until poll declares loss.
    pub fn push(&mut self, data: &[u8]) -> Result<bool, &'static str> {
        if data.len() < 12 || data[0] >> 6 != 2 || data[1] & 127 != self.payload_type {
            return Err("invalid video RTP header");
        }
        let seq = u16::from_be_bytes([data[2], data[3]]);
        let ssrc = u32::from_be_bytes(data[8..12].try_into().expect("fixed slice"));
        if self.ssrc.is_some_and(|old| old != ssrc) {
            return Err("video RTP SSRC changed");
        }
        self.ssrc = Some(ssrc);
        let next = *self.next.get_or_insert(seq);
        if seq.wrapping_sub(next) > i16::MAX as u16 || self.packets.contains_key(&seq) {
            return Ok(true); // Late/duplicate packets cannot damage a new picture.
        }
        if self.packets.len() >= MAX_PACKETS {
            return Ok(false);
        }
        let mut offset = 12 + usize::from(data[0] & 15) * 4;
        if data[0] & 16 != 0 {
            let extension = data
                .get(offset..offset + 4)
                .ok_or("truncated RTP extension")?;
            offset += 4 + usize::from(u16::from_be_bytes([extension[2], extension[3]])) * 4;
        }
        let padding = if data[0] & 32 != 0 {
            let count = usize::from(*data.last().ok_or("missing RTP padding")?);
            if count == 0 {
                return Err("invalid RTP padding");
            }
            count
        } else {
            0
        };
        let end = data
            .len()
            .checked_sub(padding)
            .ok_or("invalid RTP padding")?;
        let payload = data
            .get(offset..end)
            .filter(|bytes| !bytes.is_empty())
            .ok_or("empty RTP payload")?;
        if payload.len() > 65535 {
            return Err("oversized RTP payload");
        }
        if self.queued_bytes.saturating_add(payload.len()) > MAX_REORDER_BYTES {
            return Ok(false);
        }
        self.queued_bytes += payload.len();
        self.packets.insert(
            seq,
            Packet {
                received: Instant::now(),
                timestamp: u32::from_be_bytes(data[4..8].try_into().expect("fixed slice")),
                marker: data[1] & 128 != 0,
                payload: payload.to_vec(),
            },
        );
        if seq != next {
            self.consider_refresh(seq);
        }
        Ok(true)
    }

    pub fn take_request(&mut self) -> bool {
        self.take_request_at(Instant::now())
    }

    // A PLI can be lost even when no further RTP arrives. The decode worker
    // calls this during idle polls as well as after each incoming packet.
    fn take_request_at(&mut self, now: Instant) -> bool {
        if !self.waiting || self.next_keyframe_request.is_some_and(|retry| now < retry) {
            return false;
        }
        self.next_keyframe_request = Some(now + KEYFRAME_RETRY);
        true
    }

    fn lost(&mut self) {
        self.bytes.clear();
        self.timestamp = None;
        self.fragment = false;
        self.idr = false;
        self.waiting = true;
        self.av1 = Av1Depacketizer::new();
        self.av1_middle.clear();
        self.av1_fragment_bytes = 0;
    }

    pub fn poll(&mut self, now: Instant) -> Option<AccessUnit> {
        loop {
            let next = self.next?;
            let Some(packet) = self.packets.remove(&next) else {
                if self.packets.is_empty() {
                    self.gap = None;
                    return None;
                }
                if let Some(start) = self.restart.take() {
                    // Keep the verified refresh and any pictures following it.
                    // A late repair for the skipped prefix is now a duplicate.
                    self.packets.retain(|seq, packet| {
                        let keep = seq.wrapping_sub(next) >= start.wrapping_sub(next);
                        if !keep {
                            self.queued_bytes -= packet.payload.len();
                        }
                        keep
                    });
                    self.lost();
                    self.next = Some(start);
                    self.gap = None;
                    continue;
                }
                // Several holes in a burst overlap. Start each deadline at
                // the first queued evidence of that hole, even when polling
                // only reached it after waiting for an earlier sequence.
                let since = *self.gap.get_or_insert_with(|| {
                    self.packets
                        .values()
                        .map(|packet| packet.received)
                        .min()
                        .unwrap_or(now)
                        .min(now)
                });
                if now.duration_since(since) < self.reorder && self.packets.len() < MAX_PACKETS {
                    return None;
                }
                let nearest = *self
                    .packets
                    .keys()
                    .min_by_key(|seq| seq.wrapping_sub(next))?;
                self.lost();
                self.next = Some(nearest);
                self.gap = None;
                continue;
            };
            self.queued_bytes -= packet.payload.len();
            if self.restart == Some(next) {
                self.restart = None;
            }
            self.next = Some(next.wrapping_add(1));
            self.gap = None;
            if self
                .timestamp
                .is_some_and(|timestamp| timestamp != packet.timestamp)
            {
                self.lost();
            }
            self.timestamp = Some(packet.timestamp);
            if self.append(&packet.payload).is_err() || self.bytes.len() > MAX_PICTURE {
                self.lost();
                continue;
            }
            if !packet.marker {
                continue;
            }
            if self.fragment {
                self.lost();
                continue;
            }
            let bytes = std::mem::take(&mut self.bytes);
            let idr = std::mem::take(&mut self.idr);
            self.timestamp = None;
            if bytes.is_empty() || (self.waiting && !idr) {
                continue;
            }
            let bytes = if self.waiting {
                if self.codec != VideoCodec::Av1
                    && (self.sps.is_empty()
                        || self.pps.is_empty()
                        || (self.codec == VideoCodec::H265 && self.vps.is_empty()))
                {
                    continue;
                }
                self.waiting = false;
                self.next_keyframe_request = None;
                [
                    self.vps.as_slice(),
                    self.sps.as_slice(),
                    self.pps.as_slice(),
                    bytes.as_slice(),
                ]
                .concat()
            } else {
                bytes
            };
            return Some(AccessUnit {
                bytes,
                timestamp: packet.timestamp,
            });
        }
    }

    fn nal(&mut self, bytes: &[u8]) -> Result<(), ()> {
        let kind = bytes.first().ok_or(())? & 31;
        if !(1..=23).contains(&kind) || bytes[0] & 128 != 0 {
            return Err(());
        }
        self.idr |= kind == 5;
        let annex = [b"\0\0\0\x01".as_slice(), bytes].concat();
        match kind {
            7 => self.sps = annex.clone(),
            8 => self.pps = annex.clone(),
            _ => {}
        }
        self.bytes.extend_from_slice(&annex);
        Ok(())
    }

    fn append(&mut self, payload: &[u8]) -> Result<(), ()> {
        match self.codec {
            VideoCodec::H265 => return self.hevc(payload),
            VideoCodec::Av1 => return self.av1(payload),
            VideoCodec::PyroWave => return Err(()),
            VideoCodec::H264 => {}
        }
        if payload[0] & 128 != 0 {
            return Err(());
        }
        match payload[0] & 31 {
            1..=23 if !self.fragment => self.nal(payload),
            24 if !self.fragment => {
                let mut offset = 1;
                while offset < payload.len() {
                    let size = payload.get(offset..offset + 2).ok_or(())?;
                    let length = usize::from(u16::from_be_bytes([size[0], size[1]]));
                    offset += 2;
                    self.nal(payload.get(offset..offset + length).ok_or(())?)?;
                    offset += length;
                }
                Ok(())
            }
            28 if payload.len() > 2 => {
                let header = payload[1];
                let start = header & 128 != 0;
                let end = header & 64 != 0;
                if header & 32 != 0 || start && end || !(1..=23).contains(&(header & 31)) {
                    return Err(());
                }
                if start {
                    if self.fragment {
                        return Err(());
                    }
                    self.fragment = true;
                    self.fragment_header = (payload[0] & 224) | (header & 31);
                    self.fragment_start = self.bytes.len();
                    self.idr |= header & 31 == 5;
                    self.bytes
                        .extend_from_slice(&[0, 0, 0, 1, (payload[0] & 224) | (header & 31)]);
                } else if !self.fragment
                    || self.fragment_header != (payload[0] & 224) | (header & 31)
                {
                    return Err(());
                }
                self.bytes.extend_from_slice(&payload[2..]);
                if end {
                    self.fragment = false;
                    match header & 31 {
                        7 => self.sps = self.bytes[self.fragment_start..].to_vec(),
                        8 => self.pps = self.bytes[self.fragment_start..].to_vec(),
                        _ => {}
                    }
                }
                Ok(())
            }
            _ => Err(()),
        }
    }

    fn hevc_nal(&mut self, nal: &[u8]) -> Result<(), ()> {
        if nal.len() < 2 || nal[0] & 128 != 0 || nal[1] & 7 == 0 {
            return Err(());
        }
        let kind = (nal[0] >> 1) & 63;
        if kind >= 48 {
            return Err(());
        }
        self.idr |= (16..=21).contains(&kind);
        let annex = [b"\0\0\0\x01".as_slice(), nal].concat();
        match kind {
            32 => self.vps = annex.clone(),
            33 => self.sps = annex.clone(),
            34 => self.pps = annex.clone(),
            _ => {}
        }
        self.bytes.extend_from_slice(&annex);
        Ok(())
    }

    // RFC 7798, without DONL (not negotiated by DeskFleet).
    fn hevc(&mut self, payload: &[u8]) -> Result<(), ()> {
        if payload.len() < 2 || payload[0] & 128 != 0 || payload[1] & 7 == 0 {
            return Err(());
        }
        match (payload[0] >> 1) & 63 {
            0..=47 if !self.fragment => self.hevc_nal(payload),
            48 if !self.fragment => {
                let mut offset = 2;
                while offset < payload.len() {
                    let length = payload.get(offset..offset + 2).ok_or(())?;
                    let length = usize::from(u16::from_be_bytes([length[0], length[1]]));
                    offset += 2;
                    self.hevc_nal(payload.get(offset..offset + length).ok_or(())?)?;
                    offset += length;
                }
                Ok(())
            }
            49 if payload.len() > 3 => {
                let kind = payload[2] & 63;
                let start = payload[2] & 128 != 0;
                let end = payload[2] & 64 != 0;
                let header = (payload[0] & 129) | (kind << 1);
                if kind >= 48 || start && end {
                    return Err(());
                }
                if start {
                    if self.fragment {
                        return Err(());
                    }
                    self.fragment = true;
                    self.fragment_header = header;
                    self.fragment_second = payload[1];
                    self.fragment_start = self.bytes.len();
                    self.bytes
                        .extend_from_slice(&[0, 0, 0, 1, header, payload[1]]);
                } else if !self.fragment
                    || self.fragment_header != header
                    || self.fragment_second != payload[1]
                {
                    return Err(());
                }
                self.bytes.extend_from_slice(&payload[3..]);
                if end {
                    self.fragment = false;
                    self.idr |= (16..=21).contains(&kind);
                    match kind {
                        32 => self.vps = self.bytes[self.fragment_start..].to_vec(),
                        33 => self.sps = self.bytes[self.fragment_start..].to_vec(),
                        34 => self.pps = self.bytes[self.fragment_start..].to_vec(),
                        _ => {}
                    }
                }
                Ok(())
            }
            _ => Err(()),
        }
    }

    fn av1(&mut self, payload: &[u8]) -> Result<(), ()> {
        // Z must continue an existing OBU; Y keeps the last OBU fragmented.
        if payload.len() < 2 || payload[0] & 7 != 0 {
            return Err(());
        }
        let continuation = payload[0] & 128 != 0;
        let new_sequence = payload[0] & 8 != 0;
        if continuation != self.fragment || continuation && new_sequence {
            return Err(());
        }
        self.av1_fragment_bytes = self
            .av1_fragment_bytes
            .checked_add(payload.len())
            .ok_or(())?;
        if self.av1_fragment_bytes > MAX_PICTURE {
            return Err(());
        }
        // Our payloader splits a large OBU into single-element middle packets
        // (Z=1, Y=1, W=1). Each extends the same unfinished OBU. Feed their
        // concatenated body to rtc-rtp once: it copies its entire buffered OBU
        // each time it sees a continuation, which becomes quadratic on IDRs.
        const MIDDLE: u8 = 0b1101_0000;
        if payload[0] == MIDDLE {
            if self.av1_middle.is_empty() {
                self.av1_middle.push(MIDDLE);
            }
            self.av1_middle.extend_from_slice(&payload[1..]);
            return Ok(());
        }
        if !self.av1_middle.is_empty() {
            let middle = Bytes::from(std::mem::take(&mut self.av1_middle));
            self.av1.depacketize(&middle).map_err(|_| ())?;
        }
        let bytes = self
            .av1
            .depacketize(&Bytes::copy_from_slice(payload))
            .map_err(|_| ())?;
        self.bytes.extend_from_slice(&bytes);
        self.idr |= new_sequence;
        self.fragment = payload[0] & 64 != 0;
        if !self.fragment {
            self.av1_fragment_bytes = 0;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn packet(seq: u16, timestamp: u32, marker: bool, payload: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0x80, 96 | if marker { 128 } else { 0 }];
        bytes.extend(seq.to_be_bytes());
        bytes.extend(timestamp.to_be_bytes());
        bytes.extend(1_u32.to_be_bytes());
        bytes.extend(payload);
        bytes
    }
    fn primed() -> Assembler {
        let mut assembler = Assembler::new(96);
        assembler
            .push(&packet(
                65534,
                0,
                true,
                &[24, 0, 2, 0x67, 1, 0, 2, 0x68, 2, 0, 2, 0x65, 3],
            ))
            .unwrap();
        assert!(assembler.poll(Instant::now()).is_some());
        assembler.take_request();
        assembler
    }
    #[test]
    fn a_complete_refresh_overtakes_an_older_hole_and_late_repairs() {
        let mut a = primed();
        let now = Instant::now();
        // The last packet of the damaged picture establishes the next
        // boundary across sequence wrap. The IDR itself arrives out of order.
        let parameters = [24, 0, 2, 0x67, 4, 0, 2, 0x68, 5];
        for (seq, ts, marker, bytes) in [
            (0, 90, true, &[0x41, 1][..]),
            (1, 180, false, &parameters),
            (3, 180, true, &[28, 0x45, 7]),
            (4, 270, true, &[0x41, 8]),
        ] {
            a.push(&packet(seq, ts, marker, bytes)).unwrap();
            assert!(a.poll(now).is_none());
        }
        a.push(&packet(2, 180, false, &[28, 0x85, 6])).unwrap();
        let unit = a.poll(now).expect("complete IDR should end the wait");
        assert_eq!(unit.timestamp, 180);
        assert!(unit.bytes.ends_with(&[0, 0, 0, 1, 5, 6, 7]));
        a.push(&packet(65535, 90, false, &[0x41, 0])).unwrap();
        assert_eq!(a.poll(now).unwrap().timestamp, 270);
        assert_eq!(a.queued_bytes, 0);
        assert!(!a.take_request());
    }

    #[test]
    fn an_orphaned_fragment_cannot_suppress_the_last_good_output() {
        let mut a = primed();
        let mut demand = OutputDemand {
            pending: true,
            ..Default::default()
        };
        a.push(&packet(65535, 90, true, &[0x41, 1])).unwrap();
        a.push(&packet(0, 180, true, &[28, 0x41, 3])).unwrap();
        assert_eq!(a.poll(Instant::now()).unwrap().timestamp, 90);
        assert!(!demand.skip_readback(&a));
        assert!(a.poll(Instant::now()).is_none());
        assert!(a.take_request());
    }

    #[test]
    fn ambiguous_refresh_preserves_the_repair_and_parameter_cache() {
        let mut a = primed();
        let now = Instant::now();
        // Orphaned tail, IDR without a known start, then an inter picture.
        a.push(&packet(0, 90, true, &[0x65, 1])).unwrap();
        a.push(&packet(1, 180, false, &[0x67, 5])).unwrap();
        a.push(&packet(2, 180, true, &[28, 0x45, 6])).unwrap();
        a.push(&packet(3, 270, true, &[0x41, 7])).unwrap();
        assert!(a.poll(now).is_none());
        assert_eq!(a.sps, [0, 0, 0, 1, 0x67, 1]);
        assert!(!a.take_request());
        a.push(&packet(65535, 45, true, &[0x41, 2])).unwrap();
        assert_eq!(a.poll(now).unwrap().timestamp, 45);
    }

    #[test]
    fn reorder_fragment_and_wrap_sequence() {
        let mut a = primed();
        a.push(&packet(0, 90, true, &[28, 0x41, 3])).unwrap();
        assert!(a.poll(Instant::now()).is_none());
        a.push(&packet(65535, 90, false, &[28, 0x81, 2])).unwrap();
        let unit = a.poll(Instant::now()).unwrap();
        assert_eq!(unit.bytes, [0, 0, 0, 1, 1, 2, 3]);
        assert_eq!(unit.timestamp, 90);
        assert!(!a.take_request());
    }

    #[test]
    fn wan_retransmission_repairs_the_picture_without_a_keyframe_request() {
        let mut a = primed();
        a.set_reorder_window(Duration::from_millis(260));
        let now = Instant::now();
        a.push(&packet(0, 90, true, &[28, 0x41, 3])).unwrap();
        assert!(a.poll(now).is_none());
        // A packet recovered after one 120 ms round trip is still useful.
        assert!(a.poll(now + Duration::from_millis(140)).is_none());
        assert!(!a.take_request());
        a.push(&packet(65535, 90, false, &[28, 0x81, 2])).unwrap();
        assert_eq!(
            a.poll(now + Duration::from_millis(140)).unwrap().bytes,
            [0, 0, 0, 1, 1, 2, 3]
        );
        assert!(!a.take_request());
    }

    #[test]
    fn default_window_keeps_large_pictures_pending_beyond_the_old_packet_limit() {
        let mut a = primed();
        let now = Instant::now();
        for seq in 0..130 {
            a.push(&packet(seq, 90, seq == 129, &[0x41, 3])).unwrap();
        }
        assert!(a.poll(now).is_none());
        assert!(a.poll(now + Duration::from_millis(100)).is_none());
        assert!(!a.take_request());
        a.push(&packet(65535, 90, false, &[0x41, 2])).unwrap();
        assert!(a.poll(now + Duration::from_millis(100)).is_some());
        assert_eq!(a.queued_bytes, 0);
    }

    #[test]
    fn concurrent_holes_share_their_wait_instead_of_stalling_each_sequence() {
        let mut a = primed();
        for seq in (0..40).step_by(2) {
            a.push(&packet(seq, 90, true, &[0x41, 3])).unwrap();
        }
        a.push(&packet(40, 180, true, &[0x65, 4])).unwrap();
        let start = Instant::now();
        assert!(a.poll(start).is_none());
        assert_eq!(a.poll(start + REORDER).unwrap().timestamp, 180);
        assert!(!a.take_request());
    }

    #[test]
    fn recovery_wait_and_memory_stay_bounded() {
        let mut a = primed();
        a.set_reorder_window(Duration::from_secs(60));
        let now = Instant::now();
        a.push(&packet(0, 90, true, &[0x41, 3])).unwrap();
        assert!(a.poll(now).is_none());
        assert!(a.poll(now + Duration::from_millis(499)).is_none());
        assert!(!a.take_request());
        assert!(a.poll(now + Duration::from_millis(500)).is_none());
        assert!(a.take_request());

        let mut a = primed();
        let payload = vec![1; 65_535];
        let mut accepted = 0;
        while a.push(&packet(accepted, 90, false, &payload)).unwrap() {
            accepted += 1;
        }
        assert!(usize::from(accepted) < MAX_PACKETS);
        assert!(a.queued_bytes <= MAX_REORDER_BYTES);
    }
    #[test]
    fn loss_waits_for_idr_with_cached_parameter_sets() {
        let mut a = primed();
        let now = Instant::now();
        a.push(&packet(0, 90, true, &[0x41, 3])).unwrap();
        assert!(a.poll(now).is_none());
        assert!(a.poll(now + REORDER).is_none());
        assert!(a.take_request());
        a.push(&packet(1, 180, true, &[0x65, 4])).unwrap();
        let unit = a.poll(now + REORDER).unwrap();
        assert_eq!(
            unit.bytes,
            [
                0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 2, 0, 0, 0, 1, 0x65, 4
            ]
        );
    }

    #[test]
    fn av1_retries_lost_keyframe_requests_while_idle_until_recovery() {
        use bytes::Bytes;
        use rtc::rtp::{codec::av1::Av1Payloader, packetizer::Payloader};

        let fixture = Bytes::from_static(include_bytes!(
            "../../native/examples/fixtures/red-64x64.av1"
        ));
        let keyframe = Av1Payloader::default().payload(1200, &fixture).unwrap();
        assert_eq!(keyframe.len(), 1);
        let mut a = Assembler::for_codec(96, VideoCodec::Av1);
        let now = Instant::now();
        a.push(&packet(0, 0, true, &keyframe[0])).unwrap();
        assert!(a.poll(now).is_some());
        assert!(!a.take_request_at(now));

        // Lose the first fragment of a picture, then lose the resulting PLI.
        a.push(&packet(2, 90, true, &[0x90, 1])).unwrap();
        assert!(a.poll(now).is_none());
        let lost = now + REORDER;
        assert!(a.poll(lost).is_none());
        assert!(a.take_request_at(lost));
        // More damage and interframes must not trigger a keyframe storm.
        for (seq, payload) in [(3, &[0x90, 1][..]), (4, &[0x10, 0x30, 1][..])] {
            a.push(&packet(seq, u32::from(seq) * 90, true, payload))
                .unwrap();
            assert!(a.poll(lost).is_none());
            assert!(!a.take_request_at(lost));
        }
        // No more incoming packets are needed to trigger the next request.
        assert!(!a.take_request_at(lost + KEYFRAME_RETRY / 2));
        let retry = lost + KEYFRAME_RETRY;
        assert!(a.take_request_at(retry));
        assert!(!a.take_request_at(retry));

        a.push(&packet(5, 450, true, &keyframe[0])).unwrap();
        assert!(a.poll(retry).is_some());
        assert!(!a.take_request_at(retry + KEYFRAME_RETRY));
        a.push(&packet(6, 540, true, &[0x90, 1])).unwrap();
        assert!(a.poll(retry + KEYFRAME_RETRY).is_none());
        assert!(a.take_request_at(retry + KEYFRAME_RETRY));
    }
    #[test]
    fn malformed_fragment_requests_refresh() {
        let mut a = primed();
        a.push(&packet(65535, 90, true, &[28, 0x41, 3])).unwrap();
        assert!(a.poll(Instant::now()).is_none());
        assert!(a.take_request());
        assert!(a.push(&[0; 12]).is_err());
    }

    #[test]
    fn mismatched_fragment_type_never_emits_a_picture() {
        let mut a = primed();
        a.push(&packet(65535, 90, false, &[28, 0x81, 2])).unwrap();
        a.push(&packet(0, 90, true, &[28, 0x45, 3])).unwrap();
        assert!(a.poll(Instant::now()).is_none());
        assert!(a.take_request());
    }

    #[test]
    fn full_reorder_window_backpressures_then_recovers_after_loss() {
        let mut a = primed();
        for seq in 0..MAX_PACKETS as u16 {
            assert!(a.push(&packet(seq, 90, true, &[0x41, 3])).unwrap());
        }
        assert!(
            !a.push(&packet(MAX_PACKETS as u16, 90, true, &[0x41, 3]))
                .unwrap()
        );
        assert!(a.poll(Instant::now()).is_none());
        assert!(a.take_request());
        assert!(
            a.push(&packet(MAX_PACKETS as u16, 180, true, &[0x65, 4]))
                .unwrap()
        );
        assert!(a.poll(Instant::now()).is_some());
    }
}
