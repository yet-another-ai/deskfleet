//! Safe PyroWave GPU encoder wrapper.

#[cfg(all(
    feature = "wgpu",
    any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )
))]
mod convert;
#[cfg(all(feature = "wgpu", any(target_os = "macos", target_os = "ios")))]
mod metal;
#[cfg(all(
    feature = "wgpu",
    any(target_os = "windows", target_os = "linux", target_os = "android")
))]
mod vulkan;

use crate::color::{bgra_to_yuv420p, bgra_to_yuv444p};
use crate::framing::pack_frame_packets;
use crate::{ChromaSubsampling, Device, PyroWaveError};

#[cfg(any(
    target_os = "windows",
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    target_os = "ios"
))]
use crate::error::check_result;

/// Configuration for creating a [`PyroWaveEncoder`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncoderConfig {
    /// Frame width in pixels (must be even for 4:2:0, in `1..=16384`).
    pub width: u32,
    /// Frame height in pixels (must be even for 4:2:0, in `1..=16384`).
    pub height: u32,
    /// Chroma subsampling format.
    pub chroma: ChromaSubsampling,
}

impl EncoderConfig {
    /// Validate encoder configuration before touching the GPU backend.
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

/// One encoded PyroWave frame and its packetized slices.
#[derive(Debug, Clone)]
pub struct EncodedFrame {
    /// Encoded luma width.
    pub width: u32,
    /// Encoded luma height.
    pub height: u32,
    /// Encoded chroma subsampling.
    pub chroma: ChromaSubsampling,
    /// Raw concatenated bitstream buffer backing `packets`.
    pub bitstream: Vec<u8>,
    /// `(offset, length)` ranges inside `bitstream`, one per PyroWave packet.
    pub packets: Vec<(usize, usize)>,
}

impl EncodedFrame {
    /// Iterate over each individual PyroWave network packet slice.
    pub fn iter_packets(&self) -> impl ExactSizeIterator<Item = &[u8]> {
        self.packets
            .iter()
            .map(|&(offset, size)| &self.bitstream[offset..offset + size])
    }

    /// Pack all packets of this frame into a single self-describing length-prefixed
    /// buffer suitable for DeskFleet's `EncodedPacket`.
    pub fn pack_into(&self, out: &mut Vec<u8>) {
        pack_frame_packets(
            self.width as u16,
            self.height as u16,
            self.chroma,
            self.iter_packets(),
            out,
        );
    }
}

/// GPU-accelerated PyroWave frame encoder.
///
/// The encoder holds a cloned [`Device`] handle so the underlying GPU device is
/// guaranteed to outlive the encoder handle.
pub struct PyroWaveEncoder {
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    raw: pyrowave_sys::pyrowave_encoder,
    // Declared AFTER `raw` and released in Drop only after `pyrowave_encoder_destroy`.
    _device: Device,
    config: EncoderConfig,
    #[cfg(all(
        feature = "wgpu",
        any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )
    ))]
    converter: std::cell::OnceCell<Option<convert::Converter>>,
    y_plane: Vec<u8>,
    u_plane: Vec<u8>,
    v_plane: Vec<u8>,
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    packet_table: Vec<pyrowave_sys::pyrowave_packet>,
    bitstream_scratch: Vec<u8>,
}

// SAFETY: `PyroWaveEncoder` owns its native encoder handle exclusively and only
// mutates it behind `&mut self`.
#[allow(unsafe_code)]
unsafe impl Send for PyroWaveEncoder {}

impl Drop for PyroWaveEncoder {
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
                // SAFETY: `self.raw` is a valid encoder handle and `self._device`
                // is still alive during `Drop::drop`.
                #[allow(unsafe_code)]
                unsafe {
                    pyrowave_sys::pyrowave_encoder_destroy(self.raw);
                }
                self.raw = std::ptr::null_mut();
            }
        }
    }
}

