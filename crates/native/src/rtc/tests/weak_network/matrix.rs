//! Portable transport regression, not a capture/decoder or image-quality benchmark.
//!
//! Full matrix (115 seconds of media, plus connection setup and draining):
//! `mise exec -- cargo test -p deskfleet-native --lib --locked mixed_network_matrix -- --ignored --nocapture`
//! Output is one `weak_network_matrix` JSON record per profile. Complete RTP
//! access units mean all fragments of one synthetic H.264 NAL arrived; they do
//! not establish successful decoding, displayed FPS, or glass-to-glass latency.
//! Timings start after ICE/DTLS/SCTP connect; first media excludes connection setup.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use serde::Serialize;
use tokio::task::JoinSet;
use tokio::time::{MissedTickBehavior, interval};

use super::{INPUT, advertise_via, trickle_only, wait_for_input};
use crate::rtc::{Peer, PeerConfig, PeerEvent, PeerState, ReceivedVideoPacket, VideoCodec};
use bytes::Bytes;
use rtc::shared::marshal::Unmarshal;
use tokio::net::UdpSocket;
use tokio::time::{Duration, timeout};

#[path = "feedback.rs"]
mod feedback;
#[path = "link.rs"]
mod link;
#[path = "pointer.rs"]
mod pointer;
use link::{FeedbackDelay, Log, Shape};
use pointer::{Motion, Traffic};

const SEED: u64 = 23_042_309;

#[derive(Clone, Copy)]
struct Profile {
    name: &'static str,
    seconds: u64,
    shape: Shape,
}

#[derive(Default)]
struct Picture {
    first: Option<u16>,
    last: Option<u16>,
    sequences: HashSet<u16>,
    arrived_ms: u64,
}

#[derive(Default)]
struct VideoMeasurements {
    pictures: HashMap<u32, Picture>,
    completed: HashSet<u32>,
    seen: HashSet<(u32, u16)>,
    complete_ms: Vec<u64>,
    markers: u64,
    payload_per_second: Vec<u64>,
}

impl VideoMeasurements {
    fn packet(&mut self, packet: ReceivedVideoPacket, elapsed: Duration) {
        let elapsed_ms = elapsed.as_millis() as u64;
        let mut bytes = packet.data;
        let rtp = rtc::rtp::Packet::unmarshal(&mut bytes).unwrap();
        let sequence = rtp.header.sequence_number;
        let timestamp = rtp.header.timestamp;
        if !self.seen.insert((timestamp, sequence)) {
            return;
        }
        let second = elapsed.as_secs() as usize;
        self.payload_per_second
            .resize(self.payload_per_second.len().max(second + 1), 0);
        self.payload_per_second[second] += rtp.payload.len() as u64;
        self.markers += u64::from(rtp.header.marker);
        if self.completed.contains(&timestamp) {
            return;
        }
        self.pictures
            .retain(|_, picture| elapsed_ms.saturating_sub(picture.arrived_ms) < 2_000);
        let picture = self.pictures.entry(timestamp).or_insert_with(|| Picture {
            arrived_ms: elapsed_ms,
            ..Default::default()
        });
        let nal = rtp.payload[0] & 31;
        // Each synthetic picture contains exactly one NAL, possibly FU-A fragmented.
        if nal != 28 || rtp.payload[1] & 0x80 != 0 {
            picture.first = Some(sequence);
        }
        if rtp.header.marker {
            picture.last = Some(sequence);
        }
        picture.sequences.insert(sequence);
        if let (Some(first), Some(last)) = (picture.first, picture.last)
            && (0..=last.wrapping_sub(first))
                .all(|offset| picture.sequences.contains(&first.wrapping_add(offset)))
        {
            self.completed.insert(timestamp);
            self.complete_ms.push(elapsed_ms);
            self.pictures.remove(&timestamp);
        }
    }
}

#[test]
fn marker_delivery_does_not_count_a_picture_with_a_missing_fragment() {
    let packet = |sequence: u16, marker, payload: &[u8]| {
        let mut bytes = vec![0x80, 96 | if marker { 0x80 } else { 0 }];
        bytes.extend(sequence.to_be_bytes());
        bytes.extend(90_u32.to_be_bytes());
        bytes.extend(1_u32.to_be_bytes());
        bytes.extend(payload);
        ReceivedVideoPacket {
            data: Bytes::from(bytes),
            sequence_number: sequence,
            timestamp: 90,
            marker,
            ssrc: 1,
            payload_type: 96,
            received_at: Instant::now(),
        }
    };
    let mut measurements = VideoMeasurements::default();
    measurements.packet(packet(65_535, false, &[28, 0x81, 1]), Duration::ZERO);
    measurements.packet(packet(1, true, &[28, 0x41, 3]), Duration::from_millis(10));
    assert_eq!(measurements.markers, 1);
    assert!(measurements.complete_ms.is_empty());
    measurements.packet(packet(0, false, &[28, 1, 2]), Duration::from_millis(100));
    assert_eq!(measurements.complete_ms, [100]);
    measurements.packet(packet(1, true, &[28, 0x41, 3]), Duration::from_millis(110));
    assert_eq!(measurements.markers, 1);
    assert_eq!(measurements.complete_ms, [100]);
}

