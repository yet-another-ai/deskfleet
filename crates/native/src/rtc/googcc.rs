//! One sender-side GoogCC instance per video peer. The controller owns all
//! rate decisions. The interceptors supply timed sends, TWCC and process ticks.

mod history;
mod transport;

use std::collections::HashMap;
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use circular_buffer::FixedCircularBuffer;
use goog_cc::{
    GoogCcConfig, GoogCcNetworkController,
    network_control::{NetworkControllerConfig, NetworkControllerInterface},
    transport::{
        NetworkAvailability, NetworkControlUpdate, PacedPacketInfo, ProbeClusterConfig,
        ProcessInterval, StreamsConfig, TargetRateConstraints,
    },
    units::{DataRate, TimeDelta, Timestamp},
};
use parking_lot::Mutex;
use rtc::interceptor::Acknowledgement;
use tokio::sync::watch;

use super::{INITIAL_BITRATE_BPS, PYROWAVE_INITIAL_BITRATE_BPS, VideoCodec};
use history::History;
use transport::Transport;

type ProbeKey = (Instant, u32, u16);

pub(super) const MAX_PENDING_PROBES: usize = 5;
type ProbeRequests = FixedCircularBuffer<ProbeClusterConfig, MAX_PENDING_PROBES>;

#[derive(Default)]
struct Output {
    pacing_bps: f64,
    probes: ProbeRequests,
    feedback_rtt: Option<Duration>,
    // Only probe packets need metadata between the pacer and the TWCC writer.
    released: HashMap<ProbeKey, PacedPacketInfo>,
}

#[derive(Clone)]
pub(super) struct PacingControl(Arc<Mutex<Output>>);

impl PacingControl {
    fn publish_pacing(&self, update: NetworkControlUpdate) {
        if update.pacer_config.is_none() && update.probe_cluster_configs.is_empty() {
            return;
        }
        let mut out = self.0.lock();
        if let Some(pacer) = update.pacer_config {
            out.pacing_bps = pacer.data_rate().bps_float();
        }
        // Several controller updates can precede one pacer refresh. Keep
        // probe requests in order, with the same eviction policy as Prober.
        out.probes.extend(update.probe_cluster_configs);
    }

    pub(super) fn take_pacing(&self) -> (f64, Option<ProbeRequests>, Option<Duration>) {
        let mut out = self.0.lock();
        // Most refreshes only read the rate and RTT. Move the inline buffer
        // out of the lock only when a probe was actually requested.
        let probes = (!out.probes.is_empty()).then(|| std::mem::take(&mut out.probes));
        (out.pacing_bps, probes, out.feedback_rtt)
    }

    pub(super) fn probe_sent(&self, now: Instant, ssrc: u32, seq: u16, info: PacedPacketInfo) {
        self.0.lock().released.insert((now, ssrc, seq), info);
    }
}

struct Departure {
    now: Instant,
    seq: u16,
    audio: bool,
    repair: bool,
    bytes: usize,
    info: PacedPacketInfo,
}

struct Batch {
    now: Instant,
    sent: Vec<Departure>,
    feedback: Vec<Acknowledgement>,
    process: bool,
}

fn interval() -> Duration {
    Duration::from_millis(GoogCcNetworkController::get_process_interval().ms() as u64)
}

// The first 1.65 Mb/s cluster spaces 1200-byte packets about 5.8 ms
// apart. A 15.6 ms timer tick can exceed the 10 ms probe lateness limit
// before enough packets leave to measure the link.
#[cfg(windows)]
#[allow(unsafe_code)]
fn request_pacing_timer() -> Option<impl Drop> {
    use windows::Win32::Media::{TIMERR_NOERROR, timeBeginPeriod, timeEndPeriod};

    struct TimerPeriod;
    impl Drop for TimerPeriod {
        fn drop(&mut self) {
            // SAFETY: each guard pairs one successful request with the same period.
            unsafe { timeEndPeriod(1) };
        }
    }

    // SAFETY: the API takes a period in milliseconds and no pointers.
    if unsafe { timeBeginPeriod(1) } == TIMERR_NOERROR {
        Some(TimerPeriod)
    } else {
        tracing::warn!("Windows declined the 1 ms desktop pacing timer");
        None
    }
}

