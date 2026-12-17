use super::*;
use goog_cc::units::{DataRate, TimeDelta};
use rtc::interceptor::{AttributedPacket, RTPHeaderExtension, TwccSenderBuilder};
use rtc::rtp::packet::Packet as RtpPacket;
use rtc::shared::TransportContext;

fn packet(now: Instant, sequence: u16) -> TaggedPacket {
    TaggedPacket {
        now,
        transport: TransportContext::default(),
        message: AttributedPacket::new(Packet::Rtp(RtpPacket {
            header: Header {
                version: 2,
                ssrc: 1,
                sequence_number: sequence,
                ..Default::default()
            },
            payload: vec![0; 1188].into(),
        })),
    }
}

#[test]
fn receipt_waits_for_final_packet_departure_and_preserves_release_time() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(100_000.0);
    let mut receipt = handle.prepare_sample(1, 9);
    for sequence in 0..10 {
        pacer.handle_write(packet(now, sequence)).unwrap();
    }
    assert!(handle.is_congested());
    pacer.handle_timeout(now).unwrap();
    assert!(pacer.poll_write().is_some());
    assert!(pacer.poll_write().is_none());
    assert!(matches!(
        receipt.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    let mut departed = 1;
    while let Some(deadline) = pacer.poll_timeout() {
        pacer
            .handle_timeout(deadline + Duration::from_nanos(1))
            .unwrap();
        while let Some(message) = pacer.poll_write() {
            assert!(message.now >= deadline);
            departed += 1;
        }
    }
    assert_eq!(departed, 10);
    assert_eq!(receipt.try_recv(), Ok(()));
    assert!(!handle.is_congested());
}

#[test]
fn a_coarse_timer_does_not_cap_eight_megabits_at_four_packets_per_wake() {
    let start = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(8_000_000.0);
    for seq in 0..1_000 {
        pacer.handle_write(packet(start, seq)).unwrap();
    }
    let mut bytes = 0;
    for tick in 0..64 {
        let now = start + Duration::from_micros(15_625 * tick);
        pacer.handle_timeout(now).unwrap();
        while let Some(message) = pacer.poll_write() {
            assert_eq!(message.now, now);
            bytes += 1200;
        }
    }
    // Allow one partially elapsed 40 ms burst at either end of the trace.
    assert!((960_000..=1_042_000).contains(&bytes), "{bytes}");
}

#[test]
fn a_rate_cut_caps_debt_and_recovery_reprices_the_existing_queue() {
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(8_000_000.0);
    for seq in 0..100 {
        pacer.handle_write(packet(now, seq)).unwrap();
    }
    pacer.handle_timeout(now).unwrap();
    assert_eq!(std::iter::from_fn(|| pacer.poll_write()).count(), 34);

    pacer.debt.set_rate(now, 100_000.0);
    assert_eq!(pacer.poll_timeout(), Some(now + MAX_DEBT));
    let recovery = now + Duration::from_millis(200);
    pacer.handle_timeout(recovery).unwrap();
    assert!(pacer.poll_write().is_none());
    pacer.debt.set_rate(recovery, 2_000_000.0);
    // 3,750 bytes remain after 200 ms at the lower rate. The new
    // 10,000-byte burst can therefore admit six packets, not nine.
    assert_eq!(pacer.poll_timeout(), Some(recovery));
    pacer.handle_timeout(recovery).unwrap();
    assert_eq!(std::iter::from_fn(|| pacer.poll_write()).count(), 6);
}

#[test]
fn idle_time_cannot_fund_a_second_burst() {
    let start = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(8_000_000.0);
    pacer.handle_write(packet(start, 0)).unwrap();
    pacer.handle_timeout(start).unwrap();
    assert!(pacer.poll_write().is_some());
    let now = start + Duration::from_secs(5);
    for seq in 1..100 {
        pacer.handle_write(packet(now, seq)).unwrap();
    }
    pacer.handle_timeout(now).unwrap();
    assert_eq!(std::iter::from_fn(|| pacer.poll_write()).count(), 34);
    assert!(pacer.poll_timeout().unwrap() > now);
}

fn cluster() -> ProbeClusterConfig {
    ProbeClusterConfig {
        id: 17,
        target_data_rate: DataRate::from_bits_per_sec(9_600_000),
        target_duration: TimeDelta::from_millis(10),
        min_probe_delta: TimeDelta::from_millis(2),
        target_probe_count: 5,
        ..Default::default()
    }
}

fn wide_twcc_stream(ssrc: u32, mime: &str) -> StreamInfo {
    StreamInfo {
        ssrc,
        mime_type: mime.to_owned(),
        rtp_header_extensions: vec![RTPHeaderExtension {
            uri: rtc::sdp::extmap::TRANSPORT_CC_URI.to_owned(),
            id: 20,
        }],
        ..Default::default()
    }
}

#[test]
fn high_twcc_id_survives_padding_and_preserves_mid() {
    use rtc::shared::marshal::{Marshal, Unmarshal};
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(1_500_000.0);
    let mut writer = TwccSenderBuilder::new().build();
    let stream = wide_twcc_stream(1, "video/H264");
    pacer.bind_local_stream(&stream);
    writer.bind_local_stream(&stream);
    pacer.request_probes(now, [cluster()]);
    for seq in 0..10 {
        let mut message = packet(now, seq);
        let Packet::Rtp(rtp) = &mut message.message.packet else {
            unreachable!()
        };
        rtp.payload.truncate(228);
        if seq == 1 {
            rtp.header
                .set_extension(3, bytes::Bytes::from_static(b"mid"))
                .unwrap();
        }
        pacer.handle_write(message).unwrap();
    }
    pacer.handle_timeout(now).unwrap();
    for seq in 0..2_u16 {
        writer.handle_write(pacer.poll_write().unwrap()).unwrap();
        let Packet::Rtp(rtp) = writer.poll_write().unwrap().message.packet else {
            unreachable!()
        };
        let mut wire = rtp.marshal().unwrap().freeze();
        assert_eq!(wire.len(), 1200);
        let parsed = RtpPacket::unmarshal(&mut wire).unwrap();
        assert_eq!(parsed.header.extension_profile, EXTENSION_PROFILE_TWO_BYTE);
        assert_eq!(
            parsed.header.get_extension(20).unwrap().as_ref(),
            seq.to_be_bytes()
        );
        if seq == 1 {
            assert_eq!(parsed.header.get_extension(3).unwrap().as_ref(), b"mid");
        }
        assert_eq!(parsed.payload.len(), 228);
    }
}

#[test]
fn audio_feedback_alone_cannot_trigger_a_video_probe() {
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(1_500_000.0);
    pacer.bind_local_stream(&wide_twcc_stream(2, "audio/opus"));
    pacer.bind_local_stream(&StreamInfo {
        ssrc: 1,
        mime_type: "video/H264".into(),
        ..Default::default()
    });
    pacer.request_probes(now, [cluster()]);
    assert_eq!(pacer.prober.requested_bytes(), None);
}

#[test]
fn probe_uses_real_fragments_and_reports_the_cumulative_bytes_at_each_departure() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(1_500_000.0);
    pacer.prober.request(now, [cluster()]);
    let mut receipt = handle.prepare_sample(1, 9);
    for seq in 0..10 {
        let mut message = packet(now, seq);
        let Packet::Rtp(rtp) = &mut message.message.packet else {
            unreachable!()
        };
        rtp.payload.truncate(228);
        pacer.handle_write(message).unwrap();
        if seq < 9 {
            // The driver may wake between writes of a single sample.
            pacer.handle_timeout(now).unwrap();
            assert!(pacer.poll_write().is_none());
        }
    }
    let mut total = 0;
    for burst in 0..5 {
        let due = pacer.poll_timeout().unwrap();
        assert_eq!(due, now + Duration::from_millis(2 * burst));
        pacer.handle_timeout(due).unwrap();
        for _ in 0..2 {
            let info = pacer.released.front().unwrap().2;
            assert_eq!(info.probe_cluster_id, 17);
            assert_eq!(info.probe_cluster_min_bytes, 12_000);
            assert_eq!(info.probe_cluster_min_probes, 5);
            assert_eq!(info.probe_cluster_bytes_sent, total);
            let message = pacer.poll_write().unwrap();
            let Packet::Rtp(rtp) = message.message.packet else {
                unreachable!()
            };
            assert_eq!(rtp.payload.len(), 228);
            assert_eq!(rtp.marshal_size(), 1_200);
            total += rtp.marshal_size() as i64;
        }
        assert!(pacer.poll_write().is_none());
    }
    assert_eq!(receipt.try_recv(), Ok(()));
    assert_eq!(handle.probe_bytes(), None);
    assert_eq!(handle.0.lock().pending_bytes, 0);
    assert_eq!(pacer.debt.bytes, 10_500.0);
}

