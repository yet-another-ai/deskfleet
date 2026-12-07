use super::*;

mod turn_relay;
mod weak_network;

#[tokio::test]
async fn video_receiver_negotiates_receives_and_requests_refresh_without_a_sending_track() {
    use rtc::shared::marshal::Unmarshal;

    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    let viewer = Peer::new_video_receiver(config.clone()).await.unwrap();
    let sender = Peer::new(config).await.unwrap();
    let mut receiver = viewer.take_video_receiver().unwrap();
    assert!(viewer.take_video_receiver().is_err());
    assert_eq!(receiver.codec(), VideoCodec::H264);
    assert!(viewer.video.is_none());
    connect(&viewer, &sender).await;
    assert!(
        sender
            .pc
            .remote_description()
            .await
            .unwrap()
            .sdp
            .contains("a=recvonly")
    );
    assert!(
        viewer
            .pc
            .remote_description()
            .await
            .unwrap()
            .sdp
            .contains("a=sendonly")
    );

    // The viewer selects packet reads against control/refresh events. Cancelling
    // an idle read must leave first-track discovery usable by the next read.
    assert!(
        tokio::time::timeout(Duration::from_millis(10), receiver.next_packet())
            .await
            .is_err()
    );

    let video = Bytes::from_static(&[0, 0, 0, 1, 0x65, 0xab, 0xcd]);
    sender
        .write_video(video, Duration::from_millis(16))
        .await
        .unwrap();
    let packet = tokio::time::timeout(Duration::from_secs(5), receiver.next_packet())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let mut bytes = packet.data.clone();
    let parsed = rtc::rtp::Packet::unmarshal(&mut bytes).unwrap();
    assert_eq!(parsed.payload.as_ref(), &[0x65, 0xab, 0xcd]);
    assert_eq!(parsed.header.sequence_number, packet.sequence_number);
    assert_eq!(parsed.header.timestamp, packet.timestamp);
    assert_eq!(parsed.header.ssrc, packet.ssrc);
    assert_eq!(parsed.header.payload_type, packet.payload_type);
    assert!(packet.marker);

    sender.take_keyframe_request();
    let mut feedback = sender.events.subscribe();
    receiver.request_keyframe().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(feedback.recv().await.unwrap(), PeerEvent::KeyframeRequested) {}
    })
    .await
    .expect("receive-only track must deliver PLI to the sender");
    assert!(sender.take_keyframe_request());

    tokio::time::timeout(Duration::from_secs(5), async {
        let (packet, closed) = tokio::join!(receiver.next_packet(), viewer.close());
        assert!(packet.unwrap().is_none());
        closed.unwrap();
    })
    .await
    .expect("closing the viewer must interrupt the packet reader");
    sender.close().await.unwrap();
}

#[tokio::test]
async fn video_receiver_shutdown_cancels_waiting_for_the_first_track() {
    let viewer = Peer::new_video_receiver(PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    })
    .await
    .unwrap();
    let mut receiver = viewer.take_video_receiver().unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let (packet, closed) = tokio::join!(receiver.next_packet(), viewer.close());
        assert!(packet.unwrap().is_none());
        closed.unwrap();
    })
    .await
    .expect("close must interrupt track discovery");

    let viewer = Peer::new_video_receiver(PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    })
    .await
    .unwrap();
    let mut receiver = viewer.take_video_receiver().unwrap();
    drop(viewer);
    assert!(receiver.next_packet().await.unwrap().is_none());
}

#[tokio::test]
async fn video_receiver_requires_video() {
    assert!(matches!(
        Peer::new_video_receiver(PeerConfig::default()).await,
        Err(PeerError::VideoReceive(_))
    ));
}

