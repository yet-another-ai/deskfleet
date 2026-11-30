//! Safe PyroWave GPU decoder wrapper.

use crate::color::{yuv420p_to_rgba, yuv444p_to_rgba};
use crate::{ChromaSubsampling, Device, PyroWaveError};

#[cfg(any(
    target_os = "windows",
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    target_os = "ios"
))]
use crate::error::check_result;

#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2::{
    rc::{Retained, autoreleasepool},
    runtime::ProtocolObject,
};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2_metal::{
    MTLCommandBuffer, MTLCommandBufferStatus, MTLCommandQueue, MTLDevice, MTLOrigin,
    MTLPixelFormat, MTLRegion, MTLSize, MTLStorageMode, MTLTexture, MTLTextureDescriptor,
    MTLTextureUsage,
};

/// Borrowed `(Y, U, V)` planar slices returned by [`PyroWaveDecoder::decode_yuv`].
pub type YuvPlanes<'a> = (&'a [u8], &'a [u8], &'a [u8]);

/// Configuration for creating a [`PyroWaveDecoder`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DecoderConfig {
    /// Expected luma width in pixels (must be even for 4:2:0, in `1..=16384`).
    pub width: u32,
    /// Expected luma height in pixels (must be even for 4:2:0, in `1..=16384`).
    pub height: u32,
    /// Expected chroma subsampling format.
    pub chroma: ChromaSubsampling,
}