#[test]
fn completed_probe_does_not_delay_the_next_cluster() {
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(1_500_000.0);
    let second = ProbeClusterConfig {
        id: 18,
        ..cluster()
    };
    pacer.prober.request(now, [cluster(), second]);
    for seq in 0..20 {
        pacer.handle_write(packet(now, seq)).unwrap();
    }
    for burst in 0..5 {
        pacer
            .handle_timeout(now + Duration::from_millis(2 * burst))
            .unwrap();
    }
    let completed = now + Duration::from_millis(8);
    assert!(pacer.poll_timeout().unwrap() <= completed);
    pacer.handle_timeout(completed).unwrap();
    assert_eq!(pacer.released.back().unwrap().2.probe_cluster_id, 18);
}

#[test]
fn evicted_probe_does_not_delay_its_replacement() {
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(1_500_000.0);
    pacer.prober.request(now, [cluster()]);
    for seq in 0..12 {
        pacer.handle_write(packet(now, seq)).unwrap();
    }
    pacer.handle_timeout(now).unwrap();
    let replacement = now + Duration::from_millis(1);
    assert!(pacer.poll_timeout().unwrap() > replacement);
    let configs = (18..=22).map(|id| ProbeClusterConfig { id, ..cluster() });
    pacer.prober.request(replacement, configs);
    assert_eq!(pacer.poll_timeout(), Some(replacement));
    pacer.handle_timeout(replacement).unwrap();
    assert_eq!(pacer.released.back().unwrap().2.probe_cluster_id, 18);
}

