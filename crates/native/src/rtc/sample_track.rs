use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use rtc::media::Sample;
use rtc::media_stream::MediaStreamTrack;
use rtc::rtp::codec::h264::{NALU_TYPE_BITMASK, STAPA_NALU_TYPE};
use rtc::rtp::header::EXTENSION_PROFILE_ONE_BYTE;
use rtc::rtp::packetizer::{Packetizer, Payloader, new_packetizer};
use rtc::rtp::sequence::new_random_sequencer;
use rtc::rtp_transceiver::rtp_sender::{
    RTCRtpCodec, RTCRtpCodingParameters, RTCRtpEncodingParameters, RtpCodecKind,
};
use rtc::shared::marshal::MarshalSize;
use tokio::sync::Mutex;
use webrtc::media_stream::track_local::TrackLocal;
use webrtc::media_stream::track_local::static_rtp::TrackLocalStaticRTP;
use webrtc::peer_connection::PeerConnection;
use webrtc::rtp_transceiver::RtpSender;

use super::{
    PeerError, Result, codecs, h265_payloader::H265Payloader, pacing::PacingHandle,
    pyrowave_payloader::PyroWavePayloader,
};

pub(super) const RTP_MTU: usize = 1200;
/// Bound each probe that needs extra bytes to about 24 kB.
pub(super) const MAX_PADDED_PACKETS: usize = 20;

/// Reserve zero octets in the RFC 8285 extension block of a real media packet.
/// The wire-side TWCC sender consumes part of this block for its sequence
/// number. No extra RTP sequence numbers, empty payloads or codec bytes.
pub(super) fn pad_probe(packet: &mut rtc::rtp::Packet) -> usize {
    if packet.marshal_size() < RTP_MTU {
        if !packet.header.extension {
            packet.header.extension = true;
            packet.header.extension_profile = EXTENSION_PROFILE_ONE_BYTE;
        }
        let deficit = RTP_MTU.saturating_sub(packet.marshal_size());
        packet.header.extensions_padding += deficit.next_multiple_of(4);
    }
    packet.marshal_size()
}

#[derive(Clone)]
struct ProbePayloader {
    inner: Box<dyn Payloader>,
    pacing: PacingHandle,
    h264: bool,
}

impl std::fmt::Debug for ProbePayloader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.inner.fmt(f)
    }
}

impl Payloader for ProbePayloader {
    fn payload(
        &mut self,
        mtu: usize,
        frame: &Bytes,
    ) -> std::result::Result<Vec<Bytes>, webrtc::error::Error> {
        let Some(bytes) = self.pacing.probe_bytes() else {
            return self.inner.payload(mtu, frame);
        };
        probe_payload(&mut *self.inner, self.h264, mtu, frame, bytes)
    }

    fn clone_to(&self) -> Box<dyn Payloader> {
        Box::new(self.clone())
    }
}

// A sample receipt blocks the next frame. Let the codec split a small frame
// into enough real fragments for one probe before allocating RTP sequences.
fn probe_payload(
    payloader: &mut dyn Payloader,
    h264: bool,
    mtu: usize,
    frame: &Bytes,
    probe_bytes: usize,
) -> std::result::Result<Vec<Bytes>, webrtc::error::Error> {
    const MAX_EXTRA_PACKETS: usize = 16;
    const MIN_FRAGMENT: usize = 128;
    let count = probe_bytes.div_ceil(RTP_MTU);
    if !(2..=MAX_PADDED_PACKETS).contains(&count)
        || frame.len() / count < MIN_FRAGMENT
        || frame.len() >= mtu * count
    {
        return payloader.payload(mtu, frame);
    }

    let mut trial = payloader.clone_to();
    let regular = payloader.payload(mtu, frame)?;
    let max_packets = regular.len() + MAX_EXTRA_PACKETS;
    // Allow for the two-byte FU-A header. The codec determines the actual
    // fragment count, so keep the original layout if the cluster won't fit.
    let smaller_mtu = (frame.len().div_ceil(count) + 2).min(mtu);
    // H264Payloader silently omits the SPS/PPS aggregate if it no longer fits.
    if regular.len() >= count
        || count > max_packets
        || (h264
            && regular
                .iter()
                .any(|p| p.len() > smaller_mtu && p[0] & NALU_TYPE_BITMASK == STAPA_NALU_TYPE))
    {
        return Ok(regular);
    }
    if let Ok(fragments) = trial.payload(smaller_mtu, frame)
        && (count..=max_packets).contains(&fragments.len())
    {
        return Ok(fragments);
    }
    Ok(regular)
}