#[tokio::test]
async fn negotiated_audio_reaches_receive_only_native_viewer() {
    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        audio: true,
        ..Default::default()
    };
    let viewer = Peer::new_video_receiver(config.clone()).await.unwrap();
    let sender = Peer::new(config).await.unwrap();
    assert!(!viewer.has_audio()); // No sending audio track on the native viewer.
    let mut audio = viewer.take_audio_receiver().unwrap();
    assert!(viewer.take_audio_receiver().is_err());
    connect(&viewer, &sender).await;
    let silence = Bytes::from_static(&[0xf8, 0xff, 0xfe]);
    let duration = Duration::from_millis(20);
    sender
        .write_audio_at(silence.clone(), duration, Some(0))
        .await
        .unwrap();
    let packet = tokio::time::timeout(Duration::from_secs(5), audio.next_packet())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(packet.payload, silence);
    let first_timestamp = packet.header.timestamp;
    sender.set_audio_enabled(false).unwrap();
    sender
        .write_audio_at(silence.clone(), duration, Some(2_000_000_000))
        .await
        .unwrap();
    sender.set_audio_enabled(true).unwrap();
    for (timestamp_ns, ticks) in [(2_020_000_000, 96_960), (2_040_000_000, 97_920)] {
        sender
            .write_audio_at(silence.clone(), duration, Some(timestamp_ns))
            .await
            .unwrap();
        let packet = tokio::time::timeout(Duration::from_secs(5), audio.next_packet())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(packet.header.timestamp.wrapping_sub(first_timestamp), ticks);
    }
    viewer.close().await.unwrap();
    assert!(audio.next_packet().await.unwrap().is_none());
    sender.close().await.unwrap();
}

#[tokio::test]
async fn video_receiver_works_without_a_data_channel() {
    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    let viewer = Peer::new_video_receiver(config.clone()).await.unwrap();
    let sender = Peer::new(config).await.unwrap();
    let mut receiver = viewer.take_video_receiver().unwrap();
    let offer = viewer.create_offer().await.unwrap();
    assert!(!offer.contains("m=application"));
    let answer = sender.answer_offer(offer).await.unwrap();
    viewer.accept_answer(answer).await.unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut viewer_connected = false;
        let mut sender_connected = false;
        while !viewer_connected || !sender_connected {
            tokio::select! {
                event = viewer.next_event() => match event.unwrap().unwrap() {
                    PeerEvent::IceCandidate(Some(candidate)) => sender.add_ice_candidate(candidate).await.unwrap(),
                    PeerEvent::StateChanged(PeerState::Connected) => viewer_connected = true,
                    PeerEvent::Error { message, .. } => panic!("viewer: {message}"),
                    _ => {},
                },
                event = sender.next_event() => match event.unwrap().unwrap() {
                    PeerEvent::IceCandidate(Some(candidate)) => viewer.add_ice_candidate(candidate).await.unwrap(),
                    PeerEvent::StateChanged(PeerState::Connected) => sender_connected = true,
                    PeerEvent::Error { message, .. } => panic!("sender: {message}"),
                    _ => {},
                },
            }
        }
    }).await.expect("video-only peers should connect");
    sender
        .write_video(
            Bytes::from_static(&[0, 0, 0, 1, 0x65, 0x11, 0x22]),
            Duration::from_millis(16),
        )
        .await
        .unwrap();
    let packet = tokio::time::timeout(Duration::from_secs(5), receiver.next_packet())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(packet.marker);
    sender.take_keyframe_request();
    let mut feedback = sender.events.subscribe();
    receiver.request_keyframe().await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(feedback.recv().await.unwrap(), PeerEvent::KeyframeRequested) {}
    })
    .await
    .expect("video-only peer should carry PLI");
    let (a, b) = tokio::join!(viewer.close(), sender.close());
    a.unwrap();
    b.unwrap();
}

async fn connect(left: &Peer, right: &Peer) {
    left.create_data_channel("operations".to_owned())
        .await
        .unwrap();
    let offer = left.create_offer().await.unwrap();
    let answer = right.answer_offer(offer).await.unwrap();
    left.accept_answer(answer).await.unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        let mut left_open = false;
        let mut right_open = false;
        while !left_open || !right_open {
            tokio::select! {
                event = left.next_event() => match event.unwrap().unwrap() {
                    PeerEvent::IceCandidate(Some(candidate)) => right.add_ice_candidate(candidate).await.unwrap(),
                    PeerEvent::DataChannelOpen { label } => { assert_eq!(label, "operations"); left_open = true; }
                    PeerEvent::Error { message, .. } => panic!("left peer: {message}"),
                    _ => {},
                },
                event = right.next_event() => match event.unwrap().unwrap() {
                    PeerEvent::IceCandidate(Some(candidate)) => left.add_ice_candidate(candidate).await.unwrap(),
                    PeerEvent::DataChannelOpen { label } => { assert_eq!(label, "operations"); right_open = true; }
                    PeerEvent::Error { message, .. } => panic!("right peer: {message}"),
                    _ => {},
                },
            }
        }
    }).await.expect("local peers should connect");
}

