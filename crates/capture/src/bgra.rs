//! Upload tightly packed BGRA8 system-memory frames into platform-native GPU surfaces.

use crate::error::CaptureError;
use crate::frame::{Frame, PixelFormat};
use crate::surface::NativeSurface;

/// Reusable uploader that converts tightly packed BGRA8 frames into
/// hardware-encodable [`Frame`]s without requiring a physical capture display.
pub struct BgraFrameUploader {
    #[cfg(target_os = "windows")]
    device: windows::Win32::Graphics::Direct3D11::ID3D11Device,
    #[cfg(target_os = "windows")]
    context: windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    #[cfg(target_os = "windows")]
    pool: std::sync::Arc<crate::surface::windows::TexturePool>,
    #[cfg(target_os = "windows")]
    pool_dims: Option<(u32, u32)>,
}

impl BgraFrameUploader {
    /// Create a new uploader for the host GPU / encoder pipeline.
    pub fn new() -> Result<Self, CaptureError> {
        #[cfg(target_os = "windows")]
        {
            let (device, context) = create_default_d3d11_device()?;
            Ok(Self {
                device,
                context,
                pool: std::sync::Arc::new(crate::surface::windows::TexturePool::new()),
                pool_dims: None,
            })
        }
        #[cfg(not(target_os = "windows"))]
        {
            Ok(Self {})
        }
    }

