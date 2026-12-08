//! Cross-platform PyroWave GPU encoder adapter for `deskfleet-encoder`.

use deskfleet_capture::{Frame, PixelFormat};
use pyrowave::{ChromaSubsampling, Device, EncoderConfig as PwConfig, PyroWaveEncoder};

use crate::{EncodedPacket, EncoderConfig, EncoderError};

/// Target per-packet boundary inside WebRTC's 1200-byte RTP payload MTU
/// (leaving room for the 6-byte `video/PYROWAVE` RTP header).
const PACKET_BOUNDARY: usize = 1180;

/// Lower and upper bounds on a single encoded PyroWave frame's bitstream budget.
const MIN_FRAME_BYTES: usize = 16 * 1024;
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

pub(crate) struct PyroWaveVideoEncoder {
    device: Device,
    encoder: Option<PyroWaveEncoder>,
    fps: f64,
    bitrate_bps: u32,
}

impl PyroWaveVideoEncoder {
    pub(crate) fn new(config: &EncoderConfig) -> Result<Self, EncoderError> {
        // Validate the full capture dimensions before allocating a device. The
        // first actual surface determines the chroma and GPU buffer sizes.
        PwConfig {
            width: config.width,
            height: config.height,
            chroma: ChromaSubsampling::Yuv444,
        }
        .validate()
        .map_err(|error| EncoderError::InvalidConfig(error.to_string()))?;
        let device = Device::default_device()
            .map_err(|error| EncoderError::Platform(format!("PyroWave device init: {error}")))?;
        Ok(Self {
            device,
            encoder: None,
            fps: config.fps,
            bitrate_bps: config.bitrate_bps,
        })
    }

    fn encoder_for(&mut self, config: PwConfig) -> Result<&mut PyroWaveEncoder, EncoderError> {
        if self
            .encoder
            .as_ref()
            .is_none_or(|encoder| encoder.config() != config)
        {
            self.encoder = Some(PyroWaveEncoder::new(&self.device, config).map_err(|error| {
                EncoderError::Platform(format!("PyroWave encoder init: {error}"))
            })?);
        }
        Ok(self
            .encoder
            .as_mut()
            .expect("encoder initialized for this surface"))
    }

    pub(crate) fn encode(&mut self, frame: &Frame) -> Result<Vec<EncodedPacket>, EncoderError> {
        let frame_budget = frame_byte_budget(self.bitrate_bps, self.fps);
        let encoded = match frame.pixel_format {
            PixelFormat::Bgra8 => {
                let encoder = self.encoder_for(PwConfig {
                    width: frame.width,
                    height: frame.height,
                    chroma: ChromaSubsampling::Yuv444,
                })?;
                #[cfg(target_os = "linux")]
                let deskfleet_capture::surface::LinuxFrameStorage::Bgra(pixels) =
                    frame.surface().linux_storage()
                else {
                    return Err(EncoderError::Unsupported(
                        "PyroWave requires packed Linux BGRA",
                    ));
                };
                #[cfg(not(target_os = "linux"))]
                let readback = frame.copy_pixels().map_err(|error| {
                    EncoderError::Platform(format!("PyroWave surface readback: {error}"))
                })?;
                #[cfg(not(target_os = "linux"))]
                let pixels = readback.as_slice();
                let stride = if frame.stride as usize >= frame.width as usize * 4
                    && pixels.len() >= frame.stride as usize * frame.height as usize
                {
                    frame.stride as usize
                } else {
                    frame.width as usize * 4
                };
                encoder.encode_bgra(pixels, stride, frame_budget, PACKET_BOUNDARY)
            }
            #[cfg(target_os = "macos")]
            PixelFormat::Nv12 => {
                let encoder = self.encoder_for(PwConfig {
                    width: (frame.width & !1).max(2),
                    height: (frame.height & !1).max(2),
                    chroma: ChromaSubsampling::Yuv420,
                })?;
                // SAFETY: the frame owns this IOSurface and its backing pixel
                // buffer for the duration of this call.
                #[allow(unsafe_code)]
                unsafe {
                    encoder.encode_nv12_io_surface(
                        frame.surface().as_raw_ptr(),
                        frame_budget,
                        PACKET_BOUNDARY,
                    )
                }
            }
            #[cfg(not(target_os = "macos"))]
            PixelFormat::Nv12 => return Err(EncoderError::Unsupported("NV12 capture surface")),
        }
        .map_err(|error| EncoderError::Platform(format!("PyroWave encode: {error}")))?;
        Ok(self.finish(encoded, frame.timestamp_ns))
    }

