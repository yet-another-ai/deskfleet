use std::ffi::c_void;
use std::sync::Arc;

use crate::CaptureError;
use deskfleet_gstreamer_media::GpuFrame;

/// Storage shared by a captured Linux frame and its encoder.
pub enum LinuxFrameStorage {
    /// Tightly packed BGRA. Cloning the owner keeps the same pixels alive.
    Bgra(Arc<Vec<u8>>),
    /// NV12 in GPU memory owned by the VA postprocessor's buffer pool.
    Va(GpuFrame),
}

impl From<Vec<u8>> for LinuxFrameStorage {
    fn from(pixels: Vec<u8>) -> Self {
        Self::Bgra(Arc::new(pixels))
    }
}

pub(crate) type PlatformInner = LinuxFrameStorage;

pub(crate) fn as_raw_ptr(inner: &PlatformInner) -> *const c_void {
    match inner {
        LinuxFrameStorage::Bgra(pixels) => pixels.as_ptr().cast(),
        LinuxFrameStorage::Va(frame) => frame.as_raw_ptr(),
    }
}

pub(crate) fn copy_pixels(inner: &PlatformInner) -> Result<Vec<u8>, CaptureError> {
    match inner {
        LinuxFrameStorage::Bgra(pixels) => Ok(pixels.as_ref().clone()),
        LinuxFrameStorage::Va(_) => Err(CaptureError::Unsupported("VA surface CPU readback")),
    }
}