/// Measures channel creation through the open events at both ends, excluding
/// socket setup and teardown. Run with `--ignored --nocapture` for PR comparisons.
#[tokio::test]
#[ignore = "wall-clock timing on the host"]
async fn measure_local_handshake() {
    for _ in 0..10 {
        let left = Peer::new_loopback_for_test(PeerConfig::default(), false)
            .await
            .unwrap();
        let right = Peer::new_loopback_for_test(PeerConfig::default(), false)
            .await
            .unwrap();
        let started = std::time::Instant::now();
        connect(&left, &right).await;
        eprintln!("loopback handshake {} ms", started.elapsed().as_millis());
        let (a, b) = tokio::join!(left.close(), right.close());
        a.unwrap();
        b.unwrap();
    }
}

async fn next_data(peer: &Peer) -> (String, Bytes, bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match peer.next_event().await.unwrap().unwrap() {
                PeerEvent::Data {
                    label,
                    data,
                    is_string,
                } => return (label, data, is_string),
                PeerEvent::Error { message, .. } => panic!("data channel: {message}"),
                _ => {}
            }
        }
    })
    .await
    .expect("data should arrive")
}

#[tokio::test]
async fn headless_peers_exchange_binary_and_text_then_close() {
    let left = Peer::new(PeerConfig::default()).await.unwrap();
    let right = Peer::new(PeerConfig::default()).await.unwrap();
    connect(&left, &right).await;

    let binary = Bytes::from_static(&[0, 0xff, b'a']);
    left.send_data("operations", binary.clone()).await.unwrap();
    assert_eq!(
        next_data(&right).await,
        ("operations".to_owned(), binary, false)
    );
    right
        .send_text("operations", "terminal ready")
        .await
        .unwrap();
    assert_eq!(
        next_data(&left).await,
        (
            "operations".to_owned(),
            Bytes::from_static(b"terminal ready"),
            true
        )
    );
    let maximum = Bytes::from(vec![0xa5; MAX_DATA_MESSAGE_SIZE]);
    left.send_data("operations", maximum.clone()).await.unwrap();
    assert_eq!(next_data(&right).await.1, maximum);
    assert!(matches!(
        left.send_data(
            "operations",
            Bytes::from(vec![0; MAX_DATA_MESSAGE_SIZE + 1])
        )
        .await,
        Err(PeerError::MessageTooLarge)
    ));

    tokio::time::timeout(Duration::from_secs(5), async {
        let (left_result, right_result) = tokio::join!(left.close(), right.close());
        left_result.unwrap();
        right_result.unwrap();
        left.close().await.unwrap();
        while left.next_event().await.unwrap().is_some() {}
    })
    .await
    .expect("close must not depend on an event consumer");
    assert!(left.is_closed());
    assert!(matches!(
        left.send_text("operations", "closed").await,
        Err(PeerError::Closed)
    ));
}

