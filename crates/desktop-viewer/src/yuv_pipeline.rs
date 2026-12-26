//! Sample native or uploaded YUV planes directly into the presentation target.

use wgpu::util::DeviceExt;

use crate::rotation::VideoRotation;

const VERTEX_ENTRIES: [&str; 4] = ["vertex", "vertex_90", "vertex_180", "vertex_270"];

pub(crate) struct YuvPlanes {
    pub(crate) textures: [wgpu::Texture; 3],
    // Matches the two vec4s in video.wgsl. Frames own their conversion
    // metadata so a renegotiation cannot recolor a queued picture.
    pub(crate) conversion: [f32; 8],
}

impl YuvPlanes {
    pub(crate) fn pyrowave(textures: [wgpu::Texture; 3]) -> Self {
        Self {
            textures,
            // Planar full-range BT.709.
            conversion: [1., 0., 0., 0., 1.5748, 0.187324, 0.468124, 1.8556],
        }
    }
}

pub(crate) enum Source {
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    Packed,
    Yuv,
}

pub(crate) fn build_rotation_pipelines(
    device: &wgpu::Device,
    shader: &wgpu::ShaderModule,
    fragment: &str,
    target: wgpu::TextureFormat,
    source: Source,
    label: &str,
) -> ([wgpu::RenderPipeline; 4], wgpu::BindGroupLayout) {
    let mut entries = Vec::with_capacity(5);
    let texture_bindings: &[u32] = match source {
        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        Source::Packed => &[0],
        Source::Yuv => {
            entries.push(wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            });
            &[0, 2, 3]
        }
    };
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
    conversion: Option<([f32; 8], wgpu::Buffer)>,
}

impl YuvPipeline {
    pub(crate) fn new(device: &wgpu::Device, target: wgpu::TextureFormat) -> Self {
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("YUV presentation"),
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
            Source::Yuv,
            "YUV presentation",
        );
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("chroma sampling"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        Self {
            pipelines,
            bind_group_layout,
            sampler,
            conversion: None,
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
                label: Some("YUV to display"),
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

    pub(crate) fn bind(&mut self, device: &wgpu::Device, planes: &YuvPlanes) -> wgpu::BindGroup {
        if self
            .conversion
            .as_ref()
            .is_none_or(|(current, _)| *current != planes.conversion)
        {
            let buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("YUV conversion matrix"),
                contents: planes.conversion.map(f32::to_ne_bytes).as_flattened(),
                usage: wgpu::BufferUsages::UNIFORM,
            });
            self.conversion = Some((planes.conversion, buffer));
        }
        let (_, conversion) = self.conversion.as_ref().expect("matrix initialized above");
        let [y, cb, cr] = planes
            .textures
            .each_ref()
            .map(|plane| plane.create_view(&Default::default()));
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("YUV planes"),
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
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: conversion.as_entire_binding(),
                },
            ],
        })
    }
}
