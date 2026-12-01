//! Custom RTP payloader for `video/PYROWAVE`.
//!
//! Unpacks a length-prefixed PyroWave frame bundle produced by
//! `pyrowave::framing::pack_frame_packets` and emits each PyroWave packet in
//! its own RTP payload (fragmenting only if a single coded block exceeds MTU).

use bytes::{BufMut, Bytes, BytesMut};
use pyrowave::framing::{RTP_HEADER_LEN, encode_rtp_header, unpack_frame_packets};
use rtc::rtp::packetizer::Payloader;

#[derive(Debug, Default, Clone)]
pub(super) struct PyroWavePayloader;

impl Payloader for PyroWavePayloader {
    fn payload(&mut self, mtu: usize, payload: &Bytes) -> Result<Vec<Bytes>, webrtc::error::Error> {
        if payload.is_empty() || mtu <= RTP_HEADER_LEN {
            return Ok(Vec::new());
        }

        let Some((header, packets)) = unpack_frame_packets(payload) else {
            return Ok(Vec::new());
        };

        let max_body = mtu - RTP_HEADER_LEN;
        let mut out = Vec::with_capacity(packets.len());

        for packet in packets {
            if packet.is_empty() {
                continue;
            }
            if packet.len() <= max_body {
                let mut buf = BytesMut::with_capacity(RTP_HEADER_LEN + packet.len());
                buf.put_slice(&encode_rtp_header(
                    true,
                    true,
                    header.chroma,
                    header.width,
                    header.height,
                ));
                buf.put_slice(packet);
                out.push(buf.freeze());
            } else {
                let mut offset = 0;
                while offset < packet.len() {
                    let end = (offset + max_body).min(packet.len());
                    let is_start = offset == 0;
                    let is_end = end == packet.len();
                    let chunk = &packet[offset..end];
                    let mut buf = BytesMut::with_capacity(RTP_HEADER_LEN + chunk.len());
                    buf.put_slice(&encode_rtp_header(
                        is_start,
                        is_end,
                        header.chroma,
                        header.width,
                        header.height,
                    ));
                    buf.put_slice(chunk);
                    out.push(buf.freeze());
                    offset = end;
                }
            }
        }

        Ok(out)
    }

    fn clone_to(&self) -> Box<dyn Payloader> {
        Box::new(self.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pyrowave::ChromaSubsampling;
    use pyrowave::framing::{decode_rtp_payload, pack_frame_packets};

    #[test]
    fn emits_one_rtp_payload_per_small_pyrowave_packet() {
        let mut frame = Vec::new();
        pack_frame_packets(
            1920,
            1080,
            ChromaSubsampling::Yuv420,
            [b"packet-one".as_slice(), b"packet-two".as_slice()].into_iter(),
            &mut frame,
        );
        let mut payloader = PyroWavePayloader;
        let rtp = payloader.payload(1200, &Bytes::from(frame)).unwrap();
        assert_eq!(rtp.len(), 2);
        let (h0, b0) = decode_rtp_payload(&rtp[0]).unwrap();
        assert!(h0.start && h0.end);
        assert_eq!((h0.width, h0.height), (1920, 1080));
        assert_eq!(b0, b"packet-one");
        let (h1, b1) = decode_rtp_payload(&rtp[1]).unwrap();
        assert!(h1.start && h1.end);
        assert_eq!(b1, b"packet-two");
    }

    #[test]
    fn fragments_oversized_block_across_multiple_rtp_payloads() {
        let big = vec![0xABu8; 2500];
        let mut frame = Vec::new();
        pack_frame_packets(
            3840,
            2160,
            ChromaSubsampling::Yuv444,
            [big.as_slice()].into_iter(),
            &mut frame,
        );
        let mut payloader = PyroWavePayloader;
        let rtp = payloader.payload(1006, &Bytes::from(frame)).unwrap();
        assert_eq!(rtp.len(), 3);
        let mut reassembled = Vec::new();
        for (idx, chunk) in rtp.iter().enumerate() {
            let (hdr, body) = decode_rtp_payload(chunk).unwrap();
            assert_eq!(hdr.start, idx == 0);
            assert_eq!(hdr.end, idx == 2);
            assert_eq!(hdr.chroma, ChromaSubsampling::Yuv444);
            reassembled.extend_from_slice(body);
        }
        assert_eq!(reassembled, big);
    }
}
