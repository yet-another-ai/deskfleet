//! Frame-bundle and RTP payload framing for PyroWave packets.
//!
//! `pack_frame_packets` / `unpack_frame_packets` serialize one encoded frame's
//! PyroWave packets into a single contiguous byte buffer (`EncodedPacket.data`)
//! for internal pipeline / IPC transport.
//!
//! `RtpHeader` defines the tiny 6-byte header placed at the start of every
//! `video/PYROWAVE` RTP packet so individual PyroWave packets can travel
//! directly in SRTP datagrams (with automatic fragmentation only if a single
//! 32x32 coded block exceeds the RTP MTU) and remain self-describing across
//! resolution or chroma changes.

use crate::ChromaSubsampling;

const FRAME_MAGIC: [u8; 2] = *b"PW";
const FRAME_VERSION: u8 = 1;
const FRAME_HEADER_LEN: usize = 12;

/// Flags in byte 0 of every `video/PYROWAVE` RTP payload.
pub const RTP_FLAG_START: u8 = 0x01;
/// Marks the final RTP fragment of a single PyroWave bitstream packet.
pub const RTP_FLAG_END: u8 = 0x02;
/// Marks 4:4:4 chroma subsampling (unset means 4:2:0).
pub const RTP_FLAG_CHROMA_444: u8 = 0x04;
/// Fixed header length prepended to every `video/PYROWAVE` RTP payload.
pub const RTP_HEADER_LEN: usize = 6;

/// Metadata extracted from a packed PyroWave frame buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PackedFrameHeader {
    /// Encoded luma width in pixels.
    pub width: u16,
    /// Encoded luma height in pixels.
    pub height: u16,
    /// Chroma subsampling mode.
    pub chroma: ChromaSubsampling,
    /// Number of PyroWave packets contained in this frame.
    pub packet_count: u32,
}

/// Serialize a frame's PyroWave packets into a length-prefixed buffer.
pub fn pack_frame_packets<'a>(
    width: u16,
    height: u16,
    chroma: ChromaSubsampling,
    packets: impl ExactSizeIterator<Item = &'a [u8]>,
    out: &mut Vec<u8>,
) {
    let count = packets.len();
    out.clear();
    out.reserve(FRAME_HEADER_LEN + count * 4);
    out.extend_from_slice(&FRAME_MAGIC);
    out.push(FRAME_VERSION);
    out.push(match chroma {
        ChromaSubsampling::Yuv420 => 0,
        ChromaSubsampling::Yuv444 => 1,
    });
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&(count as u32).to_le_bytes());

    for packet in packets {
        out.extend_from_slice(&(packet.len() as u32).to_le_bytes());
        out.extend_from_slice(packet);
    }
}

/// Parse a packed PyroWave frame buffer into its header and packet slices.
///
/// Returns `None` if the buffer is truncated or has an invalid header.
#[must_use]
pub fn unpack_frame_packets(data: &[u8]) -> Option<(PackedFrameHeader, Vec<&[u8]>)> {
    if data.len() < FRAME_HEADER_LEN || data[0..2] != FRAME_MAGIC || data[2] != FRAME_VERSION {
        return None;
    }
    let chroma = match data[3] {
        0 => ChromaSubsampling::Yuv420,
        1 => ChromaSubsampling::Yuv444,
        _ => return None,
    };
    let width = u16::from_le_bytes([data[4], data[5]]);
    let height = u16::from_le_bytes([data[6], data[7]]);
    let packet_count = u32::from_le_bytes([data[8], data[9], data[10], data[11]]);
    if width == 0 || height == 0 {
        return None;
    }

    let mut offset = FRAME_HEADER_LEN;
    let mut packets = Vec::with_capacity((packet_count as usize).min(4096));
    for _ in 0..packet_count {
        let len_bytes = data.get(offset..offset + 4)?;
        let len =
            u32::from_le_bytes([len_bytes[0], len_bytes[1], len_bytes[2], len_bytes[3]]) as usize;
        offset += 4;
        let slice = data.get(offset..offset + len)?;
        offset += len;
        packets.push(slice);
    }
    if offset != data.len() {
        return None;
    }

    Some((
        PackedFrameHeader {
            width,
            height,
            chroma,
            packet_count,
        },
        packets,
    ))
}