impl DecoderConfig {
    /// Validate decoder configuration before creating GPU resources.
    ///
    /// # Errors
    /// Returns [`PyroWaveError::InvalidArgument`] if dimensions are out of range
    /// or odd when using 4:2:0 subsampling.
    pub fn validate(&self) -> Result<(), PyroWaveError> {
        if self.width == 0 || self.height == 0 || self.width > 16_384 || self.height > 16_384 {
            return Err(PyroWaveError::InvalidArgument(
                "dimensions must be within 1..=16384",
            ));
        }
        if self.chroma == ChromaSubsampling::Yuv420 && (self.width & 1 != 0 || self.height & 1 != 0)
        {
            return Err(PyroWaveError::InvalidArgument(
                "4:2:0 chroma subsampling requires even dimensions",
            ));
        }
        Ok(())
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
struct MetalReadback {
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    planes: [Retained<ProtocolObject<dyn MTLTexture>>; 3],
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn create_shared_r8_texture(
    device: &ProtocolObject<dyn MTLDevice>,
    width: usize,
    height: usize,
) -> Result<Retained<ProtocolObject<dyn MTLTexture>>, PyroWaveError> {
    // SAFETY: `width` and `height` are validated to be within `1..=16384`.
    #[allow(unsafe_code)]
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            MTLPixelFormat::R8Unorm,
            width,
            height,
            false,
        )
    };
    desc.setUsage(MTLTextureUsage::ShaderWrite);
    desc.setStorageMode(MTLStorageMode::Shared);
    device
        .newTextureWithDescriptor(&desc)
        .ok_or(PyroWaveError::Backend {
            code: pyrowave_sys::pyrowave_result::PYROWAVE_ERROR_OUT_OF_DEVICE_MEMORY as i32,
            operation: "MTLDevice::newTextureWithDescriptor",
        })
}

/// GPU-accelerated PyroWave frame decoder (Vulkan on Windows/Linux/Android,
/// Metal on macOS/iOS).
pub struct PyroWaveDecoder {
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    raw: pyrowave_sys::pyrowave_decoder,
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    metal_readback: MetalReadback,
    _device: Device,
    config: DecoderConfig,
    y_plane: Vec<u8>,
    u_plane: Vec<u8>,
    v_plane: Vec<u8>,
}

// SAFETY: `PyroWaveDecoder` owns its native decoder (and Metal command queue /
// output textures on Apple targets) exclusively and mutates them only behind
// `&mut self`.
#[allow(unsafe_code)]
unsafe impl Send for PyroWaveDecoder {}

impl Drop for PyroWaveDecoder {
    fn drop(&mut self) {
        #[cfg(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))]
        {
            if !self.raw.is_null() {
                // SAFETY: `self.raw` is a valid decoder and `self._device` is still alive.
                #[allow(unsafe_code)]
                unsafe {
                    pyrowave_sys::pyrowave_decoder_destroy(self.raw);
                }
                self.raw = std::ptr::null_mut();
            }
        }
    }
}

impl PyroWaveDecoder {
    /// Create a new PyroWave decoder on `device`.
    ///
    /// Automatically selects PyroWave's fragment-shader iDWT path on mobile
    /// Vulkan GPUs that report preferring it.
    ///
    /// # Errors
    /// Returns an error if the configuration is invalid or GPU initialization fails.
    pub fn new(device: &Device, config: DecoderConfig) -> Result<Self, PyroWaveError> {
        config.validate()?;

        let width = config.width as usize;
        let height = config.height as usize;
        let (cw, ch) = match config.chroma {
            ChromaSubsampling::Yuv420 => (width / 2, height / 2),
            ChromaSubsampling::Yuv444 => (width, height),
        };

        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
        {
            let info = pyrowave_sys::pyrowave_decoder_create_info {
                device: device.raw(),
                width: config.width as core::ffi::c_int,
                height: config.height as core::ffi::c_int,
                chroma: config.chroma.to_sys(),
                fragment_path: device.prefers_fragment_decode(),
            };
            let mut raw: pyrowave_sys::pyrowave_decoder = std::ptr::null_mut();
            // SAFETY: `info` references a live device and `raw` is a valid out-pointer.
            #[allow(unsafe_code)]
            let res = unsafe { pyrowave_sys::pyrowave_decoder_create(&info, &mut raw) };
            check_result(res, "pyrowave_decoder_create")?;
            if raw.is_null() {
                return Err(PyroWaveError::Backend {
                    code: -1,
                    operation: "pyrowave_decoder_create",
                });
            }
            Ok(Self {
                raw,
                _device: device.clone(),
                config,
                y_plane: vec![0u8; width * height],
                u_plane: vec![128u8; cw * ch],
                v_plane: vec![128u8; cw * ch],
            })
        }

        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let mtl = device.mtl_device();
            let metal_readback = autoreleasepool(|_| -> Result<MetalReadback, PyroWaveError> {
                let queue = mtl.newCommandQueue().ok_or(PyroWaveError::Backend {
                    code: pyrowave_sys::pyrowave_result::PYROWAVE_ERROR_OUT_OF_DEVICE_MEMORY as i32,
                    operation: "MTLDevice::newCommandQueue",
                })?;
                let planes = [
                    create_shared_r8_texture(mtl, width, height)?,
                    create_shared_r8_texture(mtl, cw, ch)?,
                    create_shared_r8_texture(mtl, cw, ch)?,
                ];
                Ok(MetalReadback { queue, planes })
            })?;

            let info = pyrowave_sys::pyrowave_decoder_create_info {
                device: device.raw(),
                width: config.width as core::ffi::c_int,
                height: config.height as core::ffi::c_int,
                chroma: config.chroma.to_sys(),
            };
            let mut raw: pyrowave_sys::pyrowave_decoder = std::ptr::null_mut();
            // SAFETY: `info` references a live device and `raw` is a valid out-pointer.
            #[allow(unsafe_code)]
            let res = unsafe { pyrowave_sys::pyrowave_decoder_create(&info, &mut raw) };
            check_result(res, "pyrowave_decoder_create")?;
            if raw.is_null() {
                return Err(PyroWaveError::Backend {
                    code: -1,
                    operation: "pyrowave_decoder_create",
                });
            }
            Ok(Self {
                raw,
                metal_readback,
                _device: device.clone(),
                config,
                y_plane: vec![0u8; width * height],
                u_plane: vec![128u8; cw * ch],
                v_plane: vec![128u8; cw * ch],
            })
        }

        #[cfg(not(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )))]
        {
            let _ = (device, cw, ch);
            Err(PyroWaveError::Unavailable(
                "PyroWave is not supported on this platform",
            ))
        }
    }

    /// Return this decoder's configuration.
    #[must_use]
    pub fn config(&self) -> DecoderConfig {
        self.config
    }