#[test]
fn resuming_after_idle_skips_expired_probes_across_the_buffer_wrap() {
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(1_500_000.0);
    let stale = (1..=5).map(|id| ProbeClusterConfig { id, ..cluster() });
    pacer.prober.request(now, stale);
    let resumed = now + Duration::from_secs(6);
    pacer.prober.request(resumed, [cluster()]);
    for seq in 0..10 {
        pacer.handle_write(packet(resumed, seq)).unwrap();
    }
    pacer.handle_timeout(resumed).unwrap();
    assert_eq!(pacer.released.front().unwrap().2.probe_cluster_id, 17);
}

#[test]
fn large_clusters_only_use_original_media_bytes() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(8_000_000.0);
    let config = ProbeClusterConfig {
        target_data_rate: DataRate::from_bits_per_sec(24_000_000),
        ..cluster()
    };
    pacer.prober.request(now, [config]);
    assert_eq!(pacer.prober.requested_bytes(), None);
    let mut receipt = handle.prepare_sample(1, 49);
    for seq in 0..50 {
        let mut message = packet(now, seq);
        let Packet::Rtp(rtp) = &mut message.message.packet else {
            unreachable!()
        };
        rtp.payload.truncate(588);
        pacer.handle_write(message).unwrap();
    }
    // A 6,000-byte burst needs ten 600-byte media packets.
    for burst in 0..5 {
        let due = now + Duration::from_millis(2 * burst);
        assert_eq!(pacer.poll_timeout(), Some(due));
        pacer.handle_timeout(due).unwrap();
        assert_eq!(pacer.released.len(), 10);
        for _ in 0..10 {
            assert_eq!(pacer.released.front().unwrap().2.probe_cluster_id, 17);
            let message = pacer.poll_write().unwrap();
            let Packet::Rtp(rtp) = message.message.packet else {
                unreachable!()
            };
            assert_eq!(rtp.marshal_size(), 600);
        }
    }
    assert_eq!(receipt.try_recv(), Ok(()));
}