/// Owns packetization so H.265 accepts mixed Annex B start-code lengths and
/// every sample uses the negotiated payload type and compatible codec profile.
pub(super) struct SampleTrack {
    pub(super) track: Arc<TrackLocalStaticRTP>,
    sender: Arc<dyn RtpSender>,
    codec: RTCRtpCodec,
    packetizer: Mutex<SamplePacketizer>,
    pacing: Option<PacingHandle>,
}

impl SampleTrack {
    pub(super) async fn new(
        pc: &dyn PeerConnection,
        codec: RTCRtpCodec,
        id: &str,
        kind: RtpCodecKind,
        pacing: Option<PacingHandle>,
    ) -> Result<Self> {
        let ssrc = rand::random::<u32>();
        let payloader: Box<dyn Payloader> = if codec.mime_type.eq_ignore_ascii_case("video/H265") {
            Box::new(H265Payloader)
        } else if codec.mime_type.eq_ignore_ascii_case("video/PYROWAVE") {
            Box::new(PyroWavePayloader)
        } else {
            codec.payloader()?
        };
        let payloader: Box<dyn Payloader> = match &pacing {
            Some(pacing) => Box::new(ProbePayloader {
                inner: payloader,
                pacing: pacing.clone(),
                h264: codec.mime_type.eq_ignore_ascii_case("video/H264"),
            }),
            None => payloader,
        };
        let packetizer = new_packetizer(
            Instant::now(),
            RTP_MTU,
            0, // Negotiated payload type is applied for each sample below.
            ssrc,
            payloader,
            Box::new(new_random_sequencer()),
            codec.clock_rate,
        );
        let track = Arc::new(TrackLocalStaticRTP::new(MediaStreamTrack::new(
            "deskfleet".to_owned(),
            format!("{id}-{ssrc:08x}"),
            id.to_owned(),
            kind,
            vec![RTCRtpEncodingParameters {
                rtp_coding_parameters: RTCRtpCodingParameters {
                    ssrc: Some(ssrc),
                    ..Default::default()
                },
                codec: codec.clone(),
                ..Default::default()
            }],
        )));
        let sender = pc.add_track(track.clone()).await?;
        Ok(Self {
            track,
            sender,
            codec,
            packetizer: Mutex::new(SamplePacketizer {
                inner: Box::new(packetizer),
                clock: SampleClock::default(),
            }),
            pacing,
        })
    }

    pub(super) async fn write_sample(
        &self,
        sample: &Sample,
        timestamp_ns: Option<u64>,
    ) -> Result<()> {
        let parameters = self.sender.get_parameters().await?;
        let codec = parameters
            .rtp_parameters
            .codecs
            .iter()
            .find(|codec| codecs::profiles_match(&self.codec, &codec.rtp_codec))
            .ok_or(PeerError::IncompatibleVideoCodec)?;
        // Hold this lock through writes so concurrent samples cannot interleave
        // their fragments or put sequence numbers on the wire out of order.
        let mut packetizer = self.packetizer.lock().await;
        let advance =
            packetizer
                .clock
                .advance(timestamp_ns, sample.duration, self.codec.clock_rate);
        packetizer.inner.skip_samples(advance);
        // Advance before emitting this frame, so a capture pause is reflected in
        // the first resumed RTP timestamp rather than one frame later.
        let packets = packetizer
            .inner
            .packetize(sample.timestamp, &sample.data, 0)?;
        let receipt = self
            .pacing
            .as_ref()
            .zip(packets.last())
            .map(|(pacing, last)| {
                pacing.prepare_sample(last.header.ssrc, last.header.sequence_number)
            });
        for mut packet in packets {
            packet.header.payload_type = codec.payload_type;
            self.track.write_rtp(packet).await?;
        }
        if let Some(receipt) = receipt {
            receipt.await.map_err(|_| PeerError::Closed)?;
        }
        Ok(())
    }