    /// Discard all currently queued packets.
    pub fn clear(&mut self) {
        #[cfg(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))]
        {
            // SAFETY: `self.raw` is a valid live decoder handle owned by `self`.
            #[allow(unsafe_code)]
            unsafe {
                pyrowave_sys::pyrowave_decoder_clear(self.raw);
            }
        }
    }

    /// Push one PyroWave network packet into the decoder's frame assembler.
    ///
    /// # Errors
    /// Returns an error if the packet is empty or malformed.
    pub fn push_packet(&mut self, packet: &[u8]) -> Result<(), PyroWaveError> {
        if packet.is_empty() {
            return Err(PyroWaveError::InvalidArgument(
                "pyrowave packet must not be empty",
            ));
        }
        #[cfg(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))]
        {
            // SAFETY: `self.raw` is valid and `packet` stays alive for the duration of the call.
            #[allow(unsafe_code)]
            let res = unsafe {
                pyrowave_sys::pyrowave_decoder_push_packet(
                    self.raw,
                    packet.as_ptr().cast(),
                    packet.len(),
                )
            };
            check_result(res, "pyrowave_decoder_push_packet")
        }
        #[cfg(not(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )))]
        {
            Err(PyroWaveError::Unavailable(
                "PyroWave is not supported on this platform",
            ))
        }
    }

    /// Return whether enough packets have arrived to decode the queued frame.
    ///
    /// Pass `allow_partial_frame = false` for a complete frame, or `true` to
    /// decode gracefully when some packets were lost.
    #[must_use]
    pub fn is_ready(&self, allow_partial_frame: bool) -> bool {
        #[cfg(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))]
        {
            // SAFETY: `self.raw` is a valid live decoder handle owned by `self`.
            #[allow(unsafe_code)]
            unsafe {
                pyrowave_sys::pyrowave_decoder_decode_is_ready(self.raw, allow_partial_frame)
            }
        }
        #[cfg(not(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )))]
        {
            let _ = allow_partial_frame;
            false
        }
    }

    /// Decode the queued packets on the GPU and write packed RGBA pixels into `out_rgba`.
    ///
    /// Returns `(width, height)`.
    ///
    /// # Errors
    /// Returns an error if GPU decoding or readback fails.
    pub fn decode_rgba(&mut self, out_rgba: &mut Vec<u8>) -> Result<(u32, u32), PyroWaveError> {
        self.decode_into_internal_yuv()?;
        let width = self.config.width as usize;
        let height = self.config.height as usize;
        match self.config.chroma {
            ChromaSubsampling::Yuv420 => yuv420p_to_rgba(
                &self.y_plane,
                &self.u_plane,
                &self.v_plane,
                width,
                height,
                out_rgba,
            ),
            ChromaSubsampling::Yuv444 => yuv444p_to_rgba(
                &self.y_plane,
                &self.u_plane,
                &self.v_plane,
                width,
                height,
                out_rgba,
            ),
        }
        Ok((self.config.width, self.config.height))
    }

