//! Verify colors after decoding onto GPU planes and sampling in the window shader.
use pyrowave::{ChromaSubsampling, DecoderConfig, EncoderConfig, PyroWaveDecoder, PyroWaveEncoder};

use crate::frame::yuv420::{Chroma, Layout};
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
            let mut pipeline = YuvPipeline::new(&device, format);
            check_colors(
                &render(&device, &queue, &planes, format, &mut pipeline),
                chroma,
            );
        }
    }
}

fn render(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    planes: &crate::yuv_pipeline::YuvPlanes,
    format: wgpu::TextureFormat,
    pipeline: &mut YuvPipeline,
) -> Vec<u8> {
    let size = wgpu::Extent3d {
        width: WIDTH,
        height: HEIGHT,
        depth_or_array_layers: 1,
    };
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
    let binding = pipeline.bind(device, planes);
    pipeline.submit(
        device,
        queue,
        &output.create_view(&Default::default()),
        &binding,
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
    mapped.to_vec()
}

#[tokio::test]
#[ignore = "requires a wgpu adapter"]
async fn uploaded_yuv_matches_the_packed_fallback_across_format_changes() {
    let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
    let adapter = instance.request_adapter(&Default::default()).await.unwrap();
    let (device, queue) = adapter.request_device(&Default::default()).await.unwrap();
    let target = GpuTarget::new(device.clone(), queue.clone());
    for format in [
        wgpu::TextureFormat::Bgra8UnormSrgb,
        wgpu::TextureFormat::Bgra8Unorm,
    ] {
        let mut pipeline = YuvPipeline::new(&device, format);
        for chroma in [Chroma::I420, Chroma::Nv12, Chroma::Nv21] {
            let stride = WIDTH as usize + 16;
            let slice_height = HEIGHT as usize + 8;
            let y_bytes = stride * slice_height;
            let mut bytes = vec![0; y_bytes * 3 / 2];
            for y in 2..HEIGHT as usize + 2 {
                for x in 4..WIDTH as usize + 4 {
                    bytes[y * stride + x] = if x < 68 { 100 } else { 166 };
                    let offset = y_bytes + (y / 2) * stride;
                    let uv = offset + (x & !1);
                    let (u, v) = if y < 34 { (80, 153) } else { (170, 87) };
                    match chroma {
                        Chroma::I420 => {
                            let index = y_bytes + (y / 2) * (stride / 2) + x / 2;
                            bytes[index] = u;
                            bytes[index + y_bytes / 4] = v;
                        }
                        Chroma::Nv12 => bytes[uv..uv + 2].copy_from_slice(&[u, v]),
                        Chroma::Nv21 => bytes[uv..uv + 2].copy_from_slice(&[v, u]),
                    }
                }
            }
            for (bt709, full_range) in [(false, false), (true, false), (false, true), (true, true)]
            {
                let layout = Layout {
                    width: WIDTH,
                    height: HEIGHT,
                    stride,
                    slice_height,
                    crop_left: 4,
                    crop_top: 2,
                    chroma,
                    bt709,
                    full_range,
                };
                let FramePixels::Bgra(expected) = layout.frame(&bytes, None).unwrap().pixels else {
                    panic!("missing packed fallback")
                };
                let FramePixels::Wgpu { planes, .. } =
                    layout.frame(&bytes, Some(&target)).unwrap().pixels
                else {
                    panic!("missing GPU planes")
                };
                let actual = render(&device, &queue, &planes, format, &mut pipeline);
                for (row, pixels) in actual
                    .as_chunks::<{ STRIDE as usize }>()
                    .0
                    .iter()
                    .enumerate()
                {
                    // GPU chroma filtering interpolates at the quadrant boundary.
                    if row == 31 || row == 32 {
                        continue;
                    }
                    let offset = row * STRIDE as usize;
                    for (channel, (&gpu, &cpu)) in
                        pixels.iter().zip(&expected[offset..]).enumerate()
                    {
                        assert!(
                            gpu.abs_diff(cpu) <= 2,
                            "{format:?} {chroma:?} bt709={bt709} full_range={full_range} at {row}:{channel}: {gpu} != {cpu}"
                        );
                    }
                }
            }
        }
    }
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
