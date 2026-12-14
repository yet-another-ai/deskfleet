//! Verify colors after decoding onto GPU planes and sampling in the window shader.
use pyrowave::{ChromaSubsampling, DecoderConfig, EncoderConfig, PyroWaveDecoder, PyroWaveEncoder};

use crate::{FramePixels, GpuTarget, yuv_pipeline::YuvPipeline};

// 128 BGRA pixels make each row a multiple of wgpu's copy alignment.
const WIDTH: u32 = 128;
const HEIGHT: u32 = 64;
const STRIDE: u32 = WIDTH * 4;
const COLORS: [[u8; 4]; 4] = [
    [32, 67, 208, 255],
    [196, 154, 51, 255],
    [26, 182, 80, 255],
    [180, 98, 146, 255],
];

#[tokio::test]
#[ignore = "requires a compatible GPU with shareable codec textures"]
async fn samples_decoded_gpu_planes_in_the_window_shader() {
    let mut options = wgpu::InstanceDescriptor::new_without_display_handle();
    options.backends = if cfg!(target_os = "macos") {
        wgpu::Backends::METAL
    } else if cfg!(target_os = "windows") {
        wgpu::Backends::DX12
    } else {
        wgpu::Backends::VULKAN
    };
    let instance = wgpu::Instance::new(options);
    let adapter = instance.request_adapter(&Default::default()).await.unwrap();
    let (device, queue) = adapter.request_device(&Default::default()).await.unwrap();
    let target = GpuTarget::new(device.clone(), queue.clone());
    let codec_device = target.codec_device().unwrap();
    let mut pixels = Vec::with_capacity((STRIDE * HEIGHT) as usize);
    for y in 0..HEIGHT {
        for x in 0..WIDTH {
            pixels.extend_from_slice(
                &COLORS[2 * usize::from(y >= HEIGHT / 2) + usize::from(x >= WIDTH / 2)],
            );
        }
    }
    for chroma in [ChromaSubsampling::Yuv420, ChromaSubsampling::Yuv444] {
        let mut enc = PyroWaveEncoder::new(
            &codec_device,
            EncoderConfig {
                width: WIDTH,
                height: HEIGHT,
                chroma,
            },
        )
        .unwrap();
        let mut dec = PyroWaveDecoder::new(
            &codec_device,
            DecoderConfig {
                width: WIDTH,
                height: HEIGHT,
                chroma,
            },
        )
        .unwrap();
        let packet = enc
            .encode_bgra(&pixels, STRIDE as usize, 64 * 1024, 1180)
            .unwrap();
        for bytes in packet.iter_packets() {
            dec.push_packet(bytes).unwrap();
        }
        let FramePixels::Wgpu { planes, .. } = target.decode(&mut dec).unwrap() else {
            panic!("expected GPU planes")
        };
        // If sharing fails after the GPU finished decoding, the packed fallback
        // must still recover this very frame before the RTP worker clears it.
        let mut packed = Vec::new();
        dec.decode_bgra(&mut packed).unwrap();
        check_colors(&packed, chroma);
        drop(dec);
        for format in [
            wgpu::TextureFormat::Bgra8UnormSrgb,
            wgpu::TextureFormat::Bgra8Unorm,
        ] {
            verify_quadrants(&device, &queue, &planes, format, chroma);
        }
    }
}

fn verify_quadrants(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    planes: &[wgpu::Texture; 3],
    format: wgpu::TextureFormat,
    chroma: ChromaSubsampling,
) {
    let size = wgpu::Extent3d {
        width: WIDTH,
        height: HEIGHT,
        depth_or_array_layers: 1,
    };
    let pipeline = YuvPipeline::new(device, format);
    let output = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("PyroWave color check"),
        size,
        format,
        dimension: wgpu::TextureDimension::D2,
        mip_level_count: 1,
        sample_count: 1,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
        texture_binding_view_dimension: None,
    });
    let readback = device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: u64::from(STRIDE * HEIGHT),
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    pipeline.submit(
        device,
        queue,
        &output.create_view(&Default::default()),
        &pipeline.bind(device, planes),
        crate::rotation::VideoRotation::Deg0,
    );
    let mut commands = device.create_command_encoder(&Default::default());
    commands.copy_texture_to_buffer(
        output.as_image_copy(),
        wgpu::TexelCopyBufferInfo {
            buffer: &readback,
            layout: wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(STRIDE),
                rows_per_image: Some(HEIGHT),
            },
        },
        size,
    );
    queue.submit([commands.finish()]);
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    readback
        .slice(..)
        .map_async(wgpu::MapMode::Read, move |result| tx.send(result).unwrap());
    device.poll(wgpu::PollType::wait_indefinitely()).unwrap();
    rx.recv().unwrap().unwrap();
    let mapped = readback.slice(..).get_mapped_range().unwrap();
    check_colors(&mapped, chroma);
}

fn check_colors(pixels: &[u8], chroma: ChromaSubsampling) {
    for (index, expected) in COLORS.iter().enumerate() {
        let x = (1 + (index as u32 % 2) * 2) * WIDTH / 4;
        let y = (1 + (index as u32 / 2) * 2) * HEIGHT / 4;
        let offset = (y * STRIDE + x * 4) as usize;
        let sample = &pixels[offset..offset + 4];
        assert!(
            sample
                .iter()
                .zip(expected)
                .all(|(a, b)| a.abs_diff(*b) <= 4),
            "{chroma:?}: BGRA sample {sample:?}, expected {expected:?}"
        );
    }
}