#[derive(Serialize)]
struct Report {
    profile: &'static str,
    seed: u64,
    seconds: u64,
    link: Shape,
    fps: u64,
    feedback_delay: FeedbackDelay,
    video_payload_bps_by_second: Vec<u64>,
    complete_rtp_access_units: usize,
    rtp_marker_deliveries: u64,
    first_complete_access_unit_ms: Option<u64>,
    longest_complete_access_unit_gap_ms: u64,
    longest_complete_access_unit_gap_start_ms: u64,
    video_rtp_payload_goodput_bps: u64,
    audio_packets: u64,
    reliable_inputs_sent: usize,
    reliable_inputs_received: usize,
    reliable_input_p95_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pointer: Option<pointer::Report>,
    downshift_estimate_ms: Option<u64>,
    upshift_estimate_ms: Option<u64>,
    restored_video_goodput_ms: Option<u64>,
    /// (milliseconds since media began, GCC target bits/sec).
    target_samples: Vec<(u64, u64)>,
    host_to_viewer: link::Totals,
    viewer_to_host: link::Totals,
}

fn payload_rates_bps(estimate: f64) -> (f64, f64) {
    // Synthetic payloads follow GCC with headroom for RTP/SRTP/UDP, feedback
    // and repairs. This is not an encoder quality model.
    let estimate = estimate.clamp(100_000., 8_000_000.);
    let audio_bps = (estimate * 0.08).clamp(16_000., 64_000.);
    let video_bps = (estimate * 0.80 - audio_bps - 24_000.).max(16_000.);
    (video_bps, audio_bps)
}

#[derive(Clone, Copy)]
enum VideoLoad {
    Uniform(u64),
    StaticThenBusy,
}

impl VideoLoad {
    fn fps(self) -> u64 {
        match self {
            Self::Uniform(fps) => fps,
            Self::StaticThenBusy => 60,
        }
    }
}

async fn video_source(host: Arc<Peer>, started: Instant, seconds: u64, load: VideoLoad) {
    let target = host.subscribe_target_bitrate().unwrap();
    let fps = load.fps();
    let mut idle = matches!(load, VideoLoad::StaticThenBusy);
    let period = Duration::from_nanos(1_000_000_000 / fps);
    let mut tick = interval(period);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut index = 0;
    loop {
        tick.tick().await;
        let elapsed = started.elapsed();
        if elapsed >= Duration::from_secs(seconds) {
            return;
        }
        if idle && elapsed >= Duration::from_secs(10) {
            idle = false;
            index = 0; // Start the busy scene with an IDR.
        }
        let (video_bps, _) = payload_rates_bps(*target.borrow());
        let refresh = index % (fps * 2) == 0 || host.take_keyframe_request();
        let size = match load {
            VideoLoad::Uniform(_) => video_bps / 8. / fps as f64,
            VideoLoad::StaticThenBusy if idle => 200.,
            // Charge the IDR 150 ms of the two-second GOP's budget.
            VideoLoad::StaticThenBusy if refresh => video_bps / 8. * 0.15,
            VideoLoad::StaticThenBusy => video_bps / 8. * 1.85 / (fps * 2 - 1) as f64,
        } as usize;
        let mut picture = vec![0x55; size.max(6)];
        picture[..5].copy_from_slice(&[0, 0, 0, 1, if refresh { 0x65 } else { 0x41 }]);
        if refresh {
            host.begin_video_keyframe();
        }
        host.write_video_at(
            Bytes::from(picture),
            period,
            started.elapsed().as_nanos() as u64,
        )
        .await
        .unwrap();
        index += 1;
    }
}

async fn audio_source(host: Arc<Peer>, started: Instant, seconds: u64) {
    let target = host.subscribe_target_bitrate().unwrap();
    let period = Duration::from_millis(20);
    let mut tick = interval(period);
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        if started.elapsed() >= Duration::from_secs(seconds) {
            return;
        }
        let (_, audio_bps) = payload_rates_bps(*target.borrow());
        let size = (audio_bps / 8. / 50.) as usize;
        // Opus-sized synthetic bytes; the test reads RTP without an audio decoder.
        host.write_audio_at(
            Bytes::from(vec![0xf8; size]),
            period,
            Some(started.elapsed().as_nanos() as u64),
        )
        .await
        .unwrap();
    }
}

