//! Sample full-range BT.709 planes directly into a renderer-owned color target.

use crate::rotation::VideoRotation;

const VERTEX_ENTRIES: [&str; 4] = ["vertex", "vertex_90", "vertex_180", "vertex_270"];

pub(crate) fn build_rotation_pipelines(
    device: &wgpu::Device,
    shader: &wgpu::ShaderModule,
    fragment: &str,
    target: wgpu::TextureFormat,
    texture_bindings: &[u32],
    label: &str,
) -> ([wgpu::RenderPipeline; 4], wgpu::BindGroupLayout) {
    let mut entries = Vec::with_capacity(texture_bindings.len() + 1);
    entries.push(wgpu::BindGroupLayoutEntry {
        binding: 1,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
        count: None,
    });
    for &binding in texture_bindings {
        entries.push(wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        });
    }
    let bind_group_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some(label),
        entries: &entries,
    });
    let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some(label),
        bind_group_layouts: &[Some(&bind_group_layout)],
        immediate_size: 0,
    });
    let pipelines = VERTEX_ENTRIES.map(|entry| {
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: shader,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                buffers: &[],
            },
            fragment: Some(wgpu::FragmentState {
                module: shader,
                entry_point: Some(fragment),
                compilation_options: Default::default(),
                targets: &[Some(target.into())],
            }),
            primitive: Default::default(),
            depth_stencil: None,
            multisample: Default::default(),
            multiview_mask: None,
            cache: None,
        })
    });
    (pipelines, bind_group_layout)
}

pub(crate) struct YuvPipeline {
    pipelines: [wgpu::RenderPipeline; 4],
    bind_group_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
}

impl YuvPipeline {
    pub(crate) fn new(device: &wgpu::Device, target: wgpu::TextureFormat) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("PyroWave YUV presentation"),
            source: wgpu::ShaderSource::Wgsl(include_str!("video.wgsl").into()),
        });
        let fragment = if target.has_srgb_suffix() {
            "fragment_yuv"
        } else {
            "fragment_yuv_unorm"
        };
        let (pipelines, bind_group_layout) = build_rotation_pipelines(
            device,
            &shader,
            fragment,
            target,
            &[0, 2, 3],
            "PyroWave YUV presentation",
        );
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("PyroWave chroma sampling"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        Self {
            pipelines,
            bind_group_layout,
            sampler,
        }
    }

    pub(crate) fn pipeline(&self, rotation: VideoRotation) -> &wgpu::RenderPipeline {
        &self.pipelines[rotation.quarter_turns()]
    }

    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    pub(crate) fn submit(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        target: &wgpu::TextureView,
        planes: &wgpu::BindGroup,
        rotation: VideoRotation,
    ) {
        let mut encoder = device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("PyroWave YUV to display"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                ..Default::default()
            });
            pass.set_pipeline(self.pipeline(rotation));
            pass.set_bind_group(0, planes, &[]);
            pass.draw(0..3, 0..1);
        }
        queue.submit([encoder.finish()]);
    }

    pub(crate) fn bind(
        &self,
        device: &wgpu::Device,
        planes: &[wgpu::Texture; 3],
    ) -> wgpu::BindGroup {
        let [y, cb, cr] = planes
            .each_ref()
            .map(|plane| plane.create_view(&Default::default()));
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("PyroWave YUV planes"),
            layout: &self.bind_group_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&y),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&cb),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&cr),
                },
            ],
        })
    }
}