/// Encode the 6-byte `video/PYROWAVE` RTP payload header.
#[must_use]
pub fn encode_rtp_header(
    start: bool,
    end: bool,
    chroma: ChromaSubsampling,
    width: u16,
    height: u16,
) -> [u8; RTP_HEADER_LEN] {
    let mut flags = 0u8;
    if start {
        flags |= RTP_FLAG_START;
    }
    if end {
        flags |= RTP_FLAG_END;
    }
    if chroma == ChromaSubsampling::Yuv444 {
        flags |= RTP_FLAG_CHROMA_444;
    }
    let w = width.to_le_bytes();
    let h = height.to_le_bytes();
    [flags, 0, w[0], w[1], h[0], h[1]]
}

/// Decoded header of one `video/PYROWAVE` RTP payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RtpPayloadHeader {
    /// True if this payload starts a PyroWave packet.
    pub start: bool,
    /// True if this payload ends a PyroWave packet.
    pub end: bool,
    /// Frame chroma subsampling.
    pub chroma: ChromaSubsampling,
    /// Frame luma width in pixels.
    pub width: u16,
    /// Frame luma height in pixels.
    pub height: u16,
}

/// Parse the 6-byte header and return `(header, payload_body)`.
#[must_use]
pub fn decode_rtp_payload(payload: &[u8]) -> Option<(RtpPayloadHeader, &[u8])> {
    if payload.len() <= RTP_HEADER_LEN {
        return None;
    }
    let flags = payload[0];
    if flags & !(RTP_FLAG_START | RTP_FLAG_END | RTP_FLAG_CHROMA_444) != 0 || payload[1] != 0 {
        return None;
    }
    let width = u16::from_le_bytes([payload[2], payload[3]]);
    let height = u16::from_le_bytes([payload[4], payload[5]]);
    if width == 0 || height == 0 {
        return None;
    }
    let chroma = if flags & RTP_FLAG_CHROMA_444 != 0 {
        ChromaSubsampling::Yuv444
    } else {
        ChromaSubsampling::Yuv420
    };
    Some((
        RtpPayloadHeader {
            start: flags & RTP_FLAG_START != 0,
            end: flags & RTP_FLAG_END != 0,
            chroma,
            width,
            height,
        },
        &payload[RTP_HEADER_LEN..],
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_pack_unpack_roundtrip() {
        let p1: &[u8] = b"hello";
        let p2: &[u8] = b"pyrowave-packet-2";
        let mut buf = Vec::new();
        pack_frame_packets(
            1920,
            1080,
            ChromaSubsampling::Yuv420,
            [p1, p2].into_iter(),
            &mut buf,
        );
        let (header, packets) = unpack_frame_packets(&buf).expect("valid packed frame");
        assert_eq!(header.width, 1920);
        assert_eq!(header.height, 1080);
        assert_eq!(header.chroma, ChromaSubsampling::Yuv420);
        assert_eq!(header.packet_count, 2);
        assert_eq!(packets, vec![p1, p2]);
    }

    #[test]
    fn rtp_header_roundtrip() {
        let hdr = encode_rtp_header(true, true, ChromaSubsampling::Yuv444, 2560, 1440);
        let mut payload = hdr.to_vec();
        payload.extend_from_slice(&[1, 2, 3, 4]);
        let (decoded, body) = decode_rtp_payload(&payload).expect("valid rtp payload");
        assert!(decoded.start && decoded.end);
        assert_eq!(decoded.chroma, ChromaSubsampling::Yuv444);
        assert_eq!(decoded.width, 2560);
        assert_eq!(decoded.height, 1440);
        assert_eq!(body, &[1, 2, 3, 4]);
    }
}
