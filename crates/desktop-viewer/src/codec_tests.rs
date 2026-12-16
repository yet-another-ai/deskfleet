use crate::queue::FrameQueue;
use crate::rtp_video::Assembler;
use crate::rtp_video::OutputDemand;
use bytes::Bytes;
use deskfleet_native::rtc::VideoCodec;
use rtc::rtp::{codec::av1::Av1Payloader, packetizer::Payloader};
use std::time::{Duration, Instant};

fn packet(sequence: u16, timestamp: u32, marker: bool, payload: &[u8]) -> Vec<u8> {
    let mut data = vec![0x80, 96 | if marker { 128 } else { 0 }];
    data.extend(sequence.to_be_bytes());
    data.extend(timestamp.to_be_bytes());
    data.extend(1_u32.to_be_bytes());
    data.extend(payload);
    data
}

#[test]
fn a_repaired_chain_follows_refresh_demand_and_keeps_its_idle_tail() {
    let mut a = Assembler::new(96);
    let mut queue = FrameQueue::default();
    let mut demand = OutputDemand::default();
    let now = Instant::now();
    let idr = [24, 0, 2, 0x67, 1, 0, 2, 0x68, 2, 0, 2, 0x65, 3];
    a.push(&packet(0, 0, true, &idr)).unwrap();
    assert_eq!(a.poll(now).unwrap().timestamp, 0);

    // Six 60 Hz pictures accumulate behind sequence 1. The repair reaches
    // the decoder after 95 ms, before the adaptive deadline.
    for seq in 2..=6 {
        a.push(&packet(seq, u32::from(seq) * 1500, true, &[0x41, 1]))
            .unwrap();
        assert!(a.poll(now).is_none());
    }
    a.push(&packet(1, 1500, true, &[0x41, 1])).unwrap();
    let repaired = now + Duration::from_millis(95);
    for i in 1..=6 {
        let unit = a.poll(repaired).unwrap();
        assert_eq!(unit.timestamp, i * 1500);
        if i == 4 {
            assert_eq!(queue.pop(), Some(1500));
        }
        demand.pending = !queue.is_empty();
        if !demand.skip_readback(&a) {
            queue.push(unit.timestamp);
        }
    }
    assert_eq!(demand.skipped, 3);
    assert_eq!(queue.dropped, 0);
    assert_eq!(queue.pop(), Some(6000));
    assert_eq!(queue.pop(), Some(9000));
    assert!(queue.is_empty());
    assert!(!a.take_request());
}

#[test]
fn hevc_refresh_waits_for_the_boundary_and_all_parameter_sets() {
    let mut a = Assembler::for_codec(96, VideoCodec::H265);
    let now = Instant::now();
    let parameters = [96, 1, 0, 3, 64, 1, 10, 0, 3, 66, 1, 11, 0, 3, 68, 1, 12];
    a.push(&packet(0, 0, false, &parameters)).unwrap();
    assert!(a.poll(now).is_none());
    a.push(&packet(3, 180, false, &parameters)).unwrap();
    a.push(&packet(4, 180, true, &[38, 1, 13])).unwrap();
    assert!(a.poll(now).is_none());
    // Even though the complete IRAP arrived first, its start was ambiguous
    // until the preceding picture's marker arrived.
    a.push(&packet(2, 90, true, &[2, 1, 4])).unwrap();
    assert_eq!(a.poll(now).unwrap().timestamp, 180);
    assert!(!a.take_request());
}

#[test]
fn av1_restart_requires_a_shown_key_frame_beyond_the_n_bit() {
    let fixture = include_bytes!("../../native/examples/fixtures/red-64x64.av1");
    for key in [false, true] {
        let mut picture = fixture.to_vec();
        if !key {
            let offset = picture
                .windows(3)
                .position(|v| v == [0x32, 0x19, 0x10])
                .unwrap();
            picture[offset + 2] |= 0x20; // Change frame_type to INTER_FRAME.
        }
        let parts = Av1Payloader::default()
            .payload(8, &Bytes::from(picture))
            .unwrap();
        let mut a = Assembler::for_codec(96, VideoCodec::Av1);
        let now = Instant::now();
        a.push(&packet(0, 0, false, &[0x10, 0x30, 1])).unwrap();
        a.push(&packet(2, 90, true, &[0x10, 0x30, 2])).unwrap();
        assert!(a.poll(now).is_none());
        for (i, payload) in parts.iter().enumerate() {
            a.push(&packet(i as u16 + 3, 180, i + 1 == parts.len(), payload))
                .unwrap();
        }
        assert_eq!(a.poll(now).map(|u| u.timestamp), key.then_some(180));
    }
}