async fn run(profile: Profile) -> Report {
    run_with_traffic(profile, Traffic::Media).await
}

async fn run_with_traffic(profile: Profile, traffic: Traffic) -> Report {
    run_scenario(
        profile,
        traffic,
        VideoLoad::Uniform(30),
        FeedbackDelay::None,
    )
    .await
}

async fn run_scenario(
    profile: Profile,
    traffic: Traffic,
    load: VideoLoad,
    feedback_delay: FeedbackDelay,
) -> Report {
    let config = PeerConfig {
        video: Some(VideoCodec::H264),
        audio: true,
        ..Default::default()
    };
    let viewer = Arc::new(
        Peer::new_loopback_for_test(config.clone(), true)
            .await
            .unwrap(),
    );
    let host = Arc::new(Peer::new_loopback_for_test(config, false).await.unwrap());
    let viewer_side = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    let host_side = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
    if traffic == Traffic::Media {
        viewer.create_data_channel(INPUT.into()).await.unwrap();
    } else {
        viewer.create_desktop_input_channels().await.unwrap();
    }
    let offer = viewer.create_offer().await.unwrap();
    let answer = host.answer_offer(trickle_only(&offer)).await.unwrap();
    viewer.accept_answer(trickle_only(&answer)).await.unwrap();
    let viewer_address = advertise_via(&viewer, &host, host_side.local_addr().unwrap()).await;
    let host_address = advertise_via(&host, &viewer, viewer_side.local_addr().unwrap()).await;
    viewer_side.connect(viewer_address).await.unwrap();
    host_side.connect(host_address).await.unwrap();
    let clock = Arc::new(OnceLock::new());
    let down = Log::default();
    let up = Log::default();
    // Dropping JoinSet aborts all producers/proxies, including on failed assertions.
    let mut tasks = JoinSet::new();
    tasks.spawn(link::pipe(
        Arc::clone(&host_side),
        Arc::clone(&viewer_side),
        Arc::clone(&clock),
        profile.shape,
        SEED,
        Arc::clone(&down),
        FeedbackDelay::None,
    ));
    tasks.spawn(link::pipe(
        Arc::clone(&viewer_side),
        Arc::clone(&host_side),
        Arc::clone(&clock),
        profile.shape,
        SEED ^ 0x51ce9b0b,
        Arc::clone(&up),
        feedback_delay,
    ));
    timeout(Duration::from_secs(20), async {
        tokio::join!(wait_for_input(&host), wait_for_input(&viewer));
    })
    .await
    .expect("input channel must connect through the shaped UDP route");
    for (peer, socket) in [(&viewer, &viewer_side), (&host, &host_side)] {
        let ice = peer.pc.sctp().await.unwrap().transport().ice_transport();
        let pair = ice.get_selected_candidate_pair().await.unwrap().unwrap();
        assert_eq!(
            pair.remote().port,
            socket.local_addr().unwrap().port(),
            "ICE bypassed the proxy"
        );
    }
    let mut video = viewer.take_video_receiver().unwrap();
    let mut audio = viewer.take_audio_receiver().unwrap();
    let target = host.subscribe_target_bitrate().unwrap();
    let started = Instant::now();
    clock.set(started).unwrap();
    if traffic != Traffic::PointerOnly {
        tasks.spawn(video_source(
            Arc::clone(&host),
            started,
            profile.seconds,
            load,
        ));
        tasks.spawn(audio_source(Arc::clone(&host), started, profile.seconds));
    }
    let mut motion = Motion::default();
    let mut pointer_tick = interval(Duration::from_nanos(1_000_000_000 / 60));
    pointer_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut input_tick = interval(Duration::from_millis(100));
    input_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut stats_tick = interval(Duration::from_millis(250));
    stats_tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    let mut sent = Vec::new();
    let mut input_micros = Vec::new();
    let mut measurements = VideoMeasurements::default();
    let mut audio_packets = 0;
    let mut rates = Vec::new();
    // Drain the finite tail so losses are not confused with packets still in flight.
    let end = tokio::time::sleep(Duration::from_secs(profile.seconds + 2));
    tokio::pin!(end);
    loop {
        tokio::select! {
            _ = &mut end => break,
            completed = tasks.join_next(), if !tasks.is_empty() => {
                completed.unwrap().expect("media producer or UDP proxy panicked");
            },
            _ = pointer_tick.tick(), if traffic != Traffic::Media && started.elapsed().as_secs() < profile.seconds => {
                motion.send(&viewer, started, traffic).await;
            },
            _ = input_tick.tick(), if traffic != Traffic::PointerOnly && started.elapsed() < Duration::from_secs(profile.seconds) => {
                let id = sent.len();
                sent.push(started.elapsed().as_micros() as u64);
                viewer.send_desktop_action(&format!("{{\"type\":\"releaseAll\",\"sample\":{id}}}")).await.unwrap();
            },
            _ = stats_tick.tick() => rates.push((started.elapsed().as_millis() as u64, *target.borrow() as u64)),
            event = host.next_event() => match event.unwrap().unwrap() {
                PeerEvent::Data { label, data, is_string } if label == "deskfleet-pointer" => {
                    motion.receive(&data, is_string, started.elapsed());
                },
                PeerEvent::Data { label, data, .. } if label == INPUT => {
                    let id = serde_json::from_slice::<serde_json::Value>(&data).unwrap()["sample"].as_u64().unwrap() as usize;
                    assert_eq!(id, input_micros.len(), "reliable input lost order");
                    input_micros.push(started.elapsed().as_micros() as u64 - sent[id]);
                },
                PeerEvent::Error { message, .. } => panic!("host transport: {message}"),
                PeerEvent::StateChanged(PeerState::Failed) => panic!("host transport failed"),
                _ => {},
            },
            event = viewer.next_event() => match event.unwrap().unwrap() {
                PeerEvent::Error { message, .. } => panic!("viewer transport: {message}"),
                PeerEvent::StateChanged(PeerState::Failed) => panic!("viewer transport failed"),
                _ => {},
            },
            packet = video.next_packet() => measurements.packet(packet.unwrap().unwrap(), started.elapsed()),
            packet = audio.next_packet() => { packet.unwrap().unwrap(); audio_packets += 1; },
        }
    }
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
    viewer.close().await.unwrap();
    host.close().await.unwrap();
    input_micros.sort_unstable();
    let p95 = input_micros
        .get(input_micros.len().saturating_sub(1) * 95 / 100)
        .map(|value| *value as f64 / 1000.);
    let mut timeline = vec![0];
    timeline.extend(
        measurements
            .complete_ms
            .iter()
            .copied()
            .filter(|ms| *ms <= profile.seconds * 1000),
    );
    timeline.push(profile.seconds * 1000);
    let (longest_gap, gap_start) = timeline
        .windows(2)
        .map(|pair| (pair[1] - pair[0], pair[0]))
        .max()
        .unwrap();
    let (mut downshift, mut upshift, mut restored) = (None, None, None);
    if let Some((drop_at, restore_at, low)) = profile.shape.step {
        downshift = rates
            .iter()
            .find(|(ms, bps)| {
                *ms >= drop_at * 1000 && *ms < restore_at * 1000 && *bps <= low * 5 / 4
            })
            .map(|(ms, _)| ms - drop_at * 1000);
        upshift = rates
            .iter()
            .find(|(ms, bps)| {
                *ms >= restore_at * 1000 && *ms < profile.seconds * 1000 && *bps >= low * 3 / 2
            })
            .map(|(ms, _)| ms - restore_at * 1000);
        restored = measurements
            .payload_per_second
            .iter()
            .enumerate()
            .find(|(second, bytes)| {
                *second as u64 >= restore_at
                    && (*second as u64) < profile.seconds
                    && **bytes * 8 >= low * 6 / 5
            })
            .map(|(second, _)| (second as u64 + 1 - restore_at) * 1000);
    }
    measurements
        .payload_per_second
        .resize(profile.seconds as usize, 0);
    let video_payload_bps_by_second: Vec<_> = measurements
        .payload_per_second
        .into_iter()
        .map(|bytes| bytes * 8)
        .collect();
    Report {
        profile: profile.name,
        seed: SEED,
        seconds: profile.seconds,
        link: profile.shape,
        fps: load.fps(),
        feedback_delay,
        complete_rtp_access_units: measurements.complete_ms.len(),
        rtp_marker_deliveries: measurements.markers,
        first_complete_access_unit_ms: measurements.complete_ms.first().copied(),
        longest_complete_access_unit_gap_ms: longest_gap,
        longest_complete_access_unit_gap_start_ms: gap_start,
        video_rtp_payload_goodput_bps: video_payload_bps_by_second.iter().sum::<u64>()
            / profile.seconds,
        video_payload_bps_by_second,
        audio_packets,
        reliable_inputs_sent: sent.len(),
        reliable_inputs_received: input_micros.len(),
        reliable_input_p95_ms: p95,
        pointer: (traffic != Traffic::Media).then(|| motion.report(profile.seconds)),
        downshift_estimate_ms: downshift,
        upshift_estimate_ms: upshift,
        restored_video_goodput_ms: restored,
        target_samples: rates,
        host_to_viewer: down.lock().clone(),
        viewer_to_host: up.lock().clone(),
    }
}

