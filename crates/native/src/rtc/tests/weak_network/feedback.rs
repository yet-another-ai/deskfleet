//! A fast forward path and delayed RTCP feedback must not look like a slow uplink.
//! Run the full comparison with `cargo test -p deskfleet-native --lib desktop_feedback_matrix -- --ignored --nocapture`.

use super::{
    Duration, FeedbackDelay, Profile, Report, Shape, Traffic, VideoLoad, assert_delivery,
    run_scenario, timeout,
};

enum Case {
    Feedback(FeedbackDelay),
    Bottleneck,
    StaticThenBusy,
}

async fn desktop(name: &'static str, seconds: u64, case: Case) -> Report {
    let (load, feedback, step) = match case {
        Case::Feedback(delay) => (VideoLoad::Uniform(60), delay, None),
        Case::Bottleneck => (
            VideoLoad::Uniform(60),
            FeedbackDelay::None,
            Some((5, 15, 2_000_000)),
        ),
        Case::StaticThenBusy => (VideoLoad::StaticThenBusy, FeedbackDelay::None, None),
    };
    let profile = Profile {
        name,
        seconds,
        shape: Shape {
            bandwidth_bps: 50_000_000,
            delay_ms: 40,
            jitter_ms: 0,
            loss_basis_points: 0,
            queue_ms: 150,
            step,
        },
    };
    let report = timeout(
        Duration::from_secs(seconds + 25),
        run_scenario(profile, Traffic::Media, load, feedback),
    )
    .await
    .unwrap();
    assert_delivery(&report);
    if step.is_none() {
        assert_eq!(report.host_to_viewer.queue_drops, 0);
    }
    if !matches!(feedback, FeedbackDelay::None) {
        assert!(report.viewer_to_host.delayed_feedback >= 2);
    }
    report
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn periodic_feedback_delay_does_not_collapse_video_rate() {
    let report = desktop("twcc-periodic", 7, Case::Feedback(FeedbackDelay::Periodic)).await;
    // The fixture tops out near 6.3 Mbps. Average over the last three
    // seconds to tolerate startup probes and individual scheduler stalls.
    assert!(report.video_payload_bps_by_second[4..].iter().sum::<u64>() > 3 * 3_000_000);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "manual reverse-path delay and bottleneck comparison"]
async fn desktop_feedback_matrix() {
    let steady = desktop("twcc-steady", 14, Case::Feedback(FeedbackDelay::None)).await;
    let periodic = desktop("twcc-periodic", 14, Case::Feedback(FeedbackDelay::Periodic)).await;
    let step = desktop("twcc-step", 14, Case::Feedback(FeedbackDelay::Step)).await;
    let bottleneck = desktop("bandwidth-step", 25, Case::Bottleneck).await;
    let resume = desktop("static-then-busy", 20, Case::StaticThenBusy).await;

    // A final average alone misses the transient collapse after the step.
    let after_step = |r: &Report| r.video_payload_bps_by_second[4..9].iter().sum::<u64>();
    assert!(after_step(&steady) > 5 * 3_000_000);
    assert!(after_step(&periodic) > after_step(&steady) * 3 / 4);
    assert!(after_step(&step) > after_step(&steady) * 3 / 4);
    assert!(bottleneck.downshift_estimate_ms.is_some());
    assert!(bottleneck.upshift_estimate_ms.is_some());
    assert!(bottleneck.restored_video_goodput_ms.is_some());
    // Ten seconds of small updates keep the sender application-limited.
    // Allow five seconds to discover available capacity after the scene change.
    assert!(
        resume.video_payload_bps_by_second[5..10]
            .iter()
            .sum::<u64>()
            < 5 * 150_000
    );
    assert!(resume.video_payload_bps_by_second[15..].iter().sum::<u64>() > 5 * 3_000_000);
}