impl PyroWaveEncoder {
    /// Create a new PyroWave encoder on `device`.
    ///
    /// # Errors
    /// Returns an error if the configuration is invalid or GPU initialization fails.
    pub fn new(device: &Device, config: EncoderConfig) -> Result<Self, PyroWaveError> {
        config.validate()?;

        #[cfg(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))]
        {
            let info = pyrowave_sys::pyrowave_encoder_create_info {
                device: device.raw(),
                width: config.width as core::ffi::c_int,
                height: config.height as core::ffi::c_int,
                chroma: config.chroma.to_sys(),
            };
            let mut raw: pyrowave_sys::pyrowave_encoder = std::ptr::null_mut();
            // SAFETY: `info` points to a live `pyrowave_device`; `raw` is a valid out-pointer.
            #[allow(unsafe_code)]
            let res = unsafe { pyrowave_sys::pyrowave_encoder_create(&info, &mut raw) };
            check_result(res, "pyrowave_encoder_create")?;
            if raw.is_null() {
                return Err(PyroWaveError::Backend {
                    code: -1,
                    operation: "pyrowave_encoder_create",
                });
            }
            Ok(Self {
                raw,
                _device: device.clone(),
                config,
                #[cfg(feature = "wgpu")]
                converter: std::cell::OnceCell::new(),
                y_plane: Vec::new(),
                u_plane: Vec::new(),
                v_plane: Vec::new(),
                packet_table: Vec::new(),
                bitstream_scratch: Vec::new(),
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

    /// Return this encoder's immutable configuration.
    #[must_use]
    pub fn config(&self) -> EncoderConfig {
        self.config
    }

    /// Encode a biplanar NV12 `IOSurface` directly on the GPU and packetize it.
    ///
    /// PyroWave wraps the surface in Metal textures itself, so no CPU readback
    /// or color conversion is needed: the capture hardware already produced YUV.
    /// `surface` must outlive the call and match this encoder's dimensions.
    ///
    /// # Errors
    /// Returns an error if `surface` is null, if `max_bitstream_bytes` is zero
    /// or `packet_boundary` is below 64, or if GPU encoding fails.
    ///
    /// # Safety
    /// `surface` must be a live `IOSurfaceRef` holding a biplanar NV12 image.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    #[allow(unsafe_code)]
    pub unsafe fn encode_nv12_io_surface(
        &mut self,
        surface: *const core::ffi::c_void,
        max_bitstream_bytes: usize,
        packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        if surface.is_null() {
            return Err(PyroWaveError::InvalidArgument("NV12 IOSurface is null"));
        }
        if max_bitstream_bytes == 0 || packet_boundary < 64 {
            return Err(PyroWaveError::InvalidArgument(
                "max_bitstream_bytes must be nonzero and packet_boundary >= 64",
            ));
        }
        // A biplanar surface goes in planes[0]; the remaining entries stay null.
        let input = pyrowave_sys::pyrowave_gpu_input {
            planes: [
                surface.cast_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            ],
        };
        let rate_control = pyrowave_sys::pyrowave_rate_control {
            maximum_bitstream_size: max_bitstream_bytes,
        };
        // SAFETY: `self.raw` is a valid encoder and the caller guarantees the
        // surface is live for this call.
        let res =
            unsafe { pyrowave_sys::pyrowave_encoder_encode_gpu(self.raw, &input, &rate_control) };
        check_result(res, "pyrowave_encoder_encode_gpu")?;
        self.packetize_encoded_frame(max_bitstream_bytes, packet_boundary)
    }

    /// Convert a packed 32-bit BGRA frame to planar YUV (BT.709 full range),
    /// encode it on the GPU with exact per-frame rate control, and packetize it
    /// for `packet_boundary`-byte network packets.
    ///
    /// # Errors
    /// Returns an error if `bgra` is smaller than `stride * height`, if
    /// `max_bitstream_bytes` or `packet_boundary` is zero, or if GPU encoding fails.
    pub fn encode_bgra(
        &mut self,
        bgra: &[u8],
        stride: usize,
        max_bitstream_bytes: usize,
        packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        let width = self.config.width as usize;
        let height = self.config.height as usize;
        if stride < width * 4 || bgra.len() / height < stride {
            return Err(PyroWaveError::InvalidArgument(
                "BGRA buffer too small for configured frame dimensions",
            ));
        }

        if max_bitstream_bytes == 0 || packet_boundary < 64 {
            return Err(PyroWaveError::InvalidArgument(
                "max_bitstream_bytes must be nonzero and packet_boundary >= 64",
            ));
        }
        #[cfg(all(
            feature = "wgpu",
            any(
                target_os = "windows",
                target_os = "linux",
                target_os = "android",
                target_os = "macos",
                target_os = "ios"
            )
        ))]
        if self.config.chroma == ChromaSubsampling::Yuv444 {
            self.converter.get_or_init(|| {
                match convert::Converter::new(&self._device, self.config) {
                    Ok(converter) => {
                        tracing::debug!("using wgpu BGRA to YUV444 conversion");
                        Some(converter)
                    }
                    Err(error) => {
                        tracing::debug!(%error, "using CPU BGRA to YUV444 conversion");
                        None
                    }
                }
            });
            if let Some(Some(converter)) = self.converter.get_mut() {
                match converter.render(bgra, stride) {
                    Ok(()) => {
                        let result = converter
                            .encode_native(self.raw, max_bitstream_bytes)
                            .and_then(|()| {
                                self.packetize_encoded_frame(max_bitstream_bytes, packet_boundary)
                            });
                        if result.is_err() {
                            // The native encoder may not have released these targets for reuse.
                            self.converter = None.into();
                        }
                        return result;
                    }
                    Err(error) => {
                        // Conversion failed before touching the codec. Retry this very frame
                        // with CPU planes and abandon the partially recorded GPU handoff.
                        tracing::warn!(%error, "wgpu conversion failed; switching to CPU planes");
                        self.converter = None.into();
                    }
                }
            }
        }

        match self.config.chroma {
            ChromaSubsampling::Yuv420 => bgra_to_yuv420p(
                bgra,
                width,
                height,
                stride,
                &mut self.y_plane,
                &mut self.u_plane,
                &mut self.v_plane,
            ),
            ChromaSubsampling::Yuv444 => bgra_to_yuv444p(
                bgra,
                width,
                height,
                stride,
                &mut self.y_plane,
                &mut self.u_plane,
                &mut self.v_plane,
            ),
        }

        self.encode_internal_yuv(max_bitstream_bytes, packet_boundary)
    }

    /// Encode caller-supplied planar YUV 4:2:0 or 4:4:4 planes and packetize the frame.
    ///
    /// # Errors
    /// Returns an error if plane sizes/strides are invalid or GPU encoding fails.
    pub fn encode_yuv(
        &mut self,
        y: &[u8],
        u: &[u8],
        v: &[u8],
        strides: [usize; 3],
        max_bitstream_bytes: usize,
        packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        if max_bitstream_bytes == 0 || packet_boundary < 64 {
            return Err(PyroWaveError::InvalidArgument(
                "max_bitstream_bytes must be nonzero and packet_boundary >= 64",
            ));
        }
        let width = self.config.width as usize;
        let height = self.config.height as usize;
        let (cw, ch) = match self.config.chroma {
            ChromaSubsampling::Yuv420 => (width / 2, height / 2),
            ChromaSubsampling::Yuv444 => (width, height),
        };
        if strides[0] < width
            || strides[1] < cw
            || strides[2] < cw
            || y.len() < strides[0] * height
            || u.len() < strides[1] * ch
            || v.len() < strides[2] * ch
        {
            return Err(PyroWaveError::InvalidArgument(
                "YUV plane buffers or strides too small",
            ));
        }

        self.encode_raw_yuv_planes(
            [y.as_ptr(), u.as_ptr(), v.as_ptr()],
            strides,
            [y.len(), u.len(), v.len()],
            max_bitstream_bytes,
            packet_boundary,
        )
    }

    fn encode_internal_yuv(
        &mut self,
        max_bitstream_bytes: usize,
        packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        let width = self.config.width as usize;
        let cw = match self.config.chroma {
            ChromaSubsampling::Yuv420 => width / 2,
            ChromaSubsampling::Yuv444 => width,
        };
        let ptrs = [
            self.y_plane.as_ptr(),
            self.u_plane.as_ptr(),
            self.v_plane.as_ptr(),
        ];
        let lens = [self.y_plane.len(), self.u_plane.len(), self.v_plane.len()];
        self.encode_raw_yuv_planes(
            ptrs,
            [width, cw, cw],
            lens,
            max_bitstream_bytes,
            packet_boundary,
        )
    }

    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    fn encode_raw_yuv_planes(
        &mut self,
        ptrs: [*const u8; 3],
        strides: [usize; 3],
        sizes: [usize; 3],
        max_bitstream_bytes: usize,
        packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        let format = match self.config.chroma {
            ChromaSubsampling::Yuv420 => {
                pyrowave_sys::pyrowave_cpu_buffer_format::PYROWAVE_CPU_BUFFER_FORMAT_YUV420P
            }
            ChromaSubsampling::Yuv444 => {
                pyrowave_sys::pyrowave_cpu_buffer_format::PYROWAVE_CPU_BUFFER_FORMAT_YUV444P
            }
        };

        // PyroWave's C struct uses `void *` for both encode (read-only) and decode (write).
        let cpu_buffer = pyrowave_sys::pyrowave_cpu_buffer {
            data: [
                ptrs[0].cast_mut().cast(),
                ptrs[1].cast_mut().cast(),
                ptrs[2].cast_mut().cast(),
            ],
            row_stride_in_bytes: strides,
            plane_size_in_bytes: sizes,
            width: self.config.width as core::ffi::c_int,
            height: self.config.height as core::ffi::c_int,
            format,
        };
        let rate_control = pyrowave_sys::pyrowave_rate_control {
            maximum_bitstream_size: max_bitstream_bytes,
        };

        // SAFETY: `self.raw` is a valid encoder; `cpu_buffer` planes are valid for the call.
        #[allow(unsafe_code)]
        let res = unsafe {
            pyrowave_sys::pyrowave_encoder_encode_cpu(self.raw, &cpu_buffer, &rate_control)
        };
        check_result(res, "pyrowave_encoder_encode_cpu")?;
        self.packetize_encoded_frame(max_bitstream_bytes, packet_boundary)
    }

    /// Packetize the frame the preceding encode call left on the encoder.
    ///
    /// Only valid immediately after a successful encode, and only for that frame.
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    fn packetize_encoded_frame(
        &mut self,
        max_bitstream_bytes: usize,
        packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        let mut num_packets = 0usize;
        // SAFETY: `self.raw` just encoded a frame; `num_packets` is a valid out-pointer.
        #[allow(unsafe_code)]
        let res = unsafe {
            pyrowave_sys::pyrowave_encoder_compute_num_packets(
                self.raw,
                packet_boundary,
                &mut num_packets,
            )
        };
        check_result(res, "pyrowave_encoder_compute_num_packets")?;

        self.packet_table
            .resize(num_packets.max(1), pyrowave_sys::pyrowave_packet::default());
        // Allocate enough room for bitstream payload plus packet headers.
        let bitstream_cap = max_bitstream_bytes
            .saturating_add(num_packets.saturating_mul(64))
            .saturating_add(4096);
        self.bitstream_scratch.resize(bitstream_cap, 0);

        let mut out_packets = self.packet_table.len();
        // SAFETY: `packet_table` and `bitstream_scratch` are valid mutable buffers of stated sizes.
        #[allow(unsafe_code)]
        let res = unsafe {
            pyrowave_sys::pyrowave_encoder_packetize(
                self.raw,
                self.packet_table.as_mut_ptr(),
                packet_boundary,
                &mut out_packets,
                self.bitstream_scratch.as_mut_ptr().cast(),
                self.bitstream_scratch.len(),
            )
        };
        check_result(res, "pyrowave_encoder_packetize")?;

        let mut used_bytes = 0usize;
        let mut packets = Vec::with_capacity(out_packets);
        for pkt in &self.packet_table[..out_packets] {
            let end = pkt.offset.saturating_add(pkt.size);
            if end > self.bitstream_scratch.len() {
                return Err(PyroWaveError::Backend {
                    code: -1,
                    operation: "pyrowave_encoder_packetize",
                });
            }
            used_bytes = used_bytes.max(end);
            packets.push((pkt.offset, pkt.size));
        }

        Ok(EncodedFrame {
            width: self.config.width,
            height: self.config.height,
            chroma: self.config.chroma,
            bitstream: self.bitstream_scratch[..used_bytes].to_vec(),
            packets,
        })
    }

    #[cfg(not(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )))]
    fn encode_raw_yuv_planes(
        &mut self,
        _ptrs: [*const u8; 3],
        _strides: [usize; 3],
        _sizes: [usize; 3],
        _max_bitstream_bytes: usize,
        _packet_boundary: usize,
    ) -> Result<EncodedFrame, PyroWaveError> {
        Err(PyroWaveError::Unavailable(
            "PyroWave is not supported on this platform",
        ))
    }
}

#[cfg(test)]
mod tests;