    /// Muting suppresses packets while preserving their place in the RTP clock.
    pub(super) async fn skip_sample(&self, duration: Duration, timestamp_ns: Option<u64>) {
        let mut packetizer = self.packetizer.lock().await;
        let advance = packetizer
            .clock
            .advance(timestamp_ns, duration, self.codec.clock_rate);
        packetizer.inner.skip_samples(advance);
    }
}

struct SamplePacketizer {
    inner: Box<dyn Packetizer>,
    clock: SampleClock,
}

#[derive(Default)]
struct SampleClock {
    previous_capture: Option<u64>,
    previous_duration: u32,
}

impl SampleClock {
    fn advance(&mut self, timestamp_ns: Option<u64>, duration: Duration, clock_rate: u32) -> u32 {
        let advance = match (self.previous_capture, timestamp_ns) {
            (Some(previous), Some(current)) if current > previous => {
                // Convert absolute capture times before subtracting to retain
                // fractional ticks across frames. RTP clocks wrap at 32 bits.
                let previous = ticks(u128::from(previous), clock_rate);
                let current = ticks(u128::from(current), clock_rate);
                current.wrapping_sub(previous).max(1)
            }
            // A restarted capture clock must not send RTP time backwards. Start
            // its new epoch one nominal frame after the previous encoded frame.
            _ => self.previous_duration,
        };
        self.previous_capture = timestamp_ns;
        self.previous_duration = ticks(duration.as_nanos(), clock_rate).max(1);
        advance
    }
}

fn ticks(nanoseconds: u128, clock_rate: u32) -> u32 {
    // Truncation is the RTP timestamp's specified modulo-2^32 arithmetic.
    (nanoseconds * u128::from(clock_rate) / 1_000_000_000) as u32
}

#[cfg(test)]
mod tests {
    use super::*;
    use rtc::rtp::codec::h264::H264Payloader;

    #[test]
    fn media_probe_survives_twcc_and_rtp_serialization() {
        use rtc::interceptor::{
            AttributedPacket, Interceptor, Packet, RTPHeaderExtension, StreamInfo, TaggedPacket,
            TwccSenderBuilder,
        };
        use rtc::rtp::header::Header;
        use rtc::sansio::Protocol;
        use rtc::shared::marshal::{Marshal, Unmarshal};

        let mut twcc = TwccSenderBuilder::new().build();
        twcc.bind_local_stream(&StreamInfo {
            ssrc: 1,
            rtp_header_extensions: vec![RTPHeaderExtension {
                uri: rtc::sdp::extmap::TRANSPORT_CC_URI.to_owned(),
                id: 5,
            }],
            ..Default::default()
        });
        let mut frame = vec![0, 0, 0, 1, 0x65];
        frame.resize(2300, 0x55);
        let frame = Bytes::from(frame);
        let fragments = probe_payload(
            &mut H264Payloader::default(),
            true,
            1188,
            &frame,
            16 * RTP_MTU,
        )
        .unwrap();
        assert_eq!(fragments.len(), 16);
        let mut received = Vec::new();
        for (index, payload) in fragments.into_iter().enumerate() {
            let mut packet = rtc::rtp::Packet {
                header: Header {
                    version: 2,
                    ssrc: 1,
                    sequence_number: index as u16,
                    marker: index == 15,
                    ..Default::default()
                },
                payload,
            };
            if index == 0 {
                packet
                    .header
                    .set_extension(3, Bytes::from_static(b"mid"))
                    .unwrap();
            }
            let bytes = pad_probe(&mut packet);
            assert!((RTP_MTU..=RTP_MTU + 3).contains(&bytes));
            twcc.handle_write(TaggedPacket {
                now: Instant::now(),
                transport: Default::default(),
                message: AttributedPacket::new(Packet::Rtp(packet)),
            })
            .unwrap();
            let Packet::Rtp(sent) = twcc.poll_write().unwrap().message.packet else {
                panic!()
            };
            let mut wire = sent.marshal().unwrap().freeze();
            assert_eq!(wire.len(), bytes);
            let parsed = rtc::rtp::Packet::unmarshal(&mut wire).unwrap();
            assert_eq!(
                parsed.header.get_extension(5).unwrap().as_ref(),
                (index as u16).to_be_bytes()
            );
            assert_eq!(parsed.header.marker, index == 15);
            assert_eq!(parsed.header.sequence_number, index as u16);
            received.extend_from_slice(&parsed.payload[2..]);
        }
        assert_eq!(received, frame[5..]);
    }

