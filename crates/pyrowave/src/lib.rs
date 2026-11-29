//! Safe, idiomatic Rust bindings to `Themaister/pyrowave`.
//!
//! PyroWave is an ultra-low-latency, intra-only GPU wavelet video codec built
//! for high-bandwidth LAN streaming (~200+ Mbps). This crate wraps
//! `pyrowave-sys` with RAII lifetime safety across Vulkan (Windows, Linux,
//! Android) and Metal (macOS, iOS).

pub mod color;
mod decoder;
mod device;
mod encoder;
mod error;
pub mod framing;

pub use decoder::{DecoderConfig, PyroWaveDecoder};
pub use device::{Device, api_version, is_available};
pub use encoder::{EncodedFrame, EncoderConfig, PyroWaveEncoder};
pub use error::PyroWaveError;

/// Chroma subsampling format for PyroWave encoding and decoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum ChromaSubsampling {
    /// 4:2:0 subsampling (half-resolution chroma, even luma dimensions required).
    #[default]
    Yuv420,
    /// 4:4:4 full-resolution chroma (crisp desktop text on very high-bandwidth LANs).
    Yuv444,
}

impl ChromaSubsampling {
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    pub(crate) fn to_sys(self) -> pyrowave_sys::pyrowave_chroma_subsampling {
        match self {
            Self::Yuv420 => {
                pyrowave_sys::pyrowave_chroma_subsampling::PYROWAVE_CHROMA_SUBSAMPLING_420
            }
            Self::Yuv444 => {
                pyrowave_sys::pyrowave_chroma_subsampling::PYROWAVE_CHROMA_SUBSAMPLING_444
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_version_is_v1() {
        let (major, _minor, _patch) = api_version();
        assert_eq!(major, 1);
    }

    #[test]
    fn config_validation_rejects_invalid_sizes() {
        assert!(
            EncoderConfig {
                width: 0,
                height: 64,
                chroma: ChromaSubsampling::Yuv420,
            }
            .validate()
            .is_err()
        );
        assert!(
            EncoderConfig {
                width: 65,
                height: 64,
                chroma: ChromaSubsampling::Yuv420,
            }
            .validate()
            .is_err()
        );
        assert!(
            EncoderConfig {
                width: 65,
                height: 64,
                chroma: ChromaSubsampling::Yuv444,
            }
            .validate()
            .is_ok()
        );
    }

    #[test]
    fn gpu_encode_decode_roundtrip_if_available() {
        let Ok(device) = Device::default_device() else {
            eprintln!("SKIP: no compatible PyroWave GPU on this host");
            return;
        };

        let (width, height) = (256u32, 144u32);
        let mut encoder = PyroWaveEncoder::new(
            &device,
            EncoderConfig {
                width,
                height,
                chroma: ChromaSubsampling::Yuv420,
            },
        )
        .expect("create pyrowave encoder");
        let mut decoder = PyroWaveDecoder::new(
            &device,
            DecoderConfig {
                width,
                height,
                chroma: ChromaSubsampling::Yuv420,
            },
        )
        .expect("create pyrowave decoder");

        // Solid red BGRA frame (B=0, G=0, R=220, A=255).
        let bgra: Vec<u8> = [0u8, 0, 220, 255].repeat((width * height) as usize);
        let encoded = encoder
            .encode_bgra(&bgra, (width * 4) as usize, 64 * 1024, 1180)
            .expect("encode bgra frame");
        assert!(!encoded.packets.is_empty());

        for packet in encoded.iter_packets() {
            decoder.push_packet(packet).expect("push pyrowave packet");
        }
        assert!(decoder.is_ready(false));

        let mut rgba = Vec::new();
        let (dw, dh) = decoder.decode_rgba(&mut rgba).expect("decode rgba frame");
        assert_eq!((dw, dh), (width, height));
        assert_eq!(rgba.len(), (width * height * 4) as usize);

        // Verify center pixel is strongly red.
        let center = ((height / 2) * width + (width / 2)) as usize * 4;
        assert!(
            rgba[center] > 180,
            "expected red R > 180, got {}",
            rgba[center]
        );
        assert!(
            rgba[center + 1] < 40,
            "expected red G < 40, got {}",
            rgba[center + 1]
        );
        assert!(
            rgba[center + 2] < 40,
            "expected red B < 40, got {}",
            rgba[center + 2]
        );
        assert_eq!(rgba[center + 3], 255);
    }
}
