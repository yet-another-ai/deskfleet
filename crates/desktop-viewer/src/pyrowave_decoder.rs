//! Cross-platform GPU PyroWave RTP video decoder for native viewers
//! (Windows, Linux, macOS, Android, iOS).
//!
//! Because PyroWave is intra-only and encodes isolated 64x64 wavelet blocks,
//! packets are fed directly into the GPU decoder as they arrive without waiting
//! for reference frames or PLI recovery.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use pyrowave::framing::decode_rtp_payload;
use pyrowave::{DecoderConfig, Device, PyroWaveDecoder};

use crate::{Error, Frame};

const MAX_FRAGMENT_BYTES: usize = 512 * 1024;
const MAX_QUEUED_FRAMES: usize = 2;

pub(crate) fn is_available() -> bool {
    pyrowave::is_available()
}

pub(crate) struct PyroWaveRtpDecoder {
    payload_type: u8,
    device: Device,
    decoder: Option<PyroWaveDecoder>,
    current_config: Option<DecoderConfig>,
    current_timestamp: Option<u32>,
    fragment: Vec<u8>,
    in_fragment: bool,
    rgba_scratch: Vec<u8>,
    ready_frames: VecDeque<Frame>,
}

impl PyroWaveRtpDecoder {
    pub(crate) fn new(payload_type: u8) -> Result<Self, Error> {
        let device = Device::default_device()?;
        Ok(Self {
            payload_type,
            device,
            decoder: None,
            current_config: None,
            current_timestamp: None,
            fragment: Vec::new(),
            in_fragment: false,
            rgba_scratch: Vec::new(),
            ready_frames: VecDeque::with_capacity(MAX_QUEUED_FRAMES),
        })
    }

    pub(crate) fn try_push(&mut self, data: &[u8]) -> Result<bool, Error> {
        if self.ready_frames.len() >= MAX_QUEUED_FRAMES {
            return Ok(false);
        }
        let Some(ParsedRtp {
            timestamp,
            marker,
            payload,
        }) = parse_rtp(data, self.payload_type)?
        else {
            return Ok(true);
        };
        let Some((hdr, body)) = decode_rtp_payload(payload) else {
            return Ok(true);
        };

        // If a new frame timestamp arrives while we still hold partial packets
        // for the previous frame, decode the previous partial frame first.
        if self.current_timestamp.is_some_and(|prev| prev != timestamp) {
            self.in_fragment = false;
            self.fragment.clear();
            self.decode_if_ready(true)?;
            if let Some(decoder) = self.decoder.as_mut() {
                decoder.clear();
            }
        }
        self.current_timestamp = Some(timestamp);

        let config = DecoderConfig {
            width: u32::from(hdr.width),
            height: u32::from(hdr.height),
            chroma: hdr.chroma,
        };
        self.ensure_decoder(config)?;

        if hdr.start && hdr.end {
            self.in_fragment = false;
            self.fragment.clear();
            if let Some(decoder) = self.decoder.as_mut() {
                let _ = decoder.push_packet(body);
            }
        } else if hdr.start {
            self.fragment.clear();
            self.fragment.extend_from_slice(body);
            self.in_fragment = true;
        } else if self.in_fragment {
            if self.fragment.len().saturating_add(body.len()) > MAX_FRAGMENT_BYTES {
                self.in_fragment = false;
                self.fragment.clear();
                return Ok(true);
            }
            self.fragment.extend_from_slice(body);
            if hdr.end {
                self.in_fragment = false;
                if let Some(decoder) = self.decoder.as_mut() {
                    let _ = decoder.push_packet(&self.fragment);
                }
                self.fragment.clear();
            }
        }

        // Decode immediately once all blocks arrive, or gracefully on RTP marker.
        if !self.decode_if_ready(false)? && marker {
            self.decode_if_ready(true)?;
        }
        Ok(true)
    }

    pub(crate) fn next_frame(&mut self, timeout: Duration) -> Result<Option<Frame>, Error> {
        if let Some(frame) = self.ready_frames.pop_front() {
            return Ok(Some(frame));
        }
        if !timeout.is_zero() {
            std::thread::sleep(timeout.min(Duration::from_millis(2)));
        }
        Ok(self.ready_frames.pop_front())
    }

    pub(crate) fn take_keyframe_request(&mut self) -> bool {
        false
    }

    pub(crate) fn stop(&mut self) -> Result<(), Error> {
        self.decoder = None;
        self.current_config = None;
        self.ready_frames.clear();
        Ok(())
    }

    fn ensure_decoder(&mut self, config: DecoderConfig) -> Result<(), Error> {
        if self.current_config == Some(config) && self.decoder.is_some() {
            return Ok(());
        }
        self.decoder = Some(PyroWaveDecoder::new(&self.device, config)?);
        self.current_config = Some(config);
        Ok(())
    }

