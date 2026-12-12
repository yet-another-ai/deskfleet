//! Hand the WGSL render targets to the encoder on the producer's Metal queue.

use objc2::{
    Message,
    rc::{Retained, autoreleasepool},
    runtime::ProtocolObject,
};
use objc2_metal::{MTLCommandQueue, MTLTexture};
use wgpu::hal::api::Metal;

use super::{EncoderConfig, convert::request_device};
use crate::{Device, PyroWaveError, error::check_result};
use std::sync::{Arc, atomic::AtomicBool};

pub(super) struct Targets {
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    planes: [Retained<ProtocolObject<dyn MTLTexture>>; 3],
}

impl Targets {
    #[allow(unsafe_code)]
    pub(super) fn new(
        codec: &Device,
        config: EncoderConfig,
        failed: &Arc<AtomicBool>,
    ) -> Result<(Self, wgpu::Device, wgpu::Queue, [wgpu::Texture; 3]), PyroWaveError> {
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = wgpu::Backends::METAL;
        let instance = wgpu::Instance::new(desc);
        let adapter = pollster::block_on(instance.enumerate_adapters(wgpu::Backends::METAL))
            .into_iter()
            .find(|adapter| {
                // SAFETY: only compare the identity of the borrowed Metal device.
                unsafe { adapter.as_hal::<Metal>() }
                    .is_some_and(|hal| std::ptr::eq(hal.raw_device(), codec.metal_device()))
            })
            .ok_or(PyroWaveError::Unavailable(
                "no matching Metal adapter for BGRA conversion",
            ))?;
        let (gpu, queue) = request_device(&adapter, config, failed)?;
        let textures = ["PyroWave Y", "PyroWave Cb", "PyroWave Cr"].map(|label| {
            gpu.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width: config.width,
                    height: config.height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::R8Unorm,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
                texture_binding_view_dimension: None,
            })
        });
        // SAFETY: retain each native object while its HAL guard is live.
        let keep_plane = |texture: &wgpu::Texture| {
            unsafe { texture.as_hal::<Metal>() }
                .map(|hal| hal.raw_handle().retain())
                .ok_or(PyroWaveError::ExternalHandle(
                    "missing Metal conversion texture",
                ))
        };
        let [y, cb, cr] = &textures;
        let targets = Self {
            queue: unsafe { queue.as_hal::<Metal>() }
                .map(|hal| hal.as_raw().retain())
                .ok_or(PyroWaveError::ExternalHandle(
                    "missing Metal conversion queue",
                ))?,
            planes: [keep_plane(y)?, keep_plane(cb)?, keep_plane(cr)?],
        };
        Ok((targets, gpu, queue, textures))
    }

    pub(super) fn encode(
        &mut self,
        encoder: pyrowave_sys::pyrowave_encoder,
        budget: usize,
    ) -> Result<(), PyroWaveError> {
        let rate_control = pyrowave_sys::pyrowave_rate_control {
            maximum_bitstream_size: budget,
        };
        let planes = self
            .planes
            .each_ref()
            .map(|tex| Retained::as_ptr(tex).cast_mut().cast());
        // SAFETY: wgpu submitted its render pass on this same queue, with these tracked textures
        // as attachments. Metal orders the native encoder reads after the render writes.
        // Packetization waits for compression to complete before the caller reuses the textures.
        #[allow(unsafe_code)]
        let result = autoreleasepool(|_| unsafe {
            pyrowave_sys::pyrowave_encoder_encode_metal444(
                encoder,
                Retained::as_ptr(&self.queue).cast_mut().cast(),
                planes.as_ptr(),
                &rate_control,
            )
        });
        check_result(result, "pyrowave_encoder_encode_metal444")
    }
}
