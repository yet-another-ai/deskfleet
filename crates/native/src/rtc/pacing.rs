//! Google-style pacing with complete-sample backpressure. The next sample
//! waits for the last fragment's release, so an IDR can never overflow a
//! fixed-size packet FIFO. Only original video participates in probes.

mod probe;

use super::googcc::PacingControl;
use super::sample_track::pad_probe;
use goog_cc::transport::{PacedPacketInfo, ProbeClusterConfig};
use parking_lot::Mutex;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rtc::interceptor::{
    Attribute, Interceptor, Packet, StreamInfo, TaggedInterceptorEvent, TaggedPacket,
};
use rtc::rtp::header::{EXTENSION_PROFILE_ONE_BYTE, EXTENSION_PROFILE_TWO_BYTE, Header};
use rtc::sansio::Protocol;
use rtc::shared::marshal::MarshalSize;
use tokio::sync::oneshot;
use webrtc::error::Error;

// WebRTC's PacerConfig default window and PacingController limits. The
// goog_cc crate uses a one-second denominator to express its rate.
const BURST_WINDOW: Duration = Duration::from_millis(40);
const MAX_BURST_BYTES: f64 = 63_000.0;
const MAX_DEBT: Duration = Duration::from_millis(500);
#[cfg(any(feature = "host", test))]
const MAX_PENDING_TIME: Duration = Duration::from_millis(150);

struct Receipt {
    sequence: u16,
    released: oneshot::Sender<()>,
}

struct State {
    receipts: HashMap<u32, Receipt>,
    pending_bytes: usize,
    oldest: Option<Instant>,
    pacing_bps: f64,
    probe_bytes: Option<usize>,
    keyframe: Option<Instant>,
}

/// Shared only by one peer's media tracks and capture worker.
#[derive(Clone)]
pub(super) struct PacingHandle(Arc<Mutex<State>>);

impl PacingHandle {
    pub(super) fn probe_bytes(&self) -> Option<usize> {
        self.0.lock().probe_bytes
    }

    #[cfg(any(feature = "host", test))]
    pub(super) fn begin_keyframe(&self) {
        self.0.lock().keyframe = Some(Instant::now());
    }

    /// Register before writing the sample's packets. The sample track holds its
    /// packetizer lock until this receipt resolves, so one waiter per SSRC is enough.
    pub(super) fn prepare_sample(&self, ssrc: u32, last_sequence: u16) -> oneshot::Receiver<()> {
        let (released, receipt) = oneshot::channel();
        self.0.lock().receipts.insert(
            ssrc,
            Receipt {
                sequence: last_sequence,
                released,
            },
        );
        receipt
    }

    /// Pause raw-frame submission, preserving the encoded reference chain. Both
    /// queued duration and actual age matter when feedback cuts the send rate.
    #[cfg(any(feature = "host", test))]
    pub(super) fn is_congested(&self) -> bool {
        let state = self.0.lock();
        state.pending_bytes as f64 * 8.0 / state.pacing_bps >= MAX_PENDING_TIME.as_secs_f64()
            || state
                .oldest
                .is_some_and(|oldest| oldest.elapsed() >= MAX_PENDING_TIME)
    }
}

struct QueuedPacket {
    message: TaggedPacket,
    bytes: usize,
}

#[derive(Clone, Copy)]
struct LocalStream {
    audio: bool,
    twcc: Option<u8>,
}

// rtc-rtp chooses a profile from the extension length alone. TWCC is two
// bytes long even when its negotiated ID requires RFC 8285 two-byte headers.
// Reserve its slot before padding. The downstream TWCC writer still owns
// sequencing and will replace the slot at release, including on NACKs.
fn reserve_wide_twcc(header: &mut Header, id: u8) -> Result<(), Error> {
    if !header.extension || header.extension_profile == EXTENSION_PROFILE_ONE_BYTE {
        header.extension = true;
        header.extension_profile = EXTENSION_PROFILE_TWO_BYTE;
        // Each existing element (e.g. MID) now uses one more header octet.
        header.extensions_padding = header
            .extensions_padding
            .saturating_sub(header.extensions.len());
    }
    if header.extension_profile == EXTENSION_PROFILE_TWO_BYTE {
        header.set_extension(id, bytes::Bytes::from_static(&[0, 0]))?;
    }
    Ok(())
}

