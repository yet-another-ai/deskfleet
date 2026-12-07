//! Vulkan opaque-memory import. Each plane has a dedicated allocation on the
//! decoder device and a matching image on the renderer device.
#![allow(unsafe_code)]

use super::{DecoderConfig, PyroWaveDecoder, plane_descriptor};
use crate::{
    ChromaSubsampling, PyroWaveError,
    vulkan_plane::{Plane, empty_frame, import_plane, take_planes},
};
use ash::vk;
use wgpu::hal::api::Vulkan;

/// An immutable, completed GPU decode. The exported allocations remain alive
/// independently of the decoder, including after decoding the next frame.
pub struct VulkanFrame {
    config: DecoderConfig,
    planes: [Plane; 3],
    device_uuid: [u8; 16],
    driver_uuid: [u8; 16],
    usage: vk::ImageUsageFlags,
}

impl PyroWaveDecoder {
    /// Decode the current packet set directly into three exportable YUV planes.
    ///
    /// # Errors
    /// Returns an error when the driver cannot export this format or the GPU decode fails.
    pub fn decode_vulkan_frame(&mut self) -> Result<VulkanFrame, PyroWaveError> {
        let mut output = empty_frame();
        // SAFETY: the decoder is exclusively borrowed and the caller provides all out slots.
        let result =
            unsafe { pyrowave_sys::deskfleet_decode_external_frame(self.raw, &mut output) };
        Ok(VulkanFrame {
            config: self.config,
            // SAFETY: the decode call above transferred one handle per populated slot.
            planes: unsafe { take_planes(&mut output, result) }?,
            device_uuid: output.device_uuid,
            driver_uuid: output.driver_uuid,
            usage: vk::ImageUsageFlags::from_raw(output.image_usage),
        })
    }
}

impl VulkanFrame {
    /// Image dimensions and chroma subsampling.
    #[must_use]
    pub fn config(&self) -> DecoderConfig {
        self.config
    }

    /// Import the three completed images into the renderer and enqueue acquisition
    /// before any subsequent sampling on its queue.
    ///
    /// # Errors
    /// Returns an error for incompatible devices, drivers, sizes or memory handles.
    pub fn import_wgpu(
        self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
    ) -> Result<[wgpu::Texture; 3], PyroWaveError> {
        // SAFETY: these guards only inspect device identity and capabilities.
        let hal = unsafe { device.as_hal::<Vulkan>() }
            .ok_or(PyroWaveError::ExternalHandle("renderer requires Vulkan"))?;
        let queue_device = unsafe { queue.as_hal::<Vulkan>() }
            .ok_or(PyroWaveError::ExternalHandle(
                "renderer requires a Vulkan queue",
            ))?
            .raw_device()
            .handle();
        #[cfg(unix)]
        let extension = ash::khr::external_memory_fd::NAME;
        #[cfg(windows)]
        let extension = ash::khr::external_memory_win32::NAME;
        if queue_device != hal.raw_device().handle()
            || !hal.enabled_device_extensions().contains(&extension)
        {
            return Err(PyroWaveError::ExternalHandle(
                "incompatible Vulkan queue or external memory support",
            ));
        }
        let (device_uuid, driver_uuid) = crate::device::renderer::vulkan_ids(&hal);
        if device_uuid != self.device_uuid || driver_uuid != self.driver_uuid {
            return Err(PyroWaveError::ExternalHandle(
                "different Vulkan device or driver",
            ));
        }
        let family = hal.queue_family_index();
        let raw = hal.raw_device().clone();
        drop(hal);
        let (w, h) = (self.config.width, self.config.height);
        if w.max(h) > device.limits().max_texture_dimension_2d {
            return Err(PyroWaveError::ExternalHandle(
                "decoded frame exceeds renderer limits",
            ));
        }
        let (cw, ch) = match self.config.chroma {
            ChromaSubsampling::Yuv420 => (w / 2, h / 2),
            ChromaSubsampling::Yuv444 => (w, h),
        };
        let [y, u, v] = self.planes;
        let import = |plane, w, h| {
            import_plane(
                device,
                plane,
                &plane_descriptor(w, h),
                wgpu::TextureUses::RESOURCE | wgpu::TextureUses::COPY_SRC,
                wgpu::TextureUses::STORAGE_WRITE_ONLY,
                self.usage,
            )
        };
        let imported = [import(y, w, h)?, import(u, cw, ch)?, import(v, cw, ch)?];

        // PyroWave released ownership to EXTERNAL in GENERAL layout and waited
        // for the decode fence. Acquire those same subresources on this device.
        let barriers = imported.each_ref().map(|(_, image)| {
            vk::ImageMemoryBarrier::default()
                .src_queue_family_index(vk::QUEUE_FAMILY_EXTERNAL)
                .dst_queue_family_index(family)
                .old_layout(vk::ImageLayout::GENERAL)
                .new_layout(vk::ImageLayout::GENERAL)
                .dst_access_mask(vk::AccessFlags::MEMORY_READ | vk::AccessFlags::MEMORY_WRITE)
                .image(*image)
                .subresource_range(
                    vk::ImageSubresourceRange::default()
                        .aspect_mask(vk::ImageAspectFlags::COLOR)
                        .level_count(1)
                        .layer_count(1),
                )
        });
        let mut acquire = device.create_command_encoder(&Default::default());
        // SAFETY: raw is this command encoder's device. The second command buffer
        // in the same submission tracks all three textures through GPU completion.
        unsafe {
            acquire.as_hal_mut::<Vulkan, _, _>(|encoder| {
                let encoder = encoder.ok_or(PyroWaveError::ExternalHandle(
                    "unavailable Vulkan command encoder",
                ))?;
                raw.cmd_pipeline_barrier(
                    encoder.raw_handle(),
                    vk::PipelineStageFlags::TOP_OF_PIPE,
                    vk::PipelineStageFlags::ALL_COMMANDS,
                    vk::DependencyFlags::empty(),
                    &[],
                    &[],
                    &barriers,
                );
                Ok::<_, PyroWaveError>(())
            })?;
        }
        let planes = imported.map(|(texture, _)| texture);
        // A second command buffer places wgpu's GENERAL -> SHADER_READ_ONLY
        // transition after the native queue-family acquisition.
        let mut sample = device.create_command_encoder(&Default::default());
        sample.transition_resources(
            std::iter::empty(),
            planes.iter().map(|texture| wgpu::TextureTransition {
                texture,
                selector: None,
                state: wgpu::TextureUses::RESOURCE,
            }),
        );
        queue.submit([acquire.finish(), sample.finish()]);
        Ok(planes)
    }
}