pub(super) fn start(
    codec: Option<VideoCodec>,
) -> std::io::Result<(Transport, PacingControl, watch::Receiver<f64>)> {
    let pyro = codec == Some(VideoCodec::PyroWave);
    let (initial, min, max, pacing) = if pyro {
        (PYROWAVE_INITIAL_BITRATE_BPS, 50_000_000, 500_000_000, 2.5)
    } else {
        (INITIAL_BITRATE_BPS, 100_000, 100_000_000, 1.1)
    };
    let at_time = Timestamp::zero();
    let mut config = NetworkControllerConfig {
        constraints: TargetRateConstraints {
            at_time,
            starting_rate: Some(DataRate::from_bits_per_sec(initial.into())),
            min_data_rate: Some(DataRate::from_bits_per_sec(min)),
            max_data_rate: Some(DataRate::from_bits_per_sec(max)),
        },
        stream_based_config: StreamsConfig {
            at_time,
            requests_alr_probing: Some(true),
            pacing_factor: Some(pacing),
            ..Default::default()
        },
        ..Default::default()
    };
    // The encoder and audio allocations reserve overhead and repair headroom.
    // Allow ALR probing while that reservation leaves transport capacity idle.
    config
        .field_trials
        .alr_detector_parameters
        .bandwidth_usage_ratio = 1.0;
    // A second immediate startup cluster leaves a full frame queue in
    // pacing debt. Let GoogCC's exponential probing request the next rate
    // after the first probe has crossed the path.
    config.field_trials.probing_configuration.p2 = 0.0;
    // A short, jittered link can understate a single burst. Use the same
    // scale as startup and let the controller retry in an ALR.
    config.field_trials.probing_configuration.alr_scale = 3.0;
    config.field_trials.probing_configuration.alr_interval = TimeDelta::from_seconds(2);
    // In 0.1.4 the periodic pushback path substitutes the window size for
    // outstanding bytes. It can repeatedly cut the rate on a silent desktop.
    // Leave admission to the bounded media queue until that path is fixed.
    config.field_trials.congestion_window.queue_size_ms = 0;
    let (target, rx) = watch::channel(f64::from(initial));
    let output = PacingControl(Arc::new(Mutex::new(Output {
        pacing_bps: f64::from(initial) * pacing,
        ..Default::default()
    })));
    let controller = output.clone();
    // goog_cc 0.1.4 owns a non-Send estimator. Construct and drop it on one
    // thread. The peer batches sends until feedback or the next process tick.
    // Dropping the transport closes its only sender and ends the worker.
    let (tx, batches) = mpsc::sync_channel::<Batch>(8);
    std::thread::Builder::new()
        .name("desktop-googcc".into())
        .spawn(move || run(config, batches, controller, target))?;
    Ok((Transport::new(tx, output.clone()), output, rx))
}

fn run(
    config: NetworkControllerConfig,
    batches: mpsc::Receiver<Batch>,
    controller: PacingControl,
    target: watch::Sender<f64>,
) {
    let at_time = config.constraints.at_time;
    let mut batches = batches.into_iter().peekable();
    let Some(first) = batches.peek() else { return };
    #[cfg(windows)]
    let _timer = request_pacing_timer();
    let epoch = first.sent.first().map_or(first.now, |packet| packet.now);
    let mut cc = GoogCcNetworkController::new(
        config,
        GoogCcConfig {
            feedback_only: true,
        },
    );
    let mut history = History::new(epoch);
    let publish = |update: NetworkControlUpdate| {
        if let Some(rate) = update.target_rate {
            let next = rate.target_rate.bps_float();
            tracing::debug!(
                target_bps = next,
                stable_bps = rate.stable_target_rate.bps(),
                loss = rate.network_estimate.loss_rate_ratio,
                rtt = ?rate.network_estimate.round_trip_time,
                probes = update.probe_cluster_configs.len(),
                "desktop GoogCC target"
            );
            target.send_if_modified(|current| {
                let changed = *current != next;
                *current = next;
                changed
            });
        }
        controller.publish_pacing(update);
    };
    publish(cc.on_process_interval(ProcessInterval {
        at_time,
        pacer_queue: None,
    }));
    publish(cc.on_network_availability(NetworkAvailability {
        at_time,
        network_available: true,
    }));
    for batch in batches {
        for packet in batch.sent {
            publish(cc.on_sent_packet(history.send(packet)));
        }
        if !batch.feedback.is_empty()
            && let Some((report, rtt)) = history.feedback(batch.now, batch.feedback)
        {
            controller.0.lock().feedback_rtt = Some(rtt);
            publish(cc.on_transport_packets_feedback(report));
        }
        if batch.process {
            history.expire(batch.now);
            publish(cc.on_process_interval(ProcessInterval {
                at_time: history.timestamp(batch.now),
                pacer_queue: None,
            }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pacing_refresh_drains_pending_probes_once_in_request_order() {
        let control = PacingControl(Default::default());
        let publish = |ids: &[i32]| {
            control.publish_pacing(NetworkControlUpdate {
                probe_cluster_configs: ids
                    .iter()
                    .map(|&id| ProbeClusterConfig {
                        id,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            });
        };
        let take = || {
            control
                .take_pacing()
                .1
                .into_iter()
                .flatten()
                .map(|probe| probe.id)
                .collect::<Vec<_>>()
        };

        publish(&[1]);
        publish(&[2, 3]);
        assert_eq!(take(), [1, 2, 3]);
        assert!(take().is_empty());

        publish(&[4, 5, 6]);
        publish(&[7, 8, 9]);
        assert_eq!(take(), [5, 6, 7, 8, 9]);
    }
}
