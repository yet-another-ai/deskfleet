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
#[cfg(all(
    feature = "wgpu",
    any(target_os = "linux", target_os = "windows", target_os = "android")
))]
mod vulkan_plane;

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub use decoder::MetalFrame;
#[cfg(all(
    feature = "wgpu",
    any(target_os = "windows", target_os = "linux", target_os = "android")
))]
pub use decoder::VulkanFrame;
pub use decoder::{DecoderConfig, PyroWaveDecoder};
pub use device::{Device, api_version, is_available};
pub use encoder::{EncodedFrame, EncoderConfig, PyroWaveEncoder};
pub use error::PyroWaveError;

/// Chroma subsampling format for PyroWave encoding and decoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum ChromaSubsampling {
    /// 4:2:0 subsampling (half-resolution chroma, even luma dimensions required).
    Yuv420,
    /// 4:4:4 full-resolution chroma (crisp desktop text on very high-bandwidth LANs).
    #[default]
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

    #[test]
    fn detailed_444_planes_survive_quantization_if_gpu_available() {
        let Ok(device) = Device::default_device() else {
            eprintln!("SKIP: no compatible PyroWave GPU on this host");
            return;
        };
        let (width, height) = (256, 144);
        let chroma = ChromaSubsampling::Yuv444;
        let mut encoder = PyroWaveEncoder::new(
            &device,
            EncoderConfig {
                width,
                height,
                chroma,
            },
        )
        .unwrap();
        let mut decoder = PyroWaveDecoder::new(
            &device,
            DecoderConfig {
                width,
                height,
                chroma,
            },
        )
        .unwrap();

        // Dense coefficients in all three components exercise the intermediate
        // payload before rate control. Use a generous budget for reconstruction.
        let mut state = 45678u32;
        let planes: [Vec<_>; 3] = std::array::from_fn(|_| {
            (0..width * height)
                .map(|_| {
                    state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                    (state >> 24) as u8
                })
                .collect()
        });
        // Captured planes can have different row strides. Make padding visible
        // so including it in the GPU copy corrupts the reconstruction.
        let strides = [width as usize, width as usize + 3, width as usize + 16];
        let padded: [Vec<_>; 3] = std::array::from_fn(|i| {
            let mut pixels = vec![255; strides[i] * height as usize];
            for (row, src) in pixels
                .chunks_exact_mut(strides[i])
                .zip(planes[i].chunks_exact(width as usize))
            {
                row[..src.len()].copy_from_slice(src);
            }
            pixels
        });
        let frame = encoder
            .encode_yuv(
                &padded[0],
                &padded[1],
                &padded[2],
                strides,
                512 * 1024,
                1180,
            )
            .unwrap();
        for packet in frame.iter_packets() {
            decoder.push_packet(packet).unwrap();
        }
        assert!(decoder.is_ready(false));
        let (y, cb, cr) = decoder.decode_yuv().unwrap();
        for (component, (original, decoded)) in planes.iter().zip([y, cb, cr]).enumerate() {
            let error: usize = original
                .iter()
                .zip(decoded)
                .map(|(&a, &b)| usize::from(a.abs_diff(b)))
                .sum();
            assert!(
                error <= 3 * original.len(),
                "component {component} error {error}"
            );
        }
    }
}