    /// Decode the queued packets on the GPU into internal planar YUV buffers
    /// and return `(y, u, v)` plane slices.
    ///
    /// # Errors
    /// Returns an error if GPU decoding or readback fails.
    pub fn decode_yuv(&mut self) -> Result<YuvPlanes<'_>, PyroWaveError> {
        self.decode_into_internal_yuv()?;
        Ok((&self.y_plane, &self.u_plane, &self.v_plane))
    }

    fn decode_into_internal_yuv(&mut self) -> Result<(), PyroWaveError> {
        let width = self.config.width as usize;
        let height = self.config.height as usize;
        let (cw, ch) = match self.config.chroma {
            ChromaSubsampling::Yuv420 => (width / 2, height / 2),
            ChromaSubsampling::Yuv444 => (width, height),
        };

        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
        {
            let _ = (height, ch);
            let format = match self.config.chroma {
                ChromaSubsampling::Yuv420 => {
                    pyrowave_sys::pyrowave_cpu_buffer_format::PYROWAVE_CPU_BUFFER_FORMAT_YUV420P
                }
                ChromaSubsampling::Yuv444 => {
                    pyrowave_sys::pyrowave_cpu_buffer_format::PYROWAVE_CPU_BUFFER_FORMAT_YUV444P
                }
            };
            let cpu_buffer = pyrowave_sys::pyrowave_cpu_buffer {
                data: [
                    self.y_plane.as_mut_ptr().cast(),
                    self.u_plane.as_mut_ptr().cast(),
                    self.v_plane.as_mut_ptr().cast(),
                ],
                row_stride_in_bytes: [width, cw, cw],
                plane_size_in_bytes: [self.y_plane.len(), self.u_plane.len(), self.v_plane.len()],
                width: self.config.width as core::ffi::c_int,
                height: self.config.height as core::ffi::c_int,
                format,
            };
            // SAFETY: `self.raw` is valid and `cpu_buffer` points to owned mutable planes.
            #[allow(unsafe_code)]
            let res = unsafe {
                pyrowave_sys::pyrowave_decoder_decode_cpu_buffer_synchronous(self.raw, &cpu_buffer)
            };
            check_result(res, "pyrowave_decoder_decode_cpu_buffer_synchronous")
        }

        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let raw = self.raw;
            let readback = &self.metal_readback;
            let y_plane = &mut self.y_plane;
            let u_plane = &mut self.u_plane;
            let v_plane = &mut self.v_plane;

            autoreleasepool(|_| {
                let cmd = readback
                    .queue
                    .commandBuffer()
                    .ok_or(PyroWaveError::Backend {
                        code: pyrowave_sys::pyrowave_result::PYROWAVE_ERROR_GENERIC as i32,
                        operation: "MTLCommandQueue::commandBuffer",
                    })?;

                let gpu = pyrowave_sys::pyrowave_gpu_buffers {
                    planes: [
                        Retained::as_ptr(&readback.planes[0])
                            .cast_mut()
                            .cast::<core::ffi::c_void>(),
                        Retained::as_ptr(&readback.planes[1])
                            .cast_mut()
                            .cast::<core::ffi::c_void>(),
                        Retained::as_ptr(&readback.planes[2])
                            .cast_mut()
                            .cast::<core::ffi::c_void>(),
                    ],
                };

                // SAFETY: `raw`, `cmd`, and `gpu.planes` all reference live retained objects.
                #[allow(unsafe_code)]
                let res = unsafe {
                    pyrowave_sys::pyrowave_decoder_decode_gpu_buffer(
                        raw,
                        Retained::as_ptr(&cmd)
                            .cast_mut()
                            .cast::<core::ffi::c_void>(),
                        &gpu,
                    )
                };
                check_result(res, "pyrowave_decoder_decode_gpu_buffer")?;

                cmd.commit();
                cmd.waitUntilCompleted();
                if cmd.status() == MTLCommandBufferStatus::Error {
                    return Err(PyroWaveError::Backend {
                        code: pyrowave_sys::pyrowave_result::PYROWAVE_ERROR_GENERIC as i32,
                        operation: "MTLCommandBuffer::waitUntilCompleted",
                    });
                }

                let dsts: [(&mut [u8], usize, usize); 3] = [
                    (y_plane.as_mut_slice(), width, height),
                    (u_plane.as_mut_slice(), cw, ch),
                    (v_plane.as_mut_slice(), cw, ch),
                ];
                for (plane, (dst, pw, ph)) in readback.planes.iter().zip(dsts) {
                    let region = MTLRegion {
                        origin: MTLOrigin { x: 0, y: 0, z: 0 },
                        size: MTLSize {
                            width: pw,
                            height: ph,
                            depth: 1,
                        },
                    };
                    let Some(ptr) = std::ptr::NonNull::new(dst.as_mut_ptr().cast()) else {
                        return Err(PyroWaveError::InvalidArgument("empty destination plane"));
                    };
                    // SAFETY: `dst` has length `pw * ph` (1 byte per R8Unorm texel) matching `region`.
                    #[allow(unsafe_code)]
                    unsafe {
                        plane.getBytes_bytesPerRow_fromRegion_mipmapLevel(ptr, pw, region, 0);
                    }
                }
                Ok(())
            })
        }

        #[cfg(not(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )))]
        {
            let _ = (width, height, cw, ch);
            Err(PyroWaveError::Unavailable(
                "PyroWave is not supported on this platform",
            ))
        }
    }
}
