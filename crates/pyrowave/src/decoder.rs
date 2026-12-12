//! Safe PyroWave GPU decoder wrapper.

use crate::color::{yuv420p_to_pixels, yuv444p_to_pixels};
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
mod metal;
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub use metal::MetalFrame;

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
    metal: metal::Output,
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
                y_plane: Vec::new(),
                u_plane: Vec::new(),
                v_plane: Vec::new(),
            })
        }

        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let metal = metal::Output::new(device)?;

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
                metal,
                _device: device.clone(),
                config,
                y_plane: Vec::new(),
                u_plane: Vec::new(),
                v_plane: Vec::new(),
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
            let _ = device;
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
        self.decode_pixels::<false>(out_rgba)
    }

    /// Decode directly into packed BGRA pixels for desktop presentation.
    ///
    /// # Errors
    /// Returns an error if GPU decoding or readback fails.
    pub fn decode_bgra(&mut self, out_bgra: &mut Vec<u8>) -> Result<(u32, u32), PyroWaveError> {
        self.decode_pixels::<true>(out_bgra)
    }

    fn decode_pixels<const BGRA: bool>(
        &mut self,
        pixels: &mut Vec<u8>,
    ) -> Result<(u32, u32), PyroWaveError> {
        self.decode_into_internal_yuv()?;
        let width = self.config.width as usize;
        let height = self.config.height as usize;
        match self.config.chroma {
            ChromaSubsampling::Yuv420 => yuv420p_to_pixels::<BGRA>(
                &self.y_plane,
                &self.u_plane,
                &self.v_plane,
                width,
                height,
                pixels,
            ),
            ChromaSubsampling::Yuv444 => yuv444p_to_pixels::<BGRA>(
                &self.y_plane,
                &self.u_plane,
                &self.v_plane,
                width,
                height,
                pixels,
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

        self.y_plane.resize(width * height, 0);
        self.u_plane.resize(cw * ch, 128);
        self.v_plane.resize(cw * ch, 128);

        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
        {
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
            self.metal.readback(
                self.raw,
                self.config,
                [&mut self.y_plane, &mut self.u_plane, &mut self.v_plane],
            )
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

#[cfg(all(
    feature = "wgpu",
    any(target_os = "windows", target_os = "linux", target_os = "android")
))]
mod vulkan;
#[cfg(all(
    feature = "wgpu",
    any(target_os = "windows", target_os = "linux", target_os = "android")
))]
pub use vulkan::VulkanFrame;

#[cfg(feature = "wgpu")]
fn plane_descriptor(width: u32, height: u32) -> wgpu::TextureDescriptor<'static> {
    wgpu::TextureDescriptor {
        label: Some("PyroWave decoded plane"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        dimension: wgpu::TextureDimension::D2,
        mip_level_count: 1,
        sample_count: 1,
        format: wgpu::TextureFormat::R8Unorm,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
        // wgpu 31+: None infers D2 from dimension and layer count.
        texture_binding_view_dimension: None,
    }
}

#[cfg(all(windows, feature = "wgpu"))]
mod dx12;
