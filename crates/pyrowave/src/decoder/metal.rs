//! Metal output planes shared with the presentation device.

use objc2::{
    rc::{Retained, autoreleasepool},
    runtime::ProtocolObject,
};
use objc2_metal::{
    MTLCommandBuffer, MTLCommandBufferStatus, MTLCommandQueue, MTLDevice, MTLOrigin,
    MTLPixelFormat, MTLRegion, MTLSize, MTLStorageMode, MTLTexture, MTLTextureDescriptor,
    MTLTextureUsage,
};

use super::{DecoderConfig, PyroWaveDecoder};
use crate::{ChromaSubsampling, Device, PyroWaveError, error::check_result};

type Textures = [Retained<ProtocolObject<dyn MTLTexture>>; 3];

/// A decoded image in three shader-readable R8Unorm textures, ordered Y, Cb, Cr.
/// Decode commands have completed, so another queue on the same MTLDevice may
/// sample the textures immediately. Each frame owns independent planes.
pub struct MetalFrame {
    config: DecoderConfig,
    planes: Textures,
}

// SAFETY: The worker finishes its last write before publishing these textures.
// Metal objects can be retained and submitted from other threads, and the
// decoder does not recycle the planes when another consumer still owns them.
#[allow(unsafe_code)]
unsafe impl Send for MetalFrame {}
#[allow(unsafe_code)]
unsafe impl Sync for MetalFrame {}

impl MetalFrame {
    /// Image dimensions and the chroma subsampling of the planes.
    pub fn config(&self) -> DecoderConfig {
        self.config
    }

    /// The three textures can be retained independently for GPU submission.
    pub fn planes(&self) -> &[Retained<ProtocolObject<dyn MTLTexture>>; 3] {
        &self.planes
    }
}

pub(super) struct Output {
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    readback_planes: Option<Textures>,
}

impl Output {
    pub(super) fn new(device: &Device) -> Result<Self, PyroWaveError> {
        Ok(Self {
            queue: device
                .metal_device()
                .newCommandQueue()
                .ok_or(PyroWaveError::OutOfDeviceMemory)?,
            readback_planes: None,
        })
    }

    pub(super) fn readback(
        &mut self,
        raw: pyrowave_sys::pyrowave_decoder,
        config: DecoderConfig,
        dst: [&mut Vec<u8>; 3],
    ) -> Result<(), PyroWaveError> {
        autoreleasepool(|_| {
            if self.readback_planes.is_none() {
                self.readback_planes = Some(textures(
                    &self.queue.device(),
                    config,
                    MTLStorageMode::Shared,
                )?);
            }
            let planes = self.readback_planes.as_ref().expect("allocated above");
            decode(raw, &self.queue, planes)?;
            for (plane, dst) in planes.iter().zip(dst) {
                let width = plane.width();
                let height = plane.height();
                let region = MTLRegion {
                    origin: MTLOrigin { x: 0, y: 0, z: 0 },
                    size: MTLSize {
                        width,
                        height,
                        depth: 1,
                    },
                };
                let ptr = std::ptr::NonNull::new(dst.as_mut_ptr().cast()).expect("nonempty plane");
                // SAFETY: decode_into_internal_yuv sized each output for this R8 plane.
                #[allow(unsafe_code)]
                unsafe {
                    plane.getBytes_bytesPerRow_fromRegion_mipmapLevel(ptr, width, region, 0);
                }
            }
            Ok(())
        })
    }
}

impl PyroWaveDecoder {
    /// Decode to immutable GPU-resident YUV planes with no pixel readback.
    ///
    /// # Errors
    /// Returns an error if output allocation, decode or GPU submission fails.
    pub fn decode_metal_frame(&mut self) -> Result<MetalFrame, PyroWaveError> {
        autoreleasepool(|_| {
            let planes = textures(
                self._device.metal_device(),
                self.config,
                MTLStorageMode::Private,
            )?;
            decode(self.raw, &self.metal.queue, &planes)?;
            Ok(MetalFrame {
                config: self.config,
                planes,
            })
        })
    }
}