    /// Upload a tightly packed BGRA8 buffer (`bgra.len() == width * height * 4`)
    /// into a platform [`Frame`] ready for hardware encoding.
    pub fn upload(
        &mut self,
        width: u32,
        height: u32,
        timestamp_ns: u64,
        bgra: Vec<u8>,
    ) -> Result<Frame, CaptureError> {
        let row_bytes = (width as usize)
            .checked_mul(4)
            .ok_or(CaptureError::InvalidConfig("BGRA row stride overflow"))?;
        let expected = row_bytes
            .checked_mul(height as usize)
            .ok_or(CaptureError::InvalidConfig("BGRA buffer size overflow"))?;
        if width < 2 || height < 2 || bgra.len() != expected {
            return Err(CaptureError::InvalidConfig(
                "invalid BGRA frame dimensions or buffer length",
            ));
        }

        #[cfg(target_os = "macos")]
        {
            upload_macos(width, height, timestamp_ns, &bgra)
        }
        #[cfg(target_os = "windows")]
        {
            self.upload_windows(width, height, timestamp_ns, &bgra)
        }
        #[cfg(target_os = "linux")]
        {
            let surface = NativeSurface {
                inner: crate::surface::LinuxFrameStorage::from(bgra),
            };
            Ok(Frame::new(
                width,
                height,
                row_bytes as u32,
                PixelFormat::Bgra8,
                timestamp_ns,
                surface,
            ))
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
        {
            let _ = (timestamp_ns, bgra);
            Err(CaptureError::Unsupported("BGRA frame upload is unsupported on this OS"))
        }
    }
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn upload_macos(
    width: u32,
    height: u32,
    timestamp_ns: u64,
    bgra: &[u8],
) -> Result<Frame, CaptureError> {
    use std::ptr::{NonNull, null_mut};

    use objc2_core_foundation::{CFDictionary, CFRetained};
    use objc2_core_video::{
        CVPixelBufferCreate, CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow,
        CVPixelBufferGetIOSurface, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags,
        CVPixelBufferUnlockBaseAddress, kCVPixelBufferIOSurfacePropertiesKey,
        kCVPixelFormatType_32BGRA, kCVReturnSuccess,
    };
    use objc2_io_surface::IOSurfaceRef;

    // An empty IOSurface properties dictionary instructs CoreVideo to back the
    // pixel buffer with an IOSurface so VideoToolbox reads it on the GPU.
    let empty = CFDictionary::<objc2_core_foundation::CFType, objc2_core_foundation::CFType>::empty();
    let attrs = unsafe {
        let key: *const std::ffi::c_void =
            std::ptr::from_ref(kCVPixelBufferIOSurfacePropertiesKey).cast();
        let val: *const std::ffi::c_void = std::ptr::from_ref(&*empty).cast();
        CFDictionary::new(
            None,
            &raw const key as *mut *const std::ffi::c_void,
            &raw const val as *mut *const std::ffi::c_void,
            1,
            &objc2_core_foundation::kCFTypeDictionaryKeyCallBacks,
            &objc2_core_foundation::kCFTypeDictionaryValueCallBacks,
        )
    }
    .ok_or_else(|| CaptureError::Platform("failed to allocate CVPixelBuffer attributes".into()))?;

    let mut raw_pb = null_mut();
    // SAFETY: All out-pointers are valid; `attrs` stays alive for the call.
    let status = unsafe {
        CVPixelBufferCreate(
            None,
            width as usize,
            height as usize,
            kCVPixelFormatType_32BGRA,
            Some(attrs.as_opaque()),
            NonNull::from(&mut raw_pb),
        )
    };
    if status != kCVReturnSuccess || raw_pb.is_null() {
        return Err(CaptureError::Platform(format!(
            "CVPixelBufferCreate failed ({status})"
        )));
    }
    // SAFETY: `CVPixelBufferCreate` follows the Create Rule (+1 retained).
    let pixel_buffer = unsafe { CFRetained::from_raw(NonNull::new_unchecked(raw_pb)) };

    // SAFETY: Locking and unlocking the retained pixel buffer around the row copy.
    let stride = unsafe {
        let lock = CVPixelBufferLockBaseAddress(&pixel_buffer, CVPixelBufferLockFlags::empty());
        if lock != kCVReturnSuccess {
            return Err(CaptureError::Platform(format!(
                "CVPixelBufferLockBaseAddress failed ({lock})"
            )));
        }
        let dst = CVPixelBufferGetBaseAddress(&pixel_buffer).cast::<u8>();
        let dst_stride = CVPixelBufferGetBytesPerRow(&pixel_buffer);
        let src_stride = (width as usize) * 4;
        if dst.is_null() || dst_stride < src_stride {
            let _ = CVPixelBufferUnlockBaseAddress(&pixel_buffer, CVPixelBufferLockFlags::empty());
            return Err(CaptureError::Platform(
                "CVPixelBuffer returned invalid base address or stride".into(),
            ));
        }
        if dst_stride == src_stride {
            std::ptr::copy_nonoverlapping(bgra.as_ptr(), dst, bgra.len());
        } else {
            for y in 0..height as usize {
                std::ptr::copy_nonoverlapping(
                    bgra.as_ptr().add(y * src_stride),
                    dst.add(y * dst_stride),
                    src_stride,
                );
            }
        }
        let _ = CVPixelBufferUnlockBaseAddress(&pixel_buffer, CVPixelBufferLockFlags::empty());
        dst_stride
    };

    let surface: CFRetained<IOSurfaceRef> = CVPixelBufferGetIOSurface(Some(&pixel_buffer))
        .ok_or_else(|| CaptureError::Platform("CVPixelBuffer has no IOSurface backing".into()))?;

    let native = NativeSurface {
        inner: crate::surface::macos::PlatformInner {
            surface,
            pixel_buffer,
        },
    };
    Ok(Frame::new(
        width,
        height,
        stride as u32,
        PixelFormat::Bgra8,
        timestamp_ns,
        native,
    ))
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
pub fn create_default_d3d11_device() -> Result<
    (
        windows::Win32::Graphics::Direct3D11::ID3D11Device,
        windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext,
    ),
    CaptureError,
> {
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
        D3D11CreateDevice, ID3D11Multithread,
    };
    use windows::core::Interface;

    let mut device = None;
    let mut context = None;
    // SAFETY: Standard default hardware adapter creation with valid out pointers.
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&raw mut device),
            None,
            Some(&raw mut context),
        )
        .map_err(|e| CaptureError::Platform(format!("D3D11CreateDevice (default) failed: {e}")))?;
    }
    let device = device.ok_or_else(|| CaptureError::Platform("D3D11 device was null".into()))?;
    let context = context.ok_or_else(|| CaptureError::Platform("D3D11 context was null".into()))?;
    let multithread: ID3D11Multithread = context
        .cast()
        .map_err(|e| CaptureError::Platform(format!("D3D11 multithread interface: {e}")))?;
    // SAFETY: Enable multithread protection before sharing the context with encoders.
    unsafe {
        let _ = multithread.SetMultithreadProtected(true);
    }
    Ok((device, context))
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
impl BgraFrameUploader {
    fn upload_windows(
        &mut self,
        width: u32,
        height: u32,
        timestamp_ns: u64,
        bgra: &[u8],
    ) -> Result<Frame, CaptureError> {
        use windows::Win32::Graphics::Direct3D11::{
            D3D11_BIND_RENDER_TARGET, D3D11_BIND_SHADER_RESOURCE, D3D11_TEXTURE2D_DESC,
            D3D11_USAGE_DEFAULT, ID3D11Resource, ID3D11Texture2D,
        };
        use windows::Win32::Graphics::Dxgi::Common::{
            DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC,
        };
        use windows::core::Interface;

        if self.pool_dims != Some((width, height)) {
            self.pool = std::sync::Arc::new(crate::surface::windows::TexturePool::new());
            self.pool_dims = Some((width, height));
        }

        let texture = if let Some(tex) = self.pool.acquire() {
            tex
        } else {
            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: (D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET).0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut created: Option<ID3D11Texture2D> = None;
            // SAFETY: `desc` matches `width`/`height`; `created` is a valid out pointer.
            unsafe {
                self.device
                    .CreateTexture2D(&desc, None, Some(&raw mut created))
                    .map_err(|e| CaptureError::Platform(format!("CreateTexture2D: {e}")))?;
            }
            created.ok_or_else(|| CaptureError::Platform("CreateTexture2D returned null".into()))?
        };

        let row_bytes = width * 4;
        let resource: ID3D11Resource = texture
            .cast()
            .map_err(|e| CaptureError::Platform(format!("cast texture to ID3D11Resource: {e}")))?;
        // SAFETY: `bgra` holds exactly `height * row_bytes` tightly packed BGRA8 bytes.
        unsafe {
            self.context.UpdateSubresource(
                &resource,
                0,
                None,
                bgra.as_ptr().cast(),
                row_bytes,
                0,
            );
        }

        let native = NativeSurface {
            inner: crate::surface::windows::PlatformInner {
                texture,
                device: self.device.clone(),
                context: self.context.clone(),
                pool: Some(std::sync::Arc::clone(&self.pool)),
            },
        };
        Ok(Frame::new(
            width,
            height,
            row_bytes,
            PixelFormat::Bgra8,
            timestamp_ns,
            native,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uploads_and_reads_back_bgra_frame() {
        let mut uploader = BgraFrameUploader::new().unwrap();
        let (w, h) = (64u32, 64u32);
        let mut pixels = vec![0u8; (w * h * 4) as usize];
        for chunk in pixels.chunks_exact_mut(4) {
            chunk.copy_from_slice(&[0x10, 0x20, 0x30, 0xff]);
        }
        let frame = uploader.upload(w, h, 123_456, pixels).unwrap();
        assert_eq!((frame.width, frame.height, frame.timestamp_ns), (w, h, 123_456));
        assert_eq!(frame.pixel_format, PixelFormat::Bgra8);
        let readback = frame.copy_pixels().unwrap();
        assert_eq!(&readback[..4], &[0x10, 0x20, 0x30, 0xff]);
    }
}