    /// Pack one encoded frame into the single `EncodedPacket` the pipeline sends.
    fn finish(&self, encoded: pyrowave::EncodedFrame, timestamp_ns: u64) -> Vec<EncodedPacket> {
        if encoded.packets.is_empty() {
            return Vec::new();
        }
        let mut data = Vec::new();
        encoded.pack_into(&mut data);
        vec![EncodedPacket {
            data,
            timestamp_ns,
            duration_ns: (1_000_000_000.0 / self.fps) as u64,
            // PyroWave is intra-only: every frame is independently decodable.
            is_keyframe: true,
        }]
    }

    pub(crate) fn set_bitrate(&mut self, avg_bitrate_bps: u32, _max_bitrate_bps: u32) {
        self.bitrate_bps = avg_bitrate_bps;
    }

    pub(crate) fn set_fps(&mut self, fps: f64) {
        self.fps = fps;
    }
}

fn frame_byte_budget(bitrate_bps: u32, fps: f64) -> usize {
    let bytes = f64::from(bitrate_bps) / (8.0 * fps.max(1.0));
    (bytes as usize).clamp(MIN_FRAME_BYTES, MAX_FRAME_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_budget_scales_with_bitrate_and_fps() {
        // 240 Mbps @ 60 fps => 500 KB/frame.
        assert_eq!(frame_byte_budget(240_000_000, 60.0), 500_000);
        // Clamped at lower and upper bounds.
        assert_eq!(frame_byte_budget(100_000, 60.0), MIN_FRAME_BYTES);
        assert_eq!(frame_byte_budget(u32::MAX, 1.0), MAX_FRAME_BYTES);
    }

    #[cfg(any(target_os = "linux", target_os = "windows", target_os = "macos"))]
    #[test]
    #[ignore = "requires a capturable desktop and a PyroWave-capable GPU"]
    fn captured_pixel_format_selects_the_packed_chroma() {
        use std::time::{Duration, Instant};

        use deskfleet_capture::CaptureConfig;
        use pyrowave::framing::unpack_frame_packets;

        use crate::{Codec, Encoder};

        let display = deskfleet_capture::displays()
            .unwrap()
            .into_iter()
            .next()
            .expect("a capturable display");
        let mut encoder = None;
        let formats = [
            (PixelFormat::Bgra8, ChromaSubsampling::Yuv444),
            // Change surfaces while preserving dimensions and the encoder session.
            #[cfg(target_os = "macos")]
            (PixelFormat::Nv12, ChromaSubsampling::Yuv420),
            #[cfg(target_os = "macos")]
            (PixelFormat::Bgra8, ChromaSubsampling::Yuv444),
        ];
        for (pixel_format, chroma) in formats {
            let capture = deskfleet_capture::create_capture_stream(
                &display,
                &CaptureConfig {
                    fps: 30.0,
                    pixel_format,
                    ..CaptureConfig::default()
                },
            )
            .unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let frame = loop {
                if let Some(frame) = capture.poll_frame().unwrap() {
                    break frame;
                }
                assert!(Instant::now() < deadline, "capture produced no frame");
            };
            assert_eq!(frame.pixel_format, pixel_format);
            if pixel_format == PixelFormat::Nv12 {
                // A planar surface can only succeed via the direct GPU path.
                assert!(frame.copy_pixels().is_err());
            }
            let encoder = encoder.get_or_insert_with(|| {
                Encoder::new(&EncoderConfig {
                    width: frame.width,
                    height: frame.height,
                    fps: 30.0,
                    codec: Codec::PyroWave,
                    bitrate_bps: 250_000_000,
                    ..EncoderConfig::default()
                })
                .unwrap()
            });
            let packets = encoder.encode(&frame).unwrap();
            assert_eq!(packets.len(), 1);
            assert!(packets[0].is_keyframe);
            assert_eq!(packets[0].timestamp_ns, frame.timestamp_ns);
            let (header, slices) = unpack_frame_packets(&packets[0].data).unwrap();
            assert_eq!(header.chroma, chroma);
            if chroma == ChromaSubsampling::Yuv444 {
                assert_eq!(u32::from(header.width), frame.width);
                assert_eq!(u32::from(header.height), frame.height);
            }
            assert!(!slices.is_empty());
            capture.stop().unwrap();
        }
    }
}