fn textures(
    device: &ProtocolObject<dyn MTLDevice>,
    config: DecoderConfig,
    storage: MTLStorageMode,
) -> Result<Textures, PyroWaveError> {
    let width = config.width as usize;
    let height = config.height as usize;
    let (cw, ch) = match config.chroma {
        ChromaSubsampling::Yuv420 => (width / 2, height / 2),
        ChromaSubsampling::Yuv444 => (width, height),
    };
    let make = |w, h| {
        // SAFETY: the validated decoder configuration gives nonzero plane dimensions.
        #[allow(unsafe_code)]
        let desc = unsafe {
            MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                MTLPixelFormat::R8Unorm,
                w,
                h,
                false,
            )
        };
        desc.setUsage(MTLTextureUsage::ShaderWrite | MTLTextureUsage::ShaderRead);
        desc.setStorageMode(storage);
        device
            .newTextureWithDescriptor(&desc)
            .ok_or(PyroWaveError::OutOfDeviceMemory)
    };
    Ok([make(width, height)?, make(cw, ch)?, make(cw, ch)?])
}

fn decode(
    raw: pyrowave_sys::pyrowave_decoder,
    queue: &ProtocolObject<dyn MTLCommandQueue>,
    planes: &Textures,
) -> Result<(), PyroWaveError> {
    let cmd = queue
        .commandBuffer()
        .ok_or(PyroWaveError::OutOfDeviceMemory)?;
    let gpu = pyrowave_sys::pyrowave_gpu_buffers {
        planes: planes
            .each_ref()
            .map(|plane| Retained::as_ptr(plane).cast_mut().cast()),
    };
    // SAFETY: raw is the live decoder. The command buffer and three planes
    // belong to its MTLDevice and remain retained through completion.
    #[allow(unsafe_code)]
    let result = unsafe {
        pyrowave_sys::pyrowave_decoder_decode_gpu_buffer(
            raw,
            Retained::as_ptr(&cmd).cast_mut().cast(),
            &gpu,
        )
    };
    check_result(result, "pyrowave_decoder_decode_gpu_buffer")?;
    cmd.commit();
    cmd.waitUntilCompleted();
    if cmd.status() == MTLCommandBufferStatus::Error {
        return Err(PyroWaveError::Backend {
            code: -1,
            operation: "Metal frame decode",
        });
    }
    Ok(())
}

#[cfg(feature = "wgpu")]
impl MetalFrame {
    /// Import the completed planes into a renderer sharing the decode MTLDevice.
    ///
    /// # Errors
    /// Returns an error if the renderer uses a different device or backend.
    #[allow(unsafe_code)]
    pub fn import_wgpu(&self, device: &wgpu::Device) -> Result<[wgpu::Texture; 3], PyroWaveError> {
        use objc2_metal::{MTLResource, MTLTextureType};
        use wgpu::hal::{self, api::Metal};

        if self.config.width.max(self.config.height) > device.limits().max_texture_dimension_2d {
            return Err(PyroWaveError::ExternalHandle(
                "decoded frame exceeds renderer limits",
            ));
        }
        // SAFETY: this guard only inspects the Metal device identity.
        let hal = unsafe { device.as_hal::<Metal>() }
            .ok_or(PyroWaveError::ExternalHandle("renderer requires Metal"))?;
        if Retained::as_ptr(hal.raw_device()) != Retained::as_ptr(&self.planes[0].device()) {
            return Err(PyroWaveError::ExternalHandle("different Metal devices"));
        }
        drop(hal);
        Ok(self.planes.each_ref().map(|plane| {
            let width = plane.width() as u32;
            let height = plane.height() as u32;
            let desc = super::plane_descriptor(width, height);
            // SAFETY: decode_metal_frame creates single-layer, single-level 2D R8 planes
            // on the checked device. HAL retains the completed texture through GPU use.
            unsafe {
                let texture = hal::metal::Device::texture_from_raw(
                    plane.clone(),
                    desc.format,
                    MTLTextureType::Type2D,
                    1,
                    1,
                    hal::CopyExtent {
                        width,
                        height,
                        depth: 1,
                    },
                    None,
                );
                // wgpu 31+: `cleared: true` — the Metal decode path wrote valid plane data.
                device.create_texture_from_hal::<Metal>(
                    texture,
                    &desc,
                    wgpu::TextureUses::RESOURCE,
                    true,
                )
            }
        }))
    }
}