    fn decode_if_ready(&mut self, allow_partial: bool) -> Result<bool, Error> {
        let Some(decoder) = self.decoder.as_mut() else {
            return Ok(false);
        };
        if !decoder.is_ready(allow_partial) {
            return Ok(false);
        }
        let (width, height) = decoder.decode_rgba(&mut self.rgba_scratch)?;
        decoder.clear();
        let frame = Frame {
            width,
            height,
            pixels: self.rgba_scratch.clone(),
            ready_at: Instant::now(),
        };
        if self.ready_frames.len() >= MAX_QUEUED_FRAMES {
            self.ready_frames.pop_front();
        }
        self.ready_frames.push_back(frame);
        Ok(true)
    }
}

struct ParsedRtp<'a> {
    timestamp: u32,
    marker: bool,
    payload: &'a [u8],
}

fn parse_rtp(data: &[u8], expected_pt: u8) -> Result<Option<ParsedRtp<'_>>, Error> {
    if data.len() < 12 || data[0] >> 6 != 2 || (data[1] & 127) != expected_pt {
        return Err("invalid PyroWave video RTP header".into());
    }
    let marker = (data[1] & 128) != 0;
    let timestamp = u32::from_be_bytes([data[4], data[5], data[6], data[7]]);
    let mut offset = 12 + usize::from(data[0] & 15) * 4;
    if data[0] & 16 != 0 {
        let ext = data
            .get(offset..offset + 4)
            .ok_or("truncated PyroWave RTP extension")?;
        offset += 4 + usize::from(u16::from_be_bytes([ext[2], ext[3]])) * 4;
    }
    let padding = if data[0] & 32 != 0 {
        let count = usize::from(*data.last().ok_or("missing PyroWave RTP padding")?);
        if count == 0 {
            return Err("invalid PyroWave RTP padding".into());
        }
        count
    } else {
        0
    };
    let end = data
        .len()
        .checked_sub(padding)
        .ok_or("invalid PyroWave RTP padding")?;
    let Some(payload) = data.get(offset..end).filter(|p| !p.is_empty()) else {
        return Ok(None);
    };
    Ok(Some(ParsedRtp {
        timestamp,
        marker,
        payload,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use pyrowave::framing::encode_rtp_header;
    use pyrowave::{ChromaSubsampling, EncoderConfig, PyroWaveEncoder};

    fn wrap_rtp(pt: u8, seq: u16, ts: u32, marker: bool, payload: &[u8]) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(12 + payload.len());
        pkt.push(0x80);
        pkt.push((pt & 127) | if marker { 0x80 } else { 0 });
        pkt.extend_from_slice(&seq.to_be_bytes());
        pkt.extend_from_slice(&ts.to_be_bytes());
        pkt.extend_from_slice(&0x1234_5678u32.to_be_bytes());
        pkt.extend_from_slice(payload);
        pkt
    }

    #[test]
    fn rtp_pyrowave_encode_decode_roundtrip_if_available() {
        let Ok(device) = Device::default_device() else {
            eprintln!("SKIP: no compatible PyroWave GPU on this host");
            return;
        };
        let (w, h) = (128u32, 128u32);
        let mut enc = PyroWaveEncoder::new(
            &device,
            EncoderConfig {
                width: w,
                height: h,
                chroma: ChromaSubsampling::Yuv420,
            },
        )
        .unwrap();
        let bgra = [0u8, 220, 0, 255].repeat((w * h) as usize); // solid green
        let encoded = enc
            .encode_bgra(&bgra, (w * 4) as usize, 32 * 1024, 1180)
            .unwrap();

        let mut dec = PyroWaveRtpDecoder::new(106).unwrap();
        let count = encoded.packets.len();
        for (i, pkt) in encoded.iter_packets().enumerate() {
            let mut body =
                encode_rtp_header(true, true, ChromaSubsampling::Yuv420, w as u16, h as u16)
                    .to_vec();
            body.extend_from_slice(pkt);
            let rtp = wrap_rtp(106, i as u16, 90_000, i + 1 == count, &body);
            assert!(dec.try_push(&rtp).unwrap());
        }
        let frame = dec
            .next_frame(Duration::from_millis(10))
            .unwrap()
            .expect("decoded frame");
        assert_eq!((frame.width, frame.height), (w, h));
        let center = ((h / 2) * w + (w / 2)) as usize * 4;
        assert!(frame.pixels[center] < 40);
        assert!(frame.pixels[center + 1] > 180);
        assert!(frame.pixels[center + 2] < 40);
        dec.stop().unwrap();
    }
}