fn assert_delivery(report: &Report) {
    eprintln!(
        "weak_network_matrix {}",
        serde_json::to_string(report).unwrap()
    );
    assert!(
        report.complete_rtp_access_units >= 10,
        "no sustained complete RTP pictures"
    );
    assert!(report.audio_packets >= 20, "audio starved behind video");
    assert_eq!(
        report.reliable_inputs_received, report.reliable_inputs_sent,
        "reliable input did not drain"
    );
    assert!(
        report.reliable_input_p95_ms.is_some_and(|ms| ms < 1_500.),
        "input lost responsiveness"
    );
    assert!(report.video_rtp_payload_goodput_bps > 10_000);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn mixed_network_smoke_keeps_video_audio_and_input_live() {
    let report = timeout(
        Duration::from_secs(30),
        run(Profile {
            name: "smoke-2mbps",
            seconds: 4,
            shape: Shape {
                bandwidth_bps: 2_000_000,
                delay_ms: 20,
                jitter_ms: 5,
                loss_basis_points: 50,
                queue_ms: 150,
                step: None,
            },
        }),
    )
    .await
    .unwrap();
    assert_delivery(&report);
    assert!(
        report
            .first_complete_access_unit_ms
            .is_some_and(|ms| ms < 2_000)
    );
    assert!(report.longest_complete_access_unit_gap_ms < 2_000);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "25-second bandwidth step with independent packet reordering"]
async fn mixed_network_reordering() {
    let profile = Profile {
        name: "12-to-2-to-12mbps-reordered",
        seconds: 25,
        shape: Shape {
            bandwidth_bps: 12_000_000,
            delay_ms: 40,
            jitter_ms: 10,
            loss_basis_points: 50,
            queue_ms: 250,
            step: Some((5, 15, 2_000_000)),
        },
    };
    let report = timeout(Duration::from_secs(50), run(profile))
        .await
        .unwrap();
    assert_delivery(&report);
    assert!(
        report.upshift_estimate_ms.is_some(),
        "stuck after reordering"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "115-second seeded bandwidth/loss/delay matrix; see module run command"]
async fn mixed_network_matrix() {
    let base = Shape {
        bandwidth_bps: 12_000_000,
        delay_ms: 20,
        jitter_ms: 0,
        loss_basis_points: 10,
        queue_ms: 250,
        step: None,
    };
    for profile in [
        Profile {
            name: "12mbps-40ms-rtt-0.1pct",
            seconds: 18,
            shape: base,
        },
        Profile {
            name: "5mbps-80ms-rtt-0.5pct",
            seconds: 18,
            shape: Shape {
                bandwidth_bps: 5_000_000,
                delay_ms: 40,
                loss_basis_points: 50,
                ..base
            },
        },
        Profile {
            name: "2mbps-80ms-rtt-0.5pct",
            seconds: 18,
            shape: Shape {
                bandwidth_bps: 2_000_000,
                delay_ms: 40,
                loss_basis_points: 50,
                ..base
            },
        },
        Profile {
            name: "1mbps-120ms-rtt-1pct",
            seconds: 18,
            shape: Shape {
                bandwidth_bps: 1_000_000,
                delay_ms: 60,
                loss_basis_points: 100,
                ..base
            },
        },
        Profile {
            name: "500kbps-150ms-rtt-2pct",
            seconds: 18,
            shape: Shape {
                bandwidth_bps: 500_000,
                delay_ms: 75,
                loss_basis_points: 200,
                ..base
            },
        },
        Profile {
            name: "12-to-2-to-12mbps-80ms-rtt-0.5pct",
            seconds: 25,
            shape: Shape {
                bandwidth_bps: 12_000_000,
                delay_ms: 40,
                loss_basis_points: 50,
                step: Some((5, 15, 2_000_000)),
                ..base
            },
        },
    ] {
        let report = timeout(Duration::from_secs(profile.seconds + 25), run(profile))
            .await
            .unwrap();
        assert_delivery(&report);
        if profile.shape.step.is_some() {
            assert!(
                report.downshift_estimate_ms.is_some(),
                "GCC did not adapt to the bandwidth drop"
            );
            assert!(
                report.upshift_estimate_ms.is_some(),
                "GCC did not recover after bandwidth returned"
            );
        }
    }
}