#[test]
fn incomplete_samples_and_late_bursts_do_not_generate_probe_feedback() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(1_500_000.0);
    pacer.prober.request(now, [cluster()]);
    pacer.handle_write(packet(now, 0)).unwrap();
    pacer.handle_timeout(now).unwrap();
    assert_eq!(
        pacer.released.front().unwrap().2,
        PacedPacketInfo::default()
    );
    pacer.poll_write().unwrap();
    for seq in 1..=10 {
        pacer.handle_write(packet(now, seq)).unwrap();
    }
    pacer.handle_timeout(now).unwrap();
    assert_eq!(std::iter::from_fn(|| pacer.poll_write()).count(), 2);
    pacer
        .handle_timeout(now + Duration::from_millis(18))
        .unwrap();
    assert_eq!(handle.probe_bytes(), None);
    assert!(!pacer.released.is_empty());
    assert!(
        pacer
            .released
            .iter()
            .all(|(_, _, info)| *info == PacedPacketInfo::default())
    );
}

#[test]
fn large_idr_is_not_truncated_at_the_upstream_packet_limit() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(8_000_000.0);
    let mut receipt = handle.prepare_sample(1, 4_199);
    for sequence in 0..4_200 {
        pacer.handle_write(packet(now, sequence)).unwrap();
    }
    let mut departed = 0;
    while let Some(deadline) = pacer.poll_timeout() {
        pacer
            .handle_timeout(deadline + Duration::from_nanos(1))
            .unwrap();
        while pacer.poll_write().is_some() {
            departed += 1;
        }
    }
    assert_eq!(departed, 4_200);
    assert_eq!(receipt.try_recv(), Ok(()));
    assert_eq!(handle.0.lock().pending_bytes, 0);
}

#[test]
fn target_attribute_does_not_override_pacing_and_rtcp_bypasses_video() {
    let now = Instant::now();
    let (mut pacer, _) = DesktopPacer::new(8_000_000.0);
    let feedback = || TaggedPacket {
        now,
        transport: TransportContext::default(),
        message: AttributedPacket::new(Packet::Rtcp(vec![])).with(
            Attribute::TargetBitrateChanged {
                bits_per_second: 1_000_000.0,
            },
        ),
    };
    pacer.handle_read(feedback()).unwrap();
    assert_eq!(pacer.debt.bps, 8_000_000.0);
    assert!(pacer.poll_read().is_some());
    pacer.handle_write(packet(now, 1)).unwrap();
    pacer.handle_write(feedback()).unwrap();
    assert!(matches!(
        pacer.poll_write().unwrap().message.packet,
        Packet::Rtcp(_)
    ));
}