/// Charge sends against the current pacing rate. A burst can exceed its
/// allowance by one packet. The next burst waits for the whole debt to drain.
struct MediaDebt {
    at: Option<Instant>,
    bytes: f64,
    bps: f64,
}

impl MediaDebt {
    fn burst_bytes(&self) -> f64 {
        (self.bps * BURST_WINDOW.as_secs_f64() / 8.0).min(MAX_BURST_BYTES)
    }

    fn duration(&self, bytes: f64) -> Duration {
        Duration::from_secs_f64(bytes * 8.0 / self.bps)
    }

    fn advance(&mut self, now: Instant) {
        let at = self.at.get_or_insert(now);
        if now > *at {
            self.bytes = (self.bytes - (now - *at).as_secs_f64() * self.bps / 8.0).max(0.0);
            *at = now;
        }
    }

    fn charge(&mut self, bytes: usize) {
        self.bytes += bytes as f64;
        self.limit_debt();
    }

    fn set_rate(&mut self, now: Instant, rate: f64) {
        // Elapsed time belongs to the old rate.
        self.advance(now);
        self.bps = rate;
        self.limit_debt();
    }

    fn limit_debt(&mut self) {
        self.bytes = self.bytes.min(self.bps * MAX_DEBT.as_secs_f64() / 8.0);
    }

    fn next(&self) -> Instant {
        let at = self.at.expect("video enqueue initializes pacing time");
        if self.bytes < self.burst_bytes() {
            at
        } else {
            at + self.duration(self.bytes)
        }
    }
}

/// Install at Slot::Pacer, before TWCC numbering and send-history recording.
pub(super) struct DesktopPacer {
    handle: PacingHandle,
    controller: Option<PacingControl>,
    debt: MediaDebt,
    prober: probe::Prober,
    writing_sample: bool,
    queued: VecDeque<QueuedPacket>,
    released: VecDeque<(QueuedPacket, Instant, PacedPacketInfo)>,
    incoming: VecDeque<TaggedPacket>,
    streams: HashMap<u32, LocalStream>,
    bypass: VecDeque<TaggedPacket>,
    repairs: super::repair::Repairs,
    feedback_rtt: Option<Duration>,
}

impl DesktopPacer {
    pub(super) fn new(initial_bps: f64) -> (Self, PacingHandle) {
        let pacing_bps = initial_bps.max(1.0);
        let handle = PacingHandle(Arc::new(Mutex::new(State {
            receipts: HashMap::new(),
            pending_bytes: 0,
            oldest: None,
            pacing_bps,
            probe_bytes: None,
            keyframe: None,
        })));
        (
            Self {
                handle: handle.clone(),
                controller: None,
                debt: MediaDebt {
                    at: None,
                    bytes: 0.0,
                    bps: pacing_bps,
                },
                prober: Default::default(),
                writing_sample: false,
                queued: VecDeque::new(),
                released: VecDeque::new(),
                incoming: VecDeque::new(),
                streams: HashMap::new(),
                bypass: VecDeque::new(),
                repairs: Default::default(),
                feedback_rtt: None,
            },
            handle,
        )
    }

    pub(super) fn with_controller(mut self, controller: PacingControl) -> Self {
        self.controller = Some(controller);
        self.refresh(Instant::now());
        self
    }

    fn refresh(&mut self, now: Instant) {
        let previous = self.prober.requested_bytes();
        if let Some(controller) = &self.controller {
            let (rate, probes, rtt) = controller.take_pacing();
            self.feedback_rtt = rtt;
            if rate != self.debt.bps {
                self.debt.set_rate(now, rate);
                self.handle.0.lock().pacing_bps = rate;
            }
            if let Some(probes) = probes {
                self.request_probes(now, probes);
            }
        }
        self.prober.expire(now);
        if previous != self.prober.requested_bytes() {
            self.handle.0.lock().probe_bytes = self.prober.requested_bytes();
        }
    }

