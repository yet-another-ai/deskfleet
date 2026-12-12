//! Share one BGRA upload and one BT.709 render pass across native encoders.
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use super::EncoderConfig;
#[cfg(any(target_os = "macos", target_os = "ios"))]
use super::metal::Targets;
#[cfg(any(target_os = "linux", target_os = "windows", target_os = "android"))]
use super::vulkan::Targets;
use crate::{Device, PyroWaveError};

pub(super) fn request_device(
    adapter: &wgpu::Adapter,
    config: EncoderConfig,
    failed: &Arc<AtomicBool>,
) -> Result<(wgpu::Device, wgpu::Queue), PyroWaveError> {
    let desc = wgpu::DeviceDescriptor {
        label: Some("PyroWave BGRA conversion"),
        required_limits: wgpu::Limits {
            max_texture_dimension_2d: config.width.max(config.height),
            max_buffer_size: u64::from(upload_pitch(config.width)) * u64::from(config.height),
            ..wgpu::Limits::downlevel_defaults()
        },
        ..Default::default()
    };
    let (gpu, queue) = pollster::block_on(adapter.request_device(&desc))
        .map_err(|_| PyroWaveError::Unavailable("cannot open wgpu conversion device"))?;
    let lost = Arc::clone(failed);
    gpu.set_device_lost_callback(move |_, _| lost.store(true, Ordering::Relaxed));
    let uncaptured = Arc::clone(failed);
    gpu.on_uncaptured_error(Arc::new(move |error| {
        tracing::debug!(%error, "wgpu BGRA conversion error");
        uncaptured.store(true, Ordering::Relaxed);
    }));
    Ok((gpu, queue))
}

fn upload_pitch(width: u32) -> u32 {
    (width * 4).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT)
}

pub(super) struct Converter {
    // Views and textures must be released before the native external allocation.
    views: [wgpu::TextureView; 3],
    targets: Targets,
    pipeline: wgpu::RenderPipeline,
    bind_group: wgpu::BindGroup,
    source: wgpu::Texture,
    upload: wgpu::Buffer,
    queue: wgpu::Queue,
    gpu: wgpu::Device,
    failed: Arc<AtomicBool>,
}

