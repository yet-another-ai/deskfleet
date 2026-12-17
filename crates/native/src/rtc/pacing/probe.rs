//! Media-only counterpart of WebRTC's BitrateProber. The packetizer owns RTP
//! sequence numbers, so a probe can only use real packets already in the FIFO.

use super::super::sample_track::{MAX_PADDED_PACKETS, RTP_MTU};
use super::QueuedPacket;
use goog_cc::transport::{PacedPacketInfo, ProbeClusterConfig};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

const MAX_PENDING: usize = 5;
const REQUEST_LIFETIME: Duration = Duration::from_secs(5);
pub(super) const MAX_DELAY: Duration = Duration::from_millis(10);

struct Cluster {
    requested: Instant,
    info: PacedPacketInfo,
    burst_bytes: usize,
    padded_packets: Option<usize>,
    sent_bursts: i64,
    start: Option<Instant>,
}

impl Cluster {
    fn new(now: Instant, config: ProbeClusterConfig) -> Self {
        let rate = config.target_data_rate;
        let mut info = PacedPacketInfo::new(
            config.id,
            i64::from(config.target_probe_count),
            (rate * config.target_duration).bytes(),
        );
        info.send_bitrate = rate;
        // Count whole packets per burst. RFC 8285 extension padding brings
        // short fragments up to the MTU only when they actually probe.
        let burst_bytes = (rate * config.min_probe_delta).bytes() as usize;
        let packets_per_burst = burst_bytes.div_ceil(RTP_MTU).max(1);
        let bursts = (info.probe_cluster_min_bytes as usize)
            .div_ceil(packets_per_burst * RTP_MTU)
            .max(config.target_probe_count as usize);
        let packets = packets_per_burst * bursts;
        Self {
            requested: now,
            info,
            burst_bytes,
            padded_packets: (packets <= MAX_PADDED_PACKETS).then_some(packets),
            sent_bursts: 0,
            start: None,
        }
    }

    fn complete(&self, bursts: i64, bytes: i64) -> bool {
        bursts >= self.info.probe_cluster_min_probes && bytes >= self.info.probe_cluster_min_bytes
    }

    // A sample receipt gates the next frame. Require the entire cluster
    // before starting, or an idle gap would look like a slow link. Large
    // clusters (e.g. PyroWave) use only the original media bytes.
    fn burst_packets(&self, packets: &VecDeque<QueuedPacket>) -> Option<usize> {
        if let Some(count) = self.padded_packets {
            return (packets.len() >= count).then_some(self.burst_bytes.div_ceil(RTP_MTU).max(1));
        }

        let mut total = self.info.probe_cluster_bytes_sent;
        if packets.len() * RTP_MTU < (self.info.probe_cluster_min_bytes - total).max(0) as usize {
            return None;
        }
        let mut bursts = self.sent_bursts;
        let mut bytes = 0;
        let mut first_burst = None;
        for (index, packet) in packets.iter().enumerate() {
            bytes += packet.bytes;
            if bytes >= self.burst_bytes {
                first_burst.get_or_insert(index + 1);
                bursts += 1;
                total += bytes as i64;
                if self.complete(bursts, total) {
                    return first_burst;
                }
                bytes = 0;
            }
        }
        None
    }
}

pub(super) struct Burst {
    pub(super) due: Instant,
    pub(super) count: usize,
    pub(super) pad: bool,
    pub(super) info: PacedPacketInfo,
}

#[derive(Default)]
pub(super) struct Prober {
    clusters: VecDeque<Cluster>,
    next: Option<Instant>,
}

impl Prober {
    pub(super) fn request(&mut self, now: Instant, configs: Vec<ProbeClusterConfig>) {
        for config in configs {
            if self.clusters.len() == MAX_PENDING {
                self.clusters.pop_front();
            }
            self.clusters.push_back(Cluster::new(now, config));
        }
    }

    pub(super) fn expire(&mut self, now: Instant) {
        while let Some(cluster) = self.clusters.front() {
            let late =
                cluster.start.is_some() && self.next.is_some_and(|due| now > due + MAX_DELAY);
            if !late && now <= cluster.requested + REQUEST_LIFETIME {
                break;
            }
            self.clusters.pop_front();
            self.next = None;
        }
    }

    pub(super) fn requested_bytes(&self) -> Option<usize> {
        Some(self.clusters.front()?.padded_packets? * RTP_MTU)
    }

    pub(super) fn next_burst(&self, packets: &VecDeque<QueuedPacket>) -> Option<Burst> {
        let cluster = self.clusters.front()?;
        Some(Burst {
            due: self
                .next
                .unwrap_or(cluster.requested)
                .max(packets.front()?.message.now),
            count: cluster.burst_packets(packets)?,
            pad: cluster.padded_packets.is_some(),
            info: cluster.info,
        })
    }

    /// Called once per due burst. Use the cumulative size since the start to
    /// avoid accumulating timer and packet rounding errors across the cluster.
    pub(super) fn sent(&mut self, now: Instant, burst: Burst) {
        let cluster = self.clusters.front_mut().expect("probe due");
        let start = *cluster.start.get_or_insert(now);
        if let Some(remaining) = &mut cluster.padded_packets {
            *remaining -= burst.count;
        }
        cluster.sent_bursts += 1;
        cluster.info = burst.info;
        let total = cluster.info.probe_cluster_bytes_sent;
        let elapsed =
            Duration::from_secs_f64(total as f64 * 8.0 / cluster.info.send_bitrate.bps_float());
        self.next = Some(start + elapsed);
        if cluster.complete(cluster.sent_bursts, total) {
            self.clusters.pop_front();
            if self.clusters.is_empty() {
                self.next = None;
            }
        }
    }
}
