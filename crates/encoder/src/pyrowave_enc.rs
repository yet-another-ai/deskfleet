//! Cross-platform PyroWave GPU encoder adapter for `deskfleet-encoder`.

use deskfleet_capture::Frame;
use pyrowave::{ChromaSubsampling, Device, EncoderConfig as PwConfig, PyroWaveEncoder};

use crate::{EncodedPacket, EncoderConfig, EncoderError};

/// Target per-packet boundary inside WebRTC's 1200-byte RTP payload MTU
/// (leaving room for the 6-byte `video/PYROWAVE` RTP header).
const PACKET_BOUNDARY: usize = 1180;

/// Lower and upper bounds on a single encoded PyroWave frame's bitstream budget.
const MIN_FRAME_BYTES: usize = 16 * 1024;
const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

pub(crate) struct PyroWaveVideoEncoder {
    encoder: PyroWaveEncoder,
    fps: f64,
    bitrate_bps: u32,
    packed_scratch: Vec<u8>,
}

impl PyroWaveVideoEncoder {
    pub(crate) fn new(config: &EncoderConfig) -> Result<Self, EncoderError> {
        let device = Device::default_device()
            .map_err(|error| EncoderError::Platform(format!("PyroWave device init: {error}")))?;
        let width = (config.width & !1).max(2);
        let height = (config.height & !1).max(2);
        let encoder = PyroWaveEncoder::new(
            &device,
            PwConfig {
                width,
                height,
                chroma: ChromaSubsampling::Yuv420,
            },
        )
        .map_err(|error| EncoderError::Platform(format!("PyroWave encoder init: {error}")))?;
        Ok(Self {
            encoder,
            fps: config.fps,
            bitrate_bps: config.bitrate_bps,
            packed_scratch: Vec::new(),
        })
    }

    pub(crate) fn encode(&mut self, frame: &Frame) -> Result<Vec<EncodedPacket>, EncoderError> {
        let pixels = frame.copy_pixels().map_err(|error| {
            EncoderError::Platform(format!("PyroWave surface readback: {error}"))
        })?;
        let stride = if frame.stride as usize >= frame.width as usize * 4
            && pixels.len() >= frame.stride as usize * frame.height as usize
        {
            frame.stride as usize
        } else {
            frame.width as usize * 4
        };
        let frame_budget = frame_byte_budget(self.bitrate_bps, self.fps);
        let encoded = self
            .encoder
            .encode_bgra(&pixels, stride, frame_budget, PACKET_BOUNDARY)
            .map_err(|error| EncoderError::Platform(format!("PyroWave encode: {error}")))?;
        if encoded.packets.is_empty() {
            return Ok(Vec::new());
        }
        encoded.pack_into(&mut self.packed_scratch);
        Ok(vec![EncodedPacket {
            data: self.packed_scratch.clone(),
            timestamp_ns: frame.timestamp_ns,
            duration_ns: (1_000_000_000.0 / self.fps) as u64,
            // PyroWave is intra-only: every frame is independently decodable.
            is_keyframe: true,
        }])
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
}
