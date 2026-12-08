use std::ptr::NonNull;
#[cfg(target_os = "linux")]
use std::{ffi::c_void, sync::Arc};

use crate::{Error, Result, ffi};

/// Frame storage offered to the encoder. Shared inputs can outlive submission.
#[derive(Clone, Copy)]
pub enum EncoderInput<'a> {
    /// Caller-owned pixels which must be copied before returning.
    Bgra(&'a [u8]),
    /// Owned capture pixels which appsrc can retain directly.
    #[cfg(target_os = "linux")]
    SharedBgra(&'a Arc<Vec<u8>>),
    /// An NV12 frame in a GStreamer VA buffer pool.
    #[cfg(target_os = "linux")]
    Va(&'a crate::GpuFrame),
}

impl EncoderInput<'_> {
    pub(super) fn validate_layout(self, width: u32, height: u32) -> Result<()> {
        let size = match self {
            Self::Bgra(pixels) => pixels.len(),
            #[cfg(target_os = "linux")]
            Self::SharedBgra(pixels) => pixels.len(),
            #[cfg(target_os = "linux")]
            Self::Va(frame) => {
                return if width <= frame.width && height <= frame.height {
                    Ok(())
                } else {
                    Err(Error::Pipeline(
                        "VA input is smaller than the encoder dimensions".into(),
                    ))
                };
            }
        };
        if (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            != Some(size)
        {
            return Err(Error::Pipeline("invalid BGRA encoder input length".into()));
        }
        Ok(())
    }

    // Returns a new, writable buffer header. The underlying pixels may be shared.
    pub(super) fn buffer(
        self,
        api: &'static ffi::Api,
        width: u32,
        height: u32,
        input_width: u32,
        input_height: u32,
    ) -> Result<NonNull<ffi::Buffer>> {
        let pixels = match self {
            Self::Bgra(pixels) => pixels,
            #[cfg(target_os = "linux")]
            Self::Va(frame) => return frame.copy_buffer(),
            #[cfg(target_os = "linux")]
            Self::SharedBgra(pixels) => pixels.as_slice(),
        };
        // Admission checks the full BGRA byte length. x264 may drop the final row/column.
        debug_assert!(input_width <= width && input_height <= height);
        let row = input_width as usize * 4;
        let length = row * input_height as usize;
        #[cfg(target_os = "linux")]
        if let Self::SharedBgra(owner) = self
            && input_width == width
        {
            return wrap_pixels(api, owner, length);
        }

        // SAFETY: Null allocator and parameters request GStreamer's default allocation.
        let buffer = NonNull::new(unsafe {
            (api.buffer_new_allocate)(std::ptr::null_mut(), length, std::ptr::null_mut())
        })
        .ok_or_else(|| Error::Pipeline("cannot allocate encoder input".into()))?;
        // SAFETY: We own the writable buffer. Every fill fits within its allocation,
        // and each source range fits in the validated BGRA frame.
        let copied = unsafe {
            if input_width == width {
                (api.buffer_fill)(buffer.as_ptr(), 0, pixels.as_ptr().cast(), length)
            } else {
                pixels
                    .chunks_exact(width as usize * 4)
                    .take(input_height as usize)
                    .enumerate()
                    .map(|(y, line)| {
                        (api.buffer_fill)(buffer.as_ptr(), y * row, line.as_ptr().cast(), row)
                    })
                    .sum()
            }
        };
        if copied != length {
            // SAFETY: appsrc has not taken this reference.
            unsafe { (api.mini_unref)(buffer.as_ptr().cast()) };
            return Err(Error::Pipeline("cannot fill encoder input".into()));
        }
        Ok(buffer)
    }
}

#[cfg(target_os = "linux")]
fn wrap_pixels(
    api: &ffi::Api,
    pixels: &Arc<Vec<u8>>,
    length: usize,
) -> Result<NonNull<ffi::Buffer>> {
    const GST_MEMORY_FLAG_READONLY: u32 = 1 << 1;
    unsafe extern "C" fn release_pixels(data: *mut c_void) {
        // SAFETY: data is the single strong reference given to this GstMemory.
        drop(unsafe { Arc::from_raw(data.cast::<Vec<u8>>()) });
    }
    let owner = Arc::into_raw(Arc::clone(pixels)).cast_mut().cast();
    // SAFETY: The strong reference keeps the immutable allocation alive until
    // GStreamer destroys the memory, including after the original frame is dropped.
    let buffer = unsafe {
        (api.buffer_new_wrapped_full)(
            GST_MEMORY_FLAG_READONLY,
            pixels.as_ptr().cast_mut().cast(),
            pixels.len(),
            0,
            length,
            owner,
            release_pixels,
        )
    };
    NonNull::new(buffer).ok_or_else(|| {
        // SAFETY: No GstMemory exists to consume the transferred reference.
        unsafe { release_pixels(owner) };
        Error::Pipeline("cannot wrap encoder input".into())
    })
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires the optional GStreamer runtime"]
    fn appsrc_buffer_owns_shared_pixels_until_its_last_reference_drops() {
        let api = ffi::api().unwrap();
        let pixels = Arc::new(vec![17_u8, 34, 51, 255]);
        let weak = Arc::downgrade(&pixels);
        let buffer = EncoderInput::SharedBgra(&pixels)
            .buffer(api, 1, 1, 1, 1)
            .unwrap();
        drop(pixels);
        assert_eq!(weak.strong_count(), 1);
        let mut bytes = [0_u8; 4];
        // SAFETY: The retained memory has four bytes and the destination has equal capacity.
        unsafe {
            assert_eq!(
                (api.buffer_extract)(buffer.as_ptr(), 0, bytes.as_mut_ptr().cast(), bytes.len()),
                bytes.len()
            );
            (api.mini_unref)(buffer.as_ptr().cast());
        }
        assert_eq!(bytes, [17, 34, 51, 255]);
        assert_eq!(weak.strong_count(), 0);
    }
}