    fn request_probes(
        &mut self,
        now: Instant,
        probes: impl IntoIterator<Item = ProbeClusterConfig>,
    ) {
        // Only video leaves via the probe queue. Audio alone can start the
        // controller but cannot supply feedback for a video probe.
        if self.streams.values().any(|s| !s.audio && s.twcc.is_some()) {
            self.prober.request(now, probes);
        }
    }

    fn release(&mut self, now: Instant, info: PacedPacketInfo, pad: bool) -> usize {
        let mut packet = self.queued.pop_front().expect("packet ready to release");
        let bytes = if pad && let Packet::Rtp(rtp) = &mut packet.message.message.packet {
            pad_probe(rtp)
        } else {
            packet.bytes
        };
        self.debt.charge(bytes);
        self.released.push_back((packet, now, info));
        bytes
    }

    fn media_due(&self) -> Instant {
        let due = self.debt.next();
        // Let an in-progress sample supply the remaining probe fragments.
        // A short sample still goes out normally as soon as its last packet
        // arrives. Bound the wait if a write is interrupted mid-sample.
        if self.writing_sample
            && self.prober.requested_bytes().is_some()
            && let Some(first) = self.queued.front()
        {
            return due.max(first.message.now + probe::MAX_DELAY);
        }
        due
    }
}

pub(super) fn is_audio_stream(info: &StreamInfo) -> bool {
    info.mime_type
        .split('/')
        .next()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("audio"))
}

impl Drop for DesktopPacer {
    fn drop(&mut self) {
        // The peer can still own the handle after its transport driver exits.
        // Close pending receipts so their writers do not wait for absent timers.
        let mut state = self.handle.0.lock();
        state.receipts.clear();
        state.pending_bytes = 0;
        state.oldest = None;
        state.probe_bytes = None;
    }
}

impl Protocol<TaggedPacket, TaggedPacket, TaggedInterceptorEvent> for DesktopPacer {
    type Rout = TaggedPacket;
    type Wout = TaggedPacket;
    type Eout = TaggedInterceptorEvent;
    type Error = Error;
    type Time = Instant;

    fn handle_read(&mut self, message: TaggedPacket) -> Result<(), Error> {
        // The transport target in TargetBitrateChanged is not the pacing rate.
        self.refresh(message.now);
        self.incoming.push_back(message);
        Ok(())
    }

    fn poll_read(&mut self) -> Option<TaggedPacket> {
        self.incoming.pop_front()
    }

    fn handle_write(&mut self, mut message: TaggedPacket) -> Result<(), Error> {
        let retransmission = message.message.has(&Attribute::Retransmission);
        let Packet::Rtp(packet) = &mut message.message.packet else {
            self.bypass.push_back(message);
            return Ok(());
        };
        if let Some(stream) = self.streams.get(&packet.header.ssrc) {
            if let Some(id) = stream.twcc.filter(|&id| id > 14) {
                reserve_wide_twcc(&mut packet.header, id)?;
            }
            // Do not head-of-line block Opus behind a video keyframe.
            if stream.audio {
                self.bypass.push_back(message);
                return Ok(());
            }
        }
        let bytes = packet.marshal_size();
        if self.queued.is_empty() {
            self.refresh(message.now);
            // An empty queue repays debt but never banks unused bandwidth.
            self.debt.advance(message.now);
        }
        if retransmission {
            // A missing fragment may overtake its IDR by borrowing at most
            // one MTU past the burst allowance, subject to the repair budget.
            self.debt.advance(message.now);
            let extra = (self.debt.bytes + bytes as f64 - self.debt.burst_bytes()).max(0.0);
            let keyframe = self.handle.0.lock().keyframe;
            if extra <= 1500.0
                && self.repairs.admit(
                    packet.header.sequence_number,
                    message.now,
                    bytes,
                    self.debt.duration(extra),
                    self.feedback_rtt,
                    keyframe,
                )
            {
                self.debt.charge(bytes);
                self.bypass.push_back(message);
            }
            return Ok(());
        }

        let mut state = self.handle.0.lock();
        state.pending_bytes += bytes;
        state.oldest.get_or_insert(message.now);
        self.writing_sample = state
            .receipts
            .get(&packet.header.ssrc)
            .is_some_and(|receipt| receipt.sequence != packet.header.sequence_number);
        self.queued.push_back(QueuedPacket { message, bytes });
        Ok(())
    }

