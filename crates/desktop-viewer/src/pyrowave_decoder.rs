//! Cross-platform GPU PyroWave RTP video decoder for native viewers
//! (Windows, Linux, macOS, Android, iOS).
//!
//! Each RTP timestamp carries independent 64x64 wavelet blocks for one frame.
//! The decoder can render surviving blocks without waiting for reference frames
//! or PLI recovery.

use std::collections::VecDeque;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use pyrowave::framing::decode_rtp_payload;
use pyrowave::{DecoderConfig, Device, PyroWaveDecoder};

use crate::session::Frames;
use crate::{Error, Frame, FramePixels, GpuTarget};

const MAX_FRAGMENT_BYTES: usize = 512 * 1024;
const MAX_QUEUED_FRAMES: usize = 2;

pub(crate) fn is_available() -> bool {
    pyrowave::is_available()
}

pub(crate) struct PyroWaveRtpDecoder {
    payload_type: u8,
    device: Device,
    frames: Frames,
    target: Weak<GpuTarget>,
    use_textures: bool,
    decoder: Option<(DecoderConfig, PyroWaveDecoder)>,
    current_timestamp: Option<u32>,
    fragment: Vec<u8>,
    next_fragment: Option<u16>,
    ready_frames: VecDeque<Frame>,
}

impl PyroWaveRtpDecoder {
    pub(crate) fn new(payload_type: u8, frames: Frames) -> Result<Self, Error> {
        let target = frames.gpu_target();
        let (device, use_textures) = match target.as_ref().map(|t| t.codec_device()) {
            Some(Ok(device)) => (device, true),
            Some(Err(error)) => {
                tracing::debug!(%error, "PyroWave renderer adapter unavailable, using default device");
                (Device::default_device()?, false)
            }
            None => (Device::default_device()?, false),
        };
        Ok(Self {
            payload_type,
            device,
            frames,
            target: target.as_ref().map(Arc::downgrade).unwrap_or_default(),
            use_textures,
            decoder: None,
            current_timestamp: None,
            fragment: Vec::new(),
            next_fragment: None,
            ready_frames: VecDeque::with_capacity(MAX_QUEUED_FRAMES),
        })
    }

