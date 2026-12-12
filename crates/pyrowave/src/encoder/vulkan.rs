//! Reuse three allocations across the conversion and codec Vulkan devices.
#![allow(unsafe_code)]

use std::ptr::NonNull;

use ash::vk;
use wgpu::hal::api::Vulkan;

use super::{EncoderConfig, convert::request_device};
use crate::{Device, PyroWaveError, error::check_result, vulkan_plane};
use std::sync::{Arc, atomic::AtomicBool};

/// Keeps the exporting device alive while its encoder-side images exist.
struct Export {
    targets: NonNull<pyrowave_sys::deskfleet_encode_targets>,
    _device: Device,
}

impl Drop for Export {
    fn drop(&mut self) {
        // SAFETY: this object owns the target set and retains its device.
        unsafe { pyrowave_sys::deskfleet_destroy_encode_targets(self.targets.as_ptr()) };
    }
}

pub(super) struct Targets {
    export: Export,
    raw: ash::Device,
    family: u32,
    images: [vk::Image; 3],
    first: bool,
}

impl Targets {
    pub(super) fn new(
        codec: &Device,
        config: EncoderConfig,
        failed: &Arc<AtomicBool>,
    ) -> Result<(Self, wgpu::Device, wgpu::Queue, [wgpu::Texture; 3]), PyroWaveError> {
        let mut frame = vulkan_plane::empty_frame();
        let mut targets = std::ptr::null_mut();
        // SAFETY: output handle storage is initialized for partial-failure cleanup;
        // codec and config belong to the encoder that will read these allocations.
        let result = unsafe {
            pyrowave_sys::deskfleet_create_encode_targets(
                codec.raw(),
                config.width,
                config.height,
                &mut frame,
                &mut targets,
            )
        };
        // SAFETY: the create call above transferred one handle per populated slot.
        let planes = unsafe { vulkan_plane::take_planes(&mut frame, result) }?;
        let export = Export {
            targets: NonNull::new(targets).ok_or(PyroWaveError::ExternalHandle(
                "missing Vulkan encode targets",
            ))?,
            _device: codec.clone(),
        };
        let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
        descriptor.backends = wgpu::Backends::VULKAN;
        let instance = wgpu::Instance::new(descriptor);
        let adapter = pollster::block_on(instance.enumerate_adapters(wgpu::Backends::VULKAN))
            .into_iter()
            .find(|adapter| {
                // SAFETY: query the physical device through its own live HAL instance.
                let Some(hal) = (unsafe { adapter.as_hal::<Vulkan>() }) else {
                    return false;
                };
                let mut ids = vk::PhysicalDeviceIDProperties::default();
                let mut properties = vk::PhysicalDeviceProperties2::default().push_next(&mut ids);
                unsafe {
                    hal.shared_instance()
                        .raw_instance()
                        .get_physical_device_properties2(
                            hal.raw_physical_device(),
                            &mut properties,
                        );
                }
                ids.device_uuid == frame.device_uuid && ids.driver_uuid == frame.driver_uuid
            })
            .ok_or(PyroWaveError::ExternalHandle(
                "encoder adapter unavailable to wgpu",
            ))?;
        let (device, queue) = request_device(&adapter, config, failed)?;
        // SAFETY: the guard covers every query of the device's enabled features.
        let hal = unsafe { device.as_hal::<Vulkan>() }
            .ok_or(PyroWaveError::ExternalHandle("wgpu requires Vulkan"))?;
        #[cfg(unix)]
        let extension = ash::khr::external_memory_fd::NAME;
        #[cfg(windows)]
        let extension = ash::khr::external_memory_win32::NAME;
        if !hal.enabled_device_extensions().contains(&extension) {
            return Err(PyroWaveError::ExternalHandle(
                "wgpu cannot import Vulkan memory",
            ));
        }
        let family = hal.queue_family_index();
        let raw = hal.raw_device().clone();
        drop(hal);

        let desc = wgpu::TextureDescriptor {
            label: Some("PyroWave conversion plane"),
            size: wgpu::Extent3d {
                width: config.width,
                height: config.height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::R8Unorm,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
            view_formats: &[],
            texture_binding_view_dimension: None,
        };
        let import = |plane| {
            vulkan_plane::import_plane(
                &device,
                plane,
                &desc,
                wgpu::TextureUses::COLOR_TARGET,
                // The encoder initialized the allocations and released them in GENERAL.
                wgpu::TextureUses::STORAGE_WRITE_ONLY,
                vk::ImageUsageFlags::from_raw(frame.image_usage),
            )
        };
        let [y, u, v] = planes;
        let planes = [import(y)?, import(u)?, import(v)?];
        let images = planes.each_ref().map(|(_, image)| *image);
        Ok((
            Self {
                export,
                family,
                raw,
                images,
                first: true,
            },
            device,
            queue,
            planes.map(|(texture, _)| texture),
        ))
    }

    pub(super) fn prepare(&self, gpu: &wgpu::Device) -> Result<wgpu::CommandBuffer, PyroWaveError> {
        self.barrier(gpu, true)
    }

    pub(super) fn release(&self, gpu: &wgpu::Device) -> Result<wgpu::CommandBuffer, PyroWaveError> {
        self.barrier(gpu, false)
    }

    fn barrier(
        &self,
        gpu: &wgpu::Device,
        acquire: bool,
    ) -> Result<wgpu::CommandBuffer, PyroWaveError> {
        let mut commands = gpu.create_command_encoder(&Default::default());
        let general = vk::ImageLayout::GENERAL;
        let color = vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL;
        let ignored = vk::QUEUE_FAMILY_IGNORED;
        let external = vk::QUEUE_FAMILY_EXTERNAL;
        let color_access =
            vk::AccessFlags::COLOR_ATTACHMENT_WRITE | vk::AccessFlags::COLOR_ATTACHMENT_READ;
        // Ownership always crosses in GENERAL. While wgpu uses the planes its
        // COLOR_TARGET state denotes COLOR_ATTACHMENT_OPTIMAL. Restore that
        // tracked layout between frames; wgpu inserts the initial transition.
        let local = self.images.map(|image| {
            vk::ImageMemoryBarrier::default()
                .image(image)
                .subresource_range(
                    vk::ImageSubresourceRange::default()
                        .aspect_mask(vk::ImageAspectFlags::COLOR)
                        .level_count(1)
                        .layer_count(1),
                )
                .src_queue_family_index(ignored)
                .dst_queue_family_index(ignored)
                .old_layout(if acquire { general } else { color })
                .new_layout(if acquire { color } else { general })
                .src_access_mask(if acquire {
                    vk::AccessFlags::empty()
                } else {
                    color_access
                })
                .dst_access_mask(if acquire {
                    color_access
                } else {
                    vk::AccessFlags::empty()
                })
        });
        let transfer = local.map(|barrier| {
            barrier
                .old_layout(general)
                .new_layout(general)
                .src_queue_family_index(if acquire { external } else { self.family })
                .dst_queue_family_index(if acquire { self.family } else { external })
                .src_access_mask(if acquire {
                    vk::AccessFlags::empty()
                } else {
                    vk::AccessFlags::MEMORY_WRITE
                })
                .dst_access_mask(if acquire {
                    vk::AccessFlags::MEMORY_READ | vk::AccessFlags::MEMORY_WRITE
                } else {
                    vk::AccessFlags::empty()
                })
        });
        // SAFETY: these are the images imported onto commands' Vulkan device.
        // The render pass in this submission retains all three until completion.
        unsafe {
            commands.as_hal_mut::<Vulkan, _, _>(|encoder| {
                let encoder = encoder.ok_or(PyroWaveError::ExternalHandle(
                    "unavailable Vulkan command encoder",
                ))?;
                let insert = |barriers: &[vk::ImageMemoryBarrier<'_>]| {
                    self.raw.cmd_pipeline_barrier(
                        encoder.raw_handle(),
                        vk::PipelineStageFlags::ALL_COMMANDS,
                        vk::PipelineStageFlags::ALL_COMMANDS,
                        vk::DependencyFlags::empty(),
                        &[],
                        &[],
                        barriers,
                    )
                };
                if acquire {
                    insert(&transfer);
                    if !self.first {
                        insert(&local);
                    }
                } else {
                    insert(&local);
                    insert(&transfer);
                }
                Ok(())
            })
        }?;
        Ok(commands.finish())
    }

    pub(super) fn encode(
        &mut self,
        encoder: pyrowave_sys::pyrowave_encoder,
        budget: usize,
    ) -> Result<(), PyroWaveError> {
        self.first = false;
        let rate = pyrowave_sys::pyrowave_rate_control {
            maximum_bitstream_size: budget,
        };
        // SAFETY: this peer finished writing and released its three allocations.
        // The encoder reacquires them for sampling and releases them before its
        // packetization fence signals, before another conversion can be submitted.
        let res = unsafe {
            pyrowave_sys::deskfleet_encode_shared_planes(
                encoder,
                self.export.targets.as_ptr(),
                &rate,
            )
        };
        check_result(res, "encode shared Vulkan planes")
    }
}