impl Converter {
    pub(super) fn new(codec: &Device, config: EncoderConfig) -> Result<Self, PyroWaveError> {
        let failed = Arc::new(AtomicBool::new(false));
        let (targets, gpu, queue, planes) = Targets::new(codec, config, &failed)?;
        let shader = gpu.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("PyroWave full-range BT.709"),
            source: wgpu::ShaderSource::Wgsl(include_str!("bgra444.wgsl").into()),
        });
        let pipeline = gpu.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("PyroWave BGRA to YUV444"),
            layout: None,
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("fullscreen"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("convert"),
                compilation_options: Default::default(),
                targets: &[const {
                    Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::R8Unorm,
                        blend: None,
                        write_mask: wgpu::ColorWrites::RED,
                    })
                }; 3],
            }),
            primitive: Default::default(),
            multisample: Default::default(),
            depth_stencil: None,
            multiview_mask: None,
            cache: None,
        });
        if failed.load(Ordering::Relaxed) {
            return Err(PyroWaveError::ShaderCompilation);
        }
        let size = wgpu::Extent3d {
            width: config.width,
            height: config.height,
            depth_or_array_layers: 1,
        };
        let source = gpu.create_texture(&wgpu::TextureDescriptor {
            label: Some("PyroWave packed BGRA"),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Bgra8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let upload = gpu.create_buffer(&wgpu::BufferDescriptor {
            label: Some("PyroWave reusable BGRA upload"),
            size: u64::from(upload_pitch(config.width)) * u64::from(config.height),
            usage: wgpu::BufferUsages::MAP_WRITE | wgpu::BufferUsages::COPY_SRC,
            mapped_at_creation: true,
        });
        let bind_group = gpu.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("PyroWave BGRA input"),
            layout: &pipeline.get_bind_group_layout(0),
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::TextureView(
                    &source.create_view(&Default::default()),
                ),
            }],
        });
        let views = planes
            .each_ref()
            .map(|texture| texture.create_view(&Default::default()));
        if failed.load(Ordering::Relaxed) {
            return Err(PyroWaveError::Unavailable(
                "cannot create wgpu conversion resources",
            ));
        }
        Ok(Self {
            failed,
            gpu,
            queue,
            targets,
            views,
            pipeline,
            bind_group,
            source,
            upload,
        })
    }

    pub(super) fn render(&mut self, pixels: &[u8], stride: usize) -> Result<(), PyroWaveError> {
        // Packetization completes the preceding native encode before we get here.
        // Wait on the private queue so the staging map callback has also run.
        self.gpu
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|_| PyroWaveError::ExternalHandle("wgpu upload did not complete"))?;
        self.check_device()?;
        let pitch = upload_pitch(self.source.width());
        let width_bytes = self.source.width() as usize * 4;
        {
            let mut mapped = self
                .upload
                .get_mapped_range_mut(..)
                .map_err(|_| PyroWaveError::ExternalHandle("cannot map wgpu BGRA upload"))?;
            if stride == pitch as usize {
                let len = mapped.len();
                mapped.copy_from_slice(&pixels[..len]);
            } else {
                for (y, row) in pixels
                    .chunks_exact(stride)
                    .take(self.source.height() as usize)
                    .enumerate()
                {
                    let offset = y * pitch as usize;
                    mapped
                        .slice(offset..offset + width_bytes)
                        .copy_from_slice(&row[..width_bytes]);
                }
            }
        }
        self.upload.unmap();
        let mut commands = self.gpu.create_command_encoder(&Default::default());
        commands.copy_buffer_to_texture(
            wgpu::TexelCopyBufferInfo {
                buffer: &self.upload,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(pitch),
                    rows_per_image: None,
                },
            },
            self.source.as_image_copy(),
            self.source.size(),
        );
        let attachments = self.views.each_ref().map(|view| {
            Some(wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                    store: wgpu::StoreOp::Store,
                },
            })
        });
        {
            let mut pass = commands.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("PyroWave BGRA to YUV444"),
                color_attachments: &attachments,
                ..Default::default()
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &self.bind_group, &[]);
            pass.draw(0..3, 0..1);
        }
        commands.map_buffer_on_submit(&self.upload, wgpu::MapMode::Write, .., |_| {});
        #[cfg(any(target_os = "linux", target_os = "windows", target_os = "android"))]
        {
            // Raw Vulkan ownership transfers must be separate from wgpu recording.
            // Queue submission preserves their order around the wgpu render pass.
            let acquire = self.targets.prepare(&self.gpu)?;
            let release = self.targets.release(&self.gpu)?;
            // wgpu 31+: submit returns Option<SubmissionIndex>.
            let submission = self.queue.submit([acquire, commands.finish(), release]);
            self.gpu
                .poll(wgpu::PollType::Wait {
                    submission_index: submission,
                    timeout: None,
                })
                .map_err(|_| PyroWaveError::ExternalHandle("Vulkan conversion did not complete"))?;
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        self.queue.submit([commands.finish()]);
        self.check_device()
    }

    fn check_device(&self) -> Result<(), PyroWaveError> {
        if self.failed.load(Ordering::Relaxed) {
            Err(PyroWaveError::Unavailable("wgpu conversion device failed"))
        } else {
            Ok(())
        }
    }

    pub(super) fn encode_native(
        &mut self,
        encoder: pyrowave_sys::pyrowave_encoder,
        budget: usize,
    ) -> Result<(), PyroWaveError> {
        self.targets.encode(encoder, budget)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ChromaSubsampling, PyroWaveEncoder};

    #[test]
    #[ignore = "requires a GPU with wgpu/PyroWave texture sharing"]
    fn lost_wgpu_device_retries_the_frame_with_cpu_planes() {
        let device = Device::default_device().unwrap();
        let config = EncoderConfig {
            width: 64,
            height: 64,
            chroma: ChromaSubsampling::Yuv444,
        };
        let mut encoder = PyroWaveEncoder::new(&device, config).unwrap();
        let stride = config.width as usize * 4;
        let pixels = vec![127; stride * config.height as usize];
        encoder.encode_bgra(&pixels, stride, 16384, 1180).unwrap();
        encoder
            .converter
            .get()
            .unwrap()
            .as_ref()
            .unwrap()
            .gpu
            .destroy();

        let recovered = encoder.encode_bgra(&pixels, stride, 16384, 1180).unwrap();
        assert!(!recovered.packets.is_empty());
        assert_eq!(encoder.y_plane.len(), 64 * 64);
        assert!(matches!(encoder.converter.get(), Some(None)));
    }
}