    pub(crate) fn try_push(&mut self, data: &[u8]) -> Result<bool, Error> {
        if self.ready_frames.len() >= MAX_QUEUED_FRAMES {
            return Ok(false);
        }
        let Some(ParsedRtp {
            sequence,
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

        let config = DecoderConfig {
            width: u32::from(hdr.width),
            height: u32::from(hdr.height),
            chroma: hdr.chroma,
        };
        if self.current_timestamp != Some(timestamp) {
            if self.current_timestamp.is_some() {
                self.next_fragment = None;
                self.fragment.clear();
                self.decode_if_ready(true)?;
                if let Some((_, decoder)) = self.decoder.as_mut() {
                    decoder.clear();
                }
            }
            // Finish the preceding packet set on its original device before switching.
            self.sync_target(config);
            self.current_timestamp = Some(timestamp);
        }
        let decoder = ensure_decoder(&self.device, &mut self.decoder, config)?;

        if hdr.start && hdr.end {
            self.next_fragment = None;
            self.fragment.clear();
            if let Err(error) = decoder.push_packet(body) {
                tracing::debug!(?error, "PyroWave decoder rejected packet");
            }
        } else if hdr.start {
            self.fragment.clear();
            self.fragment.extend_from_slice(body);
            self.next_fragment = Some(sequence.wrapping_add(1));
        } else if self.next_fragment == Some(sequence) {
            self.next_fragment = Some(sequence.wrapping_add(1));
            if self.fragment.len().saturating_add(body.len()) > MAX_FRAGMENT_BYTES {
                self.next_fragment = None;
                self.fragment.clear();
                return Ok(true);
            }
            self.fragment.extend_from_slice(body);
            if hdr.end {
                self.next_fragment = None;
                if let Err(error) = decoder.push_packet(&self.fragment) {
                    tracing::debug!(?error, "PyroWave decoder rejected fragmented packet");
                }
                self.fragment.clear();
            }
        } else {
            // A missing piece invalidates only this fragmented wavelet packet.
            self.next_fragment = None;
            self.fragment.clear();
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
        Ok(None)
    }

    pub(crate) fn take_keyframe_request(&mut self) -> bool {
        false
    }

    pub(crate) fn stop(&mut self) -> Result<(), Error> {
        self.decoder = None;
        self.ready_frames.clear();
        Ok(())
    }

    fn sync_target(&mut self, config: DecoderConfig) {
        let Some(target) = self.frames.gpu_target() else {
            self.target = Weak::new();
            self.use_textures = false;
            return;
        };
        if self.target.as_ptr() == Arc::as_ptr(&target) {
            return;
        }
        self.target = Arc::downgrade(&target);
        self.use_textures = match target.codec_device().and_then(|device| {
            let decoder = PyroWaveDecoder::new(&device, config)?;
            Ok((device, decoder))
        }) {
            Ok((device, decoder)) => {
                self.decoder = Some((config, decoder));
                self.device = device;
                true
            }
            Err(error) => {
                tracing::debug!(%error, "PyroWave renderer adapter unavailable, retaining packed decoding");
                false
            }
        };
    }

    fn decode_if_ready(&mut self, allow_partial: bool) -> Result<bool, Error> {
        let Some((_, decoder)) = self.decoder.as_mut() else {
            return Ok(false);
        };
        if !decoder.is_ready(allow_partial) {
            return Ok(false);
        }
        let config = decoder.config();
        let gpu_frame = self.target.upgrade().filter(|_| self.use_textures).and_then(
            |target| match target.decode(decoder) {
                Ok(frame) => Some(frame),
                Err(error) => {
                    tracing::warn!(%error, "PyroWave texture presentation unavailable on this device");
                    self.use_textures = false;
                    None
                }
            },
        );
        let pixels = match gpu_frame {
            Some(pixels) => pixels,
            None => {
                let mut bytes = Vec::new();
                #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
                {
                    decoder.decode_rgba(&mut bytes)?;
                    FramePixels::Rgba(bytes)
                }
                #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
                {
                    decoder.decode_bgra(&mut bytes)?;
                    FramePixels::Bgra(bytes)
                }
            }
        };
        decoder.clear();
        let frame = Frame {
            width: config.width,
            height: config.height,
            pixels,
            ready_at: Instant::now(),
        };
        if self.ready_frames.len() >= MAX_QUEUED_FRAMES {
            self.ready_frames.pop_front();
        }
        self.ready_frames.push_back(frame);
        Ok(true)
    }
}

fn ensure_decoder<'a>(
    device: &Device,
    slot: &'a mut Option<(DecoderConfig, PyroWaveDecoder)>,
    config: DecoderConfig,
) -> Result<&'a mut PyroWaveDecoder, Error> {
    if slot.as_ref().is_none_or(|(current, _)| *current != config) {
        *slot = Some((config, PyroWaveDecoder::new(device, config)?));
    }
    Ok(&mut slot
        .as_mut()
        .expect("decoder initialized for this configuration")
        .1)
}

struct ParsedRtp<'a> {
    sequence: u16,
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
        sequence: u16::from_be_bytes([data[2], data[3]]),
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

