use super::*;
use crate::{DecoderConfig, PyroWaveDecoder};

fn check_bgra444(device: Device, require_wgpu: bool) {
    let (width, height) = (129, 65);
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
    let stride = width as usize * 4 + 9;
    let mut pixels = vec![255; stride * height as usize];
    // Alternate the bars between frames to exercise staging reuse.
    let colors = [[0_u8, 0, 240, 255], [18, 211, 0, 255], [231, 0, 15, 255]];
    for phase in 0..3 {
        decoder.clear();
        for row in pixels.chunks_exact_mut(stride) {
            let (active, _) = row[..width as usize * 4].as_chunks_mut::<4>();
            for (x, dst) in active.iter_mut().enumerate() {
                *dst = colors[(x / 43 + phase) % 3];
            }
        }
        let frame = encoder
            .encode_bgra(&pixels, stride, 64 * 1024, 1180)
            .unwrap();
        // When BGRA stays on the GPU the CPU conversion never allocates Y/U/V.
        if require_wgpu {
            assert!(
                encoder.y_plane.is_empty(),
                "BGRA444 fell back to CPU conversion"
            );
        }
        for packet in frame.iter_packets() {
            decoder.push_packet(packet).unwrap();
        }
        let mut rgba = Vec::new();
        decoder.decode_rgba(&mut rgba).unwrap();
        for bar in 0..3 {
            let [b, g, r, _] = colors[(bar + phase) % 3];
            let offset = (32 * width as usize + 43 * bar + 21) * 4;
            for (&actual, expected) in rgba[offset..offset + 3].iter().zip([r, g, b]) {
                assert!(
                    actual.abs_diff(expected) <= 6,
                    "bar {bar}: {actual} vs {expected}"
                );
            }
        }
    }
}

#[test]
fn packed_bgra444_preserves_colors_and_stride_if_gpu_available() {
    if let Ok(device) = Device::default_device() {
        check_bgra444(device, false);
    }
}

#[cfg(feature = "wgpu")]
#[test]
#[ignore = "requires a GPU with wgpu/PyroWave texture sharing"]
fn wgpu_encodes_packed_bgra444_using_native_planes() {
    check_bgra444(Device::default_device().unwrap(), true);
}