#[test]
fn a_missing_fragment_can_overtake_its_own_idr_but_still_consumes_credit() {
    let start = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(500_000.0);
    for sequence in 0..100 {
        pacer.handle_write(packet(start, sequence)).unwrap();
    }
    pacer.handle_timeout(start).unwrap();
    while pacer.poll_write().is_some() {}
    assert!(handle.is_congested());
    let now = start + Duration::from_millis(80);
    pacer.debt.advance(now);
    let before = pacer.debt.bytes;
    let mut retry = packet(now, 1);
    retry.message.add(Attribute::Retransmission);
    pacer.handle_write(retry).unwrap();
    assert!(
        pacer
            .poll_write()
            .unwrap()
            .message
            .has(&Attribute::Retransmission)
    );
    assert_eq!(pacer.debt.bytes, before + 1200.0);
    assert!(handle.is_congested());
}

#[test]
fn nack_retries_cannot_build_another_backlog_behind_an_idr() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(100_000.0);
    for sequence in 0..10 {
        pacer.handle_write(packet(now, sequence)).unwrap();
    }
    assert!(handle.is_congested());
    let before = handle.0.lock().pending_bytes;
    for sequence in 0..100 {
        let mut retry = packet(now, sequence);
        retry.message.add(Attribute::Retransmission);
        pacer.handle_write(retry).unwrap();
    }
    assert_eq!(handle.0.lock().pending_bytes, before);
    assert_eq!(pacer.queued.len(), 10);
}

#[test]
fn driver_teardown_cancels_receipts_even_while_the_peer_retains_its_handle() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(100_000.0);
    let mut receipt = handle.prepare_sample(1, 1);
    pacer.handle_write(packet(now, 1)).unwrap();
    drop(pacer);
    assert_eq!(
        receipt.try_recv(),
        Err(oneshot::error::TryRecvError::Closed)
    );
    assert!(!handle.is_congested());
}

#[test]
fn retransmission_cannot_complete_a_new_sample_receipt() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(8_000_000.0);
    pacer.handle_write(packet(now, 1)).unwrap();
    pacer.handle_timeout(now).unwrap();
    assert!(pacer.poll_write().is_some());
    let mut receipt = handle.prepare_sample(1, 1);
    let mut retry = packet(now, 1);
    retry.message.add(Attribute::Retransmission);
    pacer.handle_write(retry).unwrap();
    pacer.handle_timeout(now).unwrap();
    assert!(pacer.poll_write().is_some());
    assert!(matches!(
        receipt.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    pacer.handle_write(packet(now, 1)).unwrap();
    pacer.handle_timeout(now).unwrap();
    assert!(pacer.poll_write().is_some());
    assert_eq!(receipt.try_recv(), Ok(()));
}

#[test]
fn audio_rtp_bypasses_congested_video_pacing_queue_and_backlog_accounting() {
    let now = Instant::now();
    let (mut pacer, handle) = DesktopPacer::new(100_000.0);
    let audio_info = StreamInfo {
        ssrc: 42,
        mime_type: "audio/opus".to_owned(),
        ..Default::default()
    };
    pacer.bind_local_stream(&audio_info);
    for sequence in 0..10 {
        pacer.handle_write(packet(now, sequence)).unwrap();
    }
    assert!(handle.is_congested());
    let pending_before = handle.0.lock().pending_bytes;
    let audio = TaggedPacket {
        now,
        transport: TransportContext::default(),
        message: AttributedPacket::new(Packet::Rtp(RtpPacket {
            header: Header {
                version: 2,
                ssrc: 42,
                sequence_number: 7,
                ..Default::default()
            },
            payload: vec![1; 120].into(),
        })),
    };
    pacer.handle_write(audio).unwrap();
    assert_eq!(handle.0.lock().pending_bytes, pending_before);
    let released = pacer
        .poll_write()
        .expect("audio RTP must release immediately ahead of video");
    assert!(matches!(
        released.message.packet,
        Packet::Rtp(rtp) if rtp.header.ssrc == 42 && rtp.header.sequence_number == 7
    ));
    assert_eq!(handle.0.lock().pending_bytes, pending_before);
    assert_eq!(pacer.queued.len(), 10);

    pacer.unbind_local_stream(&audio_info);
    assert!(!pacer.streams.contains_key(&42));
}