#[tokio::test]
async fn audio_can_mute_and_resume_on_the_same_track_with_elapsed_rtp_time() {
    use webrtc::media_stream::track_remote::TrackRemoteEvent;

    let config = PeerConfig {
        audio: true,
        ..Default::default()
    };
    let sender = Peer::new(config.clone()).await.unwrap();
    let viewer = Peer::new(config).await.unwrap();
    connect(&sender, &viewer).await;
    let opus = Bytes::from_static(&[0xf8, 0xff, 0xfe]);
    let duration = Duration::from_millis(20);
    sender.write_audio(opus.clone(), duration).await.unwrap();
    let track = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(receiver) = viewer.pc.get_receivers().await.first() {
                break Arc::clone(receiver.track());
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("first audio packet should create its remote track");
    let next_packet = || async {
        loop {
            if let Some(TrackRemoteEvent::OnRtpPacket(packet)) = track.poll().await {
                break packet;
            }
        }
    };
    let first = tokio::time::timeout(Duration::from_secs(5), next_packet())
        .await
        .unwrap();

    sender.set_audio_enabled(false).unwrap();
    for _ in 0..3 {
        sender.write_audio(opus.clone(), duration).await.unwrap();
    }
    assert!(
        tokio::time::timeout(Duration::from_millis(100), next_packet())
            .await
            .is_err(),
        "muted samples must not reach the remote track"
    );
    // The DataChannel and transport stay available throughout the mute.
    sender
        .send_text("operations", "still connected")
        .await
        .unwrap();
    assert_eq!(next_data(&viewer).await.1.as_ref(), b"still connected");

    sender.set_audio_enabled(true).unwrap();
    sender.write_audio(opus.clone(), duration).await.unwrap();
    let resumed = tokio::time::timeout(Duration::from_secs(5), next_packet())
        .await
        .unwrap();
    assert_eq!(resumed.payload, opus);
    assert_eq!(resumed.header.ssrc, first.header.ssrc);
    assert_eq!(
        resumed
            .header
            .timestamp
            .wrapping_sub(first.header.timestamp),
        4 * 960,
        "the 48 kHz clock must include all three muted 20 ms samples"
    );
    assert_eq!(
        resumed
            .header
            .sequence_number
            .wrapping_sub(first.header.sequence_number),
        1,
        "muting must not appear as packet loss"
    );
    let (sender_closed, viewer_closed) = tokio::join!(sender.close(), viewer.close());
    sender_closed.unwrap();
    viewer_closed.unwrap();
}

#[tokio::test]
async fn enabling_audio_requires_a_negotiated_track_and_an_open_peer() {
    let peer = Peer::new(PeerConfig::default()).await.unwrap();
    peer.set_audio_enabled(false).unwrap();
    assert!(matches!(
        peer.set_audio_enabled(true),
        Err(PeerError::MissingTrack("audio"))
    ));
    peer.close().await.unwrap();
    assert!(matches!(
        peer.set_audio_enabled(false),
        Err(PeerError::Closed)
    ));
}

#[tokio::test]
async fn media_tracks_send_h265_and_opus_without_capture() {
    use webrtc::media_stream::track_remote::TrackRemoteEvent;
    let config = PeerConfig {
        video: Some(VideoCodec::H265),
        audio: true,
        ..Default::default()
    };
    let left = Peer::new(config.clone()).await.unwrap();
    let right = Peer::new(config).await.unwrap();
    let (packets, mut received) = tokio::sync::mpsc::channel(8);
    connect(&left, &right).await;
    let video = Bytes::from_static(&[0, 0, 0, 1, 0x26, 1, 0xab, 0xcd]);
    let audio = Bytes::from_static(&[0xf8, 0xff, 0xfe]);
    left.write_video(video, Duration::from_millis(33))
        .await
        .unwrap();
    left.write_audio(audio.clone(), Duration::from_millis(20))
        .await
        .unwrap();
    let receivers = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let receivers = right.pc.get_receivers().await;
            if receivers.len() == 2 {
                break receivers;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("first RTP packets should create remote tracks");
    for receiver in &receivers {
        let track = Arc::clone(receiver.track());
        let packets = packets.clone();
        tokio::spawn(async move {
            while let Some(event) = track.poll().await {
                if let TrackRemoteEvent::OnRtpPacket(packet) = event {
                    packets.send((track.kind().await, packet)).await.unwrap();
                    break;
                }
            }
        });
    }
    let mut kinds = Vec::new();
    let mut video_ssrc = 0;
    for _ in 0..2 {
        let (kind, packet) = tokio::time::timeout(Duration::from_secs(5), received.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(packet.header.marker);
        match kind {
            RtpCodecKind::Video => {
                assert_eq!(packet.payload.as_ref(), &[0x26, 1, 0xab, 0xcd]);
                video_ssrc = packet.header.ssrc;
            }
            RtpCodecKind::Audio => assert_eq!(packet.payload, audio),
            _ => panic!("unexpected track"),
        }
        kinds.push(kind);
    }
    assert!(kinds.contains(&RtpCodecKind::Video) && kinds.contains(&RtpCodecKind::Audio));
    // Both directions must expose remote tracks before checking feedback: the
    // RTC driver routes local and remote feedback by track ID.
    right
        .write_video(
            Bytes::from_static(&[0, 0, 0, 1, 0x26, 1, 0xab, 0xcd]),
            Duration::from_millis(33),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while left.pc.get_receivers().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("reverse media should expose the remote track");
    assert!(left.take_keyframe_request());
    assert!(!left.take_keyframe_request());
    let mut feedback = left.events.subscribe();
    let mut video_track = None;
    for receiver in &receivers {
        if receiver.track().kind().await == RtpCodecKind::Video {
            video_track = Some(receiver.track());
        }
    }
    use rtc::rtcp::payload_feedbacks::{
        full_intra_request::{FirEntry, FullIntraRequest},
        picture_loss_indication::PictureLossIndication,
    };
    let requests: Vec<Box<dyn rtc::rtcp::Packet>> = vec![
        Box::new(PictureLossIndication {
            sender_ssrc: 0,
            media_ssrc: video_ssrc,
        }),
        Box::new(FullIntraRequest {
            sender_ssrc: 0,
            media_ssrc: 0,
            fir: vec![FirEntry {
                ssrc: video_ssrc,
                sequence_number: 1,
            }],
        }),
    ];
    for request in requests {
        video_track
            .unwrap()
            .write_rtcp(vec![request])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !matches!(feedback.recv().await.unwrap(), PeerEvent::KeyframeRequested) {}
        })
        .await
        .expect("PLI and FIR should request an encoder keyframe");
        assert!(left.take_keyframe_request());
    }
    let (a, b) = tokio::join!(left.close(), right.close());
    a.unwrap();
    b.unwrap();
}

#[tokio::test]
async fn rtc_configuration_keeps_turn_credentials_and_relay_policy() {
    let peer = Peer::new(PeerConfig {
        ice_servers: vec![IceServer {
            urls: vec!["turn:127.0.0.1:3478".to_owned()],
            username: "session-user".to_owned(),
            credential: "session-password".to_owned(),
        }],
        relay_only: true,
        ..Default::default()
    })
    .await
    .unwrap();
    let config = peer.pc.get_configuration().await;
    assert_eq!(config.ice_transport_policy(), RTCIceTransportPolicy::Relay);
    assert_eq!(config.ice_servers()[0].credential, "session-password");
    assert!(peer.video_codec().is_none() && !peer.has_audio());
    peer.close().await.unwrap();
}

#[tokio::test]
async fn media_tracks_use_the_payload_type_from_the_remote_offer() {
    use rtc::rtp_transceiver::rtp_sender::RTCRtpCodecParameters;
    use webrtc::media_stream::track_remote::TrackRemoteEvent;

    for codec in [VideoCodec::H264, VideoCodec::Av1] {
        let config = PeerConfig {
            video: Some(codec),
            ..Default::default()
        };
        let mut media = webrtc::peer_connection::MediaEngine::default();
        media
            .register_codec(
                RTCRtpCodecParameters {
                    rtp_codec: codecs::video_capability(codec),
                    payload_type: 125,
                },
                RtpCodecKind::Video,
            )
            .unwrap();
        let remote = Peer::with_media_engine(config.clone(), media)
            .await
            .unwrap();
        let sender = Peer::new(config).await.unwrap();
        connect(&remote, &sender).await;
        let description = sender.pc.remote_description().await.unwrap();
        assert!(description.sdp.contains("a=rtpmap:125 "));
        let sample = match codec {
            VideoCodec::H264 => Bytes::from_static(&[0, 0, 0, 1, 0x65, 0xab, 0xcd]),
            // OBU_FRAME with an explicit two-byte payload size.
            VideoCodec::Av1 => Bytes::from_static(&[0x32, 2, 0xab, 0xcd]),
            _ => unreachable!(),
        };
        sender
            .write_video(sample, Duration::from_millis(33))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let receivers = remote.pc.get_receivers().await;
                if let Some(receiver) = receivers.first() {
                    while let Some(event) = receiver.track().poll().await {
                        if let TrackRemoteEvent::OnRtpPacket(packet) = event {
                            assert_eq!(packet.header.payload_type, 125);
                            assert!(packet.header.marker);
                            assert!(!packet.payload.is_empty());
                            return;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("media should use the remote payload type");
        let (a, b) = tokio::join!(remote.close(), sender.close());
        a.unwrap();
        b.unwrap();
    }
}

#[tokio::test]
async fn bounded_event_queue_reports_lag_and_close_finishes_pending_receive() {
    let peer = Peer::new(PeerConfig::default()).await.unwrap();
    for _ in 0..EVENT_CAPACITY + 1 {
        peer.events.send(PeerEvent::KeyframeRequested).unwrap();
    }
    assert!(matches!(
        peer.next_event().await,
        Err(PeerError::EventsLagged(1))
    ));
    for _ in 0..EVENT_CAPACITY {
        peer.next_event().await.unwrap();
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        let (event, closed) = tokio::join!(peer.next_event(), peer.close());
        closed.unwrap();
        assert!(matches!(
            event.unwrap(),
            None | Some(PeerEvent::StateChanged(PeerState::Closed))
        ));
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn data_channel_burst_exceeding_permit_budget_applies_backpressure_without_lag() {
    let left = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    let right = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    connect(&left, &right).await;

    let total = channels::DATA_EVENT_CAPACITY + 256;
    let sender = async {
        for index in 0..total {
            let mut payload = vec![0u8; 256];
            payload[..8].copy_from_slice(&(index as u64).to_be_bytes());
            left.send_data_when_writable("operations", Bytes::from(payload))
                .await
                .unwrap();
        }
    };
    let receiver = async {
        // Pause briefly so the reader saturates DATA_EVENT_CAPACITY before draining.
        tokio::time::sleep(Duration::from_millis(50)).await;
        for expected in 0..total {
            let (_, data, is_string) = next_data(&right).await;
            assert!(!is_string);
            let mut header = [0u8; 8];
            header.copy_from_slice(&data[..8]);
            assert_eq!(u64::from_be_bytes(header) as usize, expected);
        }
    };
    tokio::time::timeout(Duration::from_secs(15), async {
        tokio::join!(sender, receiver);
    })
    .await
    .expect("data channel burst should drain without lagging the event queue");
    let (a, b) = tokio::join!(left.close(), right.close());
    a.unwrap();
    b.unwrap();
}

#[tokio::test]
async fn h264_negotiation_rejects_high_profile_but_accepts_browser_level_31() {
    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    let offerer = Peer::new(config.clone()).await.unwrap();
    let answerer = Peer::new(config).await.unwrap();
    let offer = offerer.create_offer().await.unwrap();
    assert!(offer.contains("profile-level-id=42e034"));
    let high_profile = offer.replace("42e034", "640034");
    assert!(matches!(
        answerer.answer_offer(high_profile).await,
        Err(PeerError::IncompatibleVideoCodec)
    ));
    let wrong_packetization = offer.replace("packetization-mode=1", "packetization-mode=0");
    assert!(matches!(
        answerer.answer_offer(wrong_packetization).await,
        Err(PeerError::IncompatibleVideoCodec)
    ));
    let answer = answerer
        .answer_offer(offer.replace("42e034", "42e01f"))
        .await
        .unwrap();
    assert!(answer.contains("video") && answer.contains("H264"));
    offerer.accept_answer(answer).await.unwrap();
    let (a, b) = tokio::join!(offerer.close(), answerer.close());
    a.unwrap();
    b.unwrap();
}

#[tokio::test]
async fn paced_video_completes_fragmented_idr_and_close_cancels_pending_sample() {
    use rtc::shared::marshal::Unmarshal;

    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    let viewer = Peer::new_video_receiver(config.clone()).await.unwrap();
    let sender = Peer::new(config).await.unwrap();
    let mut receiver = viewer.take_video_receiver().unwrap();
    connect(&viewer, &sender).await;

    // One large synthetic IDR NAL exercises packetization and real peer-driver
    // release acknowledgements without depending on a capture device/decoder.
    let mut idr = vec![0, 0, 0, 1, 0x65];
    idr.resize(512 * 1024, 0x55);
    let expected_payload = idr.len() - 5;
    tokio::time::timeout(Duration::from_secs(10), async {
        let send = sender.write_video(idr.into(), Duration::from_millis(33));
        let receive = async {
            let mut bytes = 0;
            let mut fragments = 0;
            let mut previous_sequence: Option<u16> = None;
            loop {
                let received = receiver.next_packet().await.unwrap().unwrap();
                let mut data = received.data;
                let packet = rtc::rtp::Packet::unmarshal(&mut data).unwrap();
                assert_eq!(packet.payload[0] & 0x1f, 28, "H264 FU-A fragment");
                if let Some(previous) = previous_sequence {
                    assert_eq!(packet.header.sequence_number, previous.wrapping_add(1));
                } else {
                    assert_ne!(packet.payload[1] & 0x80, 0, "first fragment");
                }
                previous_sequence = Some(packet.header.sequence_number);
                bytes += packet.payload.len() - 2;
                fragments += 1;
                if packet.header.marker {
                    assert_ne!(packet.payload[1] & 0x40, 0, "last fragment");
                    break;
                }
            }
            assert!(fragments > 400);
            assert_eq!(bytes, expected_payload);
        };
        let (sent, ()) = tokio::join!(send, receive);
        sent.unwrap();
    })
    .await
    .expect("startup IDR should finish without a packet-count FIFO truncation");

    // Begin a larger frame, prove that it is still paced, then close. Shutdown
    // must cancel the final-packet receipt instead of waiting to drain the IDR.
    let mut large_idr = vec![0, 0, 0, 1, 0x65];
    large_idr.resize(16 * 1024 * 1024, 0x55);
    let send = sender.write_video(large_idr.into(), Duration::from_millis(33));
    tokio::pin!(send);
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::select! {
            result = &mut send => panic!("large sample completed before shutdown: {result:?}"),
            _ = async {
                while !sender.video_send_congested() {
                    tokio::task::yield_now().await;
                }
            } => {}
        }
        sender.close().await.unwrap();
        assert!(matches!(send.await, Err(PeerError::Closed)));
    })
    .await
    .expect("close should cancel a pending paced sample");
    viewer.close().await.unwrap();
}

#[tokio::test]
async fn pyrowave_video_rtp_roundtrip_over_two_peers() {
    use pyrowave::ChromaSubsampling;
    use pyrowave::framing::{decode_rtp_payload, pack_frame_packets};
    use rtc::shared::marshal::Unmarshal;

    let config = PeerConfig {
        video: Some(VideoCodec::PyroWave),
        ..Default::default()
    };
    let viewer = Peer::new_video_receiver(config.clone()).await.unwrap();
    let sender = Peer::new(config).await.unwrap();
    let mut receiver = viewer.take_video_receiver().unwrap();
    connect(&viewer, &sender).await;

    // Span multiple reactor turns and exceed the application→driver channel
    // capacity. Every block must reach the receiver before the RTP marker.
    let blocks: Vec<_> = (0..300_u16).map(u16::to_be_bytes).collect();
    let mut frame = Vec::new();
    pack_frame_packets(
        1920,
        1080,
        ChromaSubsampling::Yuv420,
        blocks.iter().map(<[u8; 2]>::as_slice),
        &mut frame,
    );

    tokio::time::timeout(Duration::from_secs(10), async {
        let send = sender.write_video(frame.into(), Duration::from_millis(16));
        let receive = async {
            let mut received_payloads = Vec::new();
            loop {
                let pkt = receiver.next_packet().await.unwrap().unwrap();
                let mut raw = pkt.data;
                let rtp = rtc::rtp::Packet::unmarshal(&mut raw).unwrap();
                let (hdr, body) = decode_rtp_payload(&rtp.payload).expect("valid pyrowave RTP");
                assert!(hdr.start && hdr.end);
                assert_eq!((hdr.width, hdr.height), (1920, 1080));
                assert_eq!(hdr.chroma, ChromaSubsampling::Yuv420);
                received_payloads.push(body.to_vec());
                if rtp.header.marker {
                    break;
                }
            }
            assert_eq!(received_payloads, blocks);
        };
        let (sent, ()) = tokio::join!(send, receive);
        sent.unwrap();
    })
    .await
    .expect("pyrowave RTP frame should deliver end-to-end");

    sender.close().await.unwrap();
    viewer.close().await.unwrap();
}

#[tokio::test]
async fn lan_path_recognizes_host_candidates_embedded_in_the_offer() {
    let viewer = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    let sender = Peer::new_loopback_for_test(PeerConfig::default(), false)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(15), async {
        viewer.create_lan_probe_channel().await.unwrap();
        viewer.create_offer().await.unwrap();
        while !matches!(
            viewer.next_event().await.unwrap(),
            Some(PeerEvent::IceCandidate(None))
        ) {}
        let offer = viewer.pc.local_description().await.unwrap().sdp;
        assert!(offer.contains("a=candidate:"));
        let answer = sender.answer_offer(offer).await.unwrap();
        viewer.accept_answer(answer).await.unwrap();
        loop {
            match sender.next_event().await.unwrap().unwrap() {
                PeerEvent::IceCandidate(Some(candidate)) => {
                    viewer.add_ice_candidate(candidate).await.unwrap()
                }
                PeerEvent::StateChanged(PeerState::Connected) => break,
                PeerEvent::Error { message, .. } => panic!("sender: {message}"),
                _ => {}
            }
        }
        let status = sender.lan_path_status().await;
        assert_eq!(status.remote_address.as_deref(), Some("127.0.0.1"));
        assert!(status.is_direct_lan, "{status:?}");
    })
    .await
    .expect("loopback peers should connect using the embedded offer candidates");
    sender.close().await.unwrap();
    viewer.close().await.unwrap();
}

#[tokio::test]
async fn lan_path_verifies_a_peer_reflexive_endpoint_against_the_late_host_candidate() {
    use rtc::peer_connection::transport::RTCIceCandidateType;

    // ICE can discover a remote endpoint before its host candidate reaches
    // either the offerer or the answerer through signaling.
    for delay_offer_candidate in [false, true] {
        let offerer = Peer::new_loopback_for_test(PeerConfig::default(), false)
            .await
            .unwrap();
        let answerer = Peer::new_loopback_for_test(PeerConfig::default(), false)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(15), async {
            offerer.create_data_channel("operations".into()).await.unwrap();
            let offer = offerer.create_offer().await.unwrap();
            let answer = answerer.answer_offer(offer).await.unwrap();
            offerer.accept_answer(answer).await.unwrap();
            let (early, late) = if delay_offer_candidate {
                (&answerer, &offerer)
            } else {
                (&offerer, &answerer)
            };

            // Deliver only early's candidate. late reaches early via a STUN
            // connectivity check and the data channel opens over that endpoint.
            let mut held = None;
            let mut open = false;
            while held.is_none() || !open {
                tokio::select! {
                    e = early.next_event() => match e.unwrap().unwrap() {
                        PeerEvent::IceCandidate(Some(c)) => late.add_ice_candidate(c).await.unwrap(),
                        PeerEvent::DataChannelOpen { .. } => open = true,
                        PeerEvent::Error { message, .. } => panic!("{message}"),
                        _ => {}
                    },
                    e = late.next_event() => match e.unwrap().unwrap() {
                        PeerEvent::IceCandidate(Some(c)) => held = Some(c),
                        PeerEvent::Error { message, .. } => panic!("{message}"),
                        _ => {}
                    }
                }
            }
            let ice = early.pc.sctp().await.unwrap().transport().ice_transport();
            let pair = ice.get_selected_candidate_pair().await.unwrap().unwrap();
            assert_eq!(pair.remote().typ, RTCIceCandidateType::Prflx);
            assert!(!early.lan_path_status().await.is_direct_lan);

            early.add_ice_candidate(held.unwrap()).await.unwrap();
            // A busy runner can exceed the separate RTT gate during ICE startup.
            loop {
                let status = early.lan_path_status().await;
                if status.rtt_ms.is_none_or(|rtt| rtt <= 10.0) {
                    assert!(status.is_direct_lan, "matching host endpoint must qualify: {status:?}");
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }).await.expect("delayed host candidate test timed out");
        offerer.close().await.unwrap();
        answerer.close().await.unwrap();
    }
}

#[tokio::test]
async fn lan_probe_detects_direct_loopback_and_measures_bandwidth() {
    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        ..Default::default()
    };
    // Bind explicitly to loopback so CI runners with virtual container bridges
    // (such as `docker0`) do not race and win ICE nomination over loopback.
    let viewer = Peer::new_loopback_for_test(config.clone(), true)
        .await
        .unwrap();
    let sender = Peer::new_loopback_for_test(config, false).await.unwrap();
    viewer.create_lan_probe_channel().await.unwrap();
    connect(&viewer, &sender).await;

    let status = viewer.lan_path_status().await;
    assert!(
        status.is_direct_lan,
        "local loopback host-to-host ICE must classify as direct LAN: {status:?}"
    );
    let measured = viewer
        .probe_lan_bandwidth()
        .await
        .expect("probe should not error");
    if !crate::network_cost::is_network_metered().await {
        let LanProbeOutcome::Measured(bps) = measured else {
            panic!("unmetered loopback probe should return bandwidth: {measured:?}");
        };
        assert!(bps > 0, "measured bandwidth should be positive");
        eprintln!("loopback LAN probe measured {:.1} Mbps", bps as f64 / 1e6);
    }

    sender.close().await.unwrap();
    viewer.close().await.unwrap();
}

#[tokio::test]
async fn lan_handshake_does_not_block_on_unresolvable_stun_and_turn_hostnames() {
    let config = PeerConfig {
        ice_servers: vec![
            IceServer {
                urls: vec!["stun:stun.invalid:3478".into()],
                username: String::new(),
                credential: String::new(),
            },
            IceServer {
                urls: vec![
                    "turn:turn.invalid:3478?transport=udp".into(),
                    "turn:turn.invalid:3478?transport=tcp".into(),
                ],
                username: "user".into(),
                credential: "pass".into(),
            },
        ],
        ..Default::default()
    };
    let left = Peer::new_loopback_for_test(config.clone(), false)
        .await
        .unwrap();
    let right = Peer::new_loopback_for_test(config, false).await.unwrap();
    let started = std::time::Instant::now();
    connect(&left, &right).await;
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "loopback handshake with unresolvable STUN/TURN hostnames took {elapsed:?}"
    );
    let (a, b) = tokio::join!(left.close(), right.close());
    a.unwrap();
    b.unwrap();
}