    fn poll_write(&mut self) -> Option<TaggedPacket> {
        if let Some(message) = self.bypass.pop_front() {
            return Some(message);
        }

        let (QueuedPacket { mut message, bytes }, now, info) = self.released.pop_front()?;
        // Send history and TWCC must see the actual timeout, not the virtual
        // pacing deadline or the time this fragment entered the FIFO.
        message.now = now;
        if let Packet::Rtp(packet) = &message.message.packet {
            if info.probe_cluster_id != PacedPacketInfo::NOT_APROBE
                && let Some(controller) = &self.controller
            {
                controller.probe_sent(now, packet.header.ssrc, packet.header.sequence_number, info);
            }
            let mut state = self.handle.0.lock();
            state.pending_bytes -= bytes;
            state.oldest = self
                .released
                .front()
                .map(|(p, _, _)| p)
                .or_else(|| self.queued.front())
                .map(|p| p.message.now);
            self.repairs
                .released(packet.header.sequence_number, now, bytes);
            self.repairs
                .report(now, state.pending_bytes, state.pacing_bps);
            if state
                .receipts
                .get(&packet.header.ssrc)
                .is_some_and(|receipt| receipt.sequence == packet.header.sequence_number)
                && let Some(receipt) = state.receipts.remove(&packet.header.ssrc)
            {
                let _ = receipt.released.send(());
            }
        }
        Some(message)
    }

    fn handle_timeout(&mut self, now: Instant) -> Result<(), Error> {
        self.refresh(now);
        if let Some(mut burst) = self.prober.next_burst(&self.queued) {
            if now >= burst.due {
                self.debt.advance(now);
                for _ in 0..burst.count {
                    burst.info.probe_cluster_bytes_sent +=
                        self.release(now, burst.info, burst.pad) as i64;
                }
                self.prober.sent(now, burst);
                self.handle.0.lock().probe_bytes = self.prober.requested_bytes();
            }
            return Ok(());
        }

        // Like PacingController, process missed deadlines using their planned
        // times. Charging a whole burst at the late wake-up instead would
        // lose rate on every coarse timer tick. Bound catch-up after a stall.
        while !self.queued.is_empty() {
            let due = self.media_due();
            if due > now {
                break;
            }
            self.debt.advance(now - (now - due).min(BURST_WINDOW));
            self.release(now, PacedPacketInfo::default(), false);
        }
        Ok(())
    }

    fn poll_timeout(&mut self) -> Option<Instant> {
        self.queued.front()?;
        Some(
            self.prober
                .next_burst(&self.queued)
                .map_or_else(|| self.media_due(), |burst| burst.due),
        )
    }
}

impl Interceptor for DesktopPacer {
    fn bind_local_stream(&mut self, info: &StreamInfo) {
        let stream = LocalStream {
            audio: is_audio_stream(info),
            twcc: info
                .rtp_header_extensions
                .iter()
                .find(|ext| ext.uri == rtc::sdp::extmap::TRANSPORT_CC_URI)
                .map(|ext| ext.id as u8),
        };
        self.streams.insert(info.ssrc, stream);
        if let Some(rtx) = info.ssrc_rtx {
            self.streams.insert(rtx, stream);
        }
    }
    fn unbind_local_stream(&mut self, info: &StreamInfo) {
        self.streams.remove(&info.ssrc);
        if let Some(rtx) = info.ssrc_rtx {
            self.streams.remove(&rtx);
        }
        if !is_audio_stream(info) {
            self.prober = Default::default();
            self.handle.0.lock().probe_bytes = None;
        }
    }
    fn bind_remote_stream(&mut self, _info: &StreamInfo) {}
    fn unbind_remote_stream(&mut self, _info: &StreamInfo) {}
}

#[cfg(test)]
mod tests;