    #[test]
    fn probe_fragmentation_preserves_hevc_and_av1_payloads() {
        use rtc::rtp::codec::av1::{Av1Depacketizer, Av1Payloader};
        use rtc::rtp::packetizer::Depacketizer;

        let mut hevc = vec![0, 0, 1, 0x26, 1];
        hevc.resize(2300, 0x55);
        let hevc = Bytes::from(hevc);
        let fragments = probe_payload(&mut H265Payloader, false, 1188, &hevc, 8 * RTP_MTU).unwrap();
        assert!(fragments.len() >= 8);
        let body: Vec<_> = fragments
            .iter()
            .flat_map(|p| p[3..].iter().copied())
            .collect();
        assert_eq!(body, hevc[5..]);

        let mut av1 = vec![0x32, 0x80, 0x10]; // Frame OBU with 2048 bytes.
        av1.resize(2051, 0x55);
        let av1 = Bytes::from(av1);
        let fragments =
            probe_payload(&mut Av1Payloader::default(), false, 1188, &av1, 8 * RTP_MTU).unwrap();
        assert!(fragments.len() >= 8);
        let mut decoder = Av1Depacketizer::new();
        let mut decoded = Vec::new();
        for payload in fragments {
            decoded.extend_from_slice(&decoder.depacketize(&payload).unwrap());
        }
        assert_eq!(decoded, av1);
    }

    #[test]
    fn a_probe_must_not_discard_h264_parameter_sets() {
        let mut h264 = vec![0, 0, 1, 0x67];
        h264.resize(350, 0x55);
        h264.extend_from_slice(&[0, 0, 1, 0x68, 0x55, 0, 0, 1, 0x65]);
        h264.resize(2300, 0x55);
        let h264 = Bytes::from(h264);
        let fragments = probe_payload(
            &mut H264Payloader::default(),
            true,
            1188,
            &h264,
            8 * RTP_MTU,
        )
        .unwrap();
        assert_eq!(
            fragments,
            H264Payloader::default().payload(1188, &h264).unwrap()
        );
    }

    #[test]
    fn resumed_frame_rtp_timestamp_includes_the_capture_gap() {
        let now = Instant::now();
        let mut packetizer = new_packetizer(
            now,
            1200,
            96,
            1,
            Box::<H264Payloader>::default(),
            Box::new(new_random_sequencer()),
            90_000,
        );
        let mut clock = SampleClock::default();
        let data = bytes::Bytes::from_static(&[0, 0, 0, 1, 0x65, 1]);
        let mut emitted = Vec::new();
        for timestamp in [
            10_000_000_000,
            10_033_333_333,
            11_033_333_333,
            11_066_666_666,
        ] {
            packetizer.skip_samples(clock.advance(
                Some(timestamp),
                Duration::from_nanos(33_333_333),
                90_000,
            ));
            emitted.push(packetizer.packetize(now, &data, 0).unwrap().remove(0));
        }
        let delta = |index: usize| {
            emitted[index]
                .header
                .timestamp
                .wrapping_sub(emitted[index - 1].header.timestamp)
        };
        assert_eq!(delta(1), 2999);
        assert_eq!(delta(2), 90_000);
        assert_eq!(delta(3), 3000);
        for frames in emitted.windows(2) {
            assert_eq!(
                frames[1]
                    .header
                    .sequence_number
                    .wrapping_sub(frames[0].header.sequence_number),
                1
            );
        }
    }

    #[test]
    fn clock_restart_and_duration_only_samples_remain_monotonic() {
        let mut clock = SampleClock::default();
        let duration = Duration::from_millis(20);
        assert_eq!(clock.advance(Some(5_000_000_000), duration, 90_000), 0);
        assert_eq!(clock.advance(Some(0), duration, 90_000), 1800);
        assert_eq!(clock.advance(Some(100_000_000), duration, 90_000), 9000);
        assert_eq!(clock.advance(None, duration, 90_000), 1800);
        assert_eq!(clock.advance(None, duration, 90_000), 1800);
    }
}