    #[tokio::test]
    #[ignore = "requires a compatible GPU with shareable codec textures"]
    async fn late_renderer_registration_preserves_the_inflight_frame() {
        let mut options = wgpu::InstanceDescriptor::new_without_display_handle();
        options.backends = if cfg!(any(target_os = "macos", target_os = "ios")) {
            wgpu::Backends::METAL
        } else if cfg!(target_os = "windows") {
            wgpu::Backends::DX12
        } else {
            wgpu::Backends::VULKAN
        };
        let instance = wgpu::Instance::new(options);
        let renderer = async || {
            let adapter = instance.request_adapter(&Default::default()).await.unwrap();
            adapter.request_device(&Default::default()).await.unwrap()
        };
        let (gpu, queue) = renderer().await;
        let target = GpuTarget::new(gpu.clone(), queue);
        let chroma = ChromaSubsampling::Yuv444;
        let mut enc = PyroWaveEncoder::new(
            &target.codec_device().unwrap(),
            EncoderConfig {
                width: 128,
                height: 64,
                chroma,
            },
        )
        .unwrap();
        let pixels = [32, 90, 180, 255].repeat(128 * 64);
        let encoded = enc.encode_bgra(&pixels, 128 * 4, 32 * 1024, 1180).unwrap();
        let packets: Vec<_> = encoded.iter_packets().collect();

        let frames = Frames::default();
        let mut decoder = PyroWaveRtpDecoder::new(106, frames.clone()).unwrap();
        let mut sequence = 0;
        let mut push =
            |decoder: &mut PyroWaveRtpDecoder, timestamp, start, end, marker, packet: &[u8]| {
                let mut body = encode_rtp_header(start, end, chroma, 128, 64).to_vec();
                body.extend_from_slice(packet);
                assert!(
                    decoder
                        .try_push(&wrap_rtp(106, sequence, timestamp, marker, &body))
                        .unwrap()
                );
                sequence += 1;
            };
        let first = packets[0];
        let (head, tail) = first.split_at(first.len() / 2);
        push(&mut decoder, 1, true, false, false, head);
        frames.set_gpu_target(Some(target));
        push(&mut decoder, 1, false, true, packets.len() == 1, tail);
        for (index, packet) in packets.iter().enumerate().skip(1) {
            push(
                &mut decoder,
                1,
                true,
                true,
                index + 1 == packets.len(),
                packet,
            );
        }
        for (index, packet) in packets.iter().enumerate() {
            push(
                &mut decoder,
                2,
                true,
                true,
                index + 1 == packets.len(),
                packet,
            );
        }
        let first = decoder.next_frame(Duration::ZERO).unwrap().unwrap();
        assert!(!matches!(first.pixels, FramePixels::Wgpu { .. }));
        let (replacement, queue) = renderer().await;
        frames.set_gpu_target(Some(GpuTarget::new(replacement.clone(), queue)));
        for (index, packet) in packets.iter().enumerate() {
            push(
                &mut decoder,
                3,
                true,
                true,
                index + 1 == packets.len(),
                packet,
            );
        }
        let second = decoder.next_frame(Duration::ZERO).unwrap().unwrap();
        assert!(matches!(second.pixels, FramePixels::Wgpu { device, .. } if device == gpu));
        let third = decoder.next_frame(Duration::ZERO).unwrap().unwrap();
        assert!(matches!(third.pixels, FramePixels::Wgpu { device, .. } if device == replacement));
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
        let bgra = [0u8, 0, 220, 255].repeat((w * h) as usize); // solid red
        let encoded = enc
            .encode_bgra(&bgra, (w * 4) as usize, 32 * 1024, 1180)
            .unwrap();

        let mut dec = PyroWaveRtpDecoder::new(106, Frames::default()).unwrap();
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
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let FramePixels::Rgba(bytes) = frame.pixels else {
            panic!("expected packed RGBA output")
        };
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let FramePixels::Bgra(bytes) = frame.pixels else {
            panic!("expected packed BGRA output")
        };
        let (r, b) = if cfg!(any(target_os = "android", target_os = "ios")) {
            (0, 2)
        } else {
            (2, 0)
        };
        assert!(bytes[center + r] > 180);
        assert!(bytes[center + 1] < 40);
        assert!(bytes[center + b] < 40);
        dec.stop().unwrap();
    }
}