#[test]
fn hevc_reassembles_aggregation_fragmentation_reordering_and_loss() {
    let mut a = Assembler::for_codec(96, VideoCodec::H265);
    let parameters = [96, 1, 0, 3, 64, 1, 10, 0, 3, 66, 1, 11, 0, 3, 68, 1, 12];
    a.push(&packet(65534, 90, false, &parameters)).unwrap();
    assert!(a.poll(Instant::now()).is_none());
    a.push(&packet(0, 90, true, &[98, 1, 0x40 | 19, 14]))
        .unwrap();
    assert!(a.poll(Instant::now()).is_none());
    a.push(&packet(65535, 90, false, &[98, 1, 0x80 | 19, 13]))
        .unwrap();
    let unit = a.poll(Instant::now()).unwrap();
    assert!(unit.bytes.ends_with(&[0, 0, 0, 1, 38, 1, 13, 14]));
    a.take_request();
    // Lose one FU packet, then receive an inter-picture. It must be discarded.
    a.push(&packet(1, 180, false, &[98, 1, 0x80 | 1, 1]))
        .unwrap();
    a.poll(Instant::now());
    a.push(&packet(3, 180, true, &[98, 1, 0x40 | 1, 3]))
        .unwrap();
    let now = Instant::now();
    assert!(a.poll(now).is_none());
    assert!(a.poll(now + Duration::from_millis(151)).is_none());
    assert!(a.take_request());
    a.push(&packet(4, 270, true, &[2, 1, 5])).unwrap();
    assert!(a.poll(Instant::now()).is_none());
    a.push(&packet(5, 360, true, &[38, 1, 6])).unwrap();
    let recovered = a.poll(Instant::now()).unwrap();
    assert!(recovered.bytes.starts_with(&[0, 0, 0, 1, 64, 1]));
}

#[test]
fn av1_fragmented_fixture_survives_reordering_and_requests_refresh_after_loss() {
    let fixture = Bytes::from_static(include_bytes!(
        "../../native/examples/fixtures/red-64x64.av1"
    ));
    let payloads = Av1Payloader::default().payload(8, &fixture).unwrap();
    assert!(payloads.len() > 3);
    let mut a = Assembler::for_codec(96, VideoCodec::Av1);
    let mut unit = None;
    for index in std::iter::once(0).chain((1..payloads.len()).rev()) {
        a.push(&packet(
            index as u16,
            90,
            index + 1 == payloads.len(),
            &payloads[index],
        ))
        .unwrap();
        unit = a.poll(Instant::now()).or(unit);
    }
    let unit = unit.expect("complete AV1 temporal unit");
    let config = crate::av1_config::sequence(&unit.bytes).unwrap().unwrap();
    assert_eq!((config.width, config.height), (64, 64));
    a.take_request();
    // A continuation without its first fragment cannot produce a picture.
    a.push(&packet(payloads.len() as u16, 180, true, &[0x90, 1, 2]))
        .unwrap();
    assert!(a.poll(Instant::now()).is_none());
    assert!(a.take_request());
}

#[test]
fn av1_continuations_preserve_adjacent_obus_and_discard_partial_pictures() {
    let mut assembler = Assembler::for_codec(96, VideoCodec::Av1);
    let now = Instant::now();
    // Sequence header and start of a frame in the same packet (W=2, N, Y).
    let first = [0x68, 2, 0x08, 0xaa, 0x30, 1];
    let packets: &[&[u8]] = &[
        &first,
        &[0xd0, 2, 3],
        &[0xd0, 4],
        // Complete the frame and carry a second complete OBU (Z, W=2).
        &[0xa0, 2, 5, 6, 0x28, 7],
    ];
    for (index, bytes) in packets.iter().enumerate() {
        assembler
            .push(&packet(index as u16, 0, index == 3, bytes))
            .unwrap();
    }
    assert_eq!(
        assembler.poll(now).unwrap().bytes,
        [0x0a, 1, 0xaa, 0x32, 6, 1, 2, 3, 4, 5, 6, 0x2a, 1, 7]
    );

    // Lose the tail after buffering middle fragments. No bytes from that OBU
    // may appear in the next coded sequence.
    assembler.push(&packet(4, 90, false, &first)).unwrap();
    assembler.push(&packet(5, 90, false, &[0xd0, 99])).unwrap();
    let fresh = [0x28, 2, 0x08, 0xbb, 0x30, 8];
    assembler.push(&packet(7, 180, true, &fresh)).unwrap();
    assert!(assembler.poll(now).is_none());
    assert_eq!(
        assembler
            .poll(now + Duration::from_millis(151))
            .unwrap()
            .bytes,
        [0x0a, 1, 0xbb, 0x32, 1, 8]
    );
}
