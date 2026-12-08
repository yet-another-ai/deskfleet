//! Share immutable VA surfaces between the capture and encoder pipelines.

use std::ffi::c_void;
use std::ptr::NonNull;

use super::{Object, Pipeline, Sample};
use crate::ffi;
use crate::{Error, Result};

/// An NV12 capture sample on the VA display which produced it.
pub struct GpuFrame {
    pub width: u32,
    pub height: u32,
    pub timestamp_ns: u64,
    sample: Sample,
    context: NonNull<ffi::Object>,
}

// SAFETY: GstSample and GstContext are reference-counted, immutable after
// publication and support cross-thread access. All submission writes go to
// private copies of the buffer header and caps, never to the captured sample.
unsafe impl Send for GpuFrame {}
// SAFETY: Concurrent readers share only the immutable sample and context.
unsafe impl Sync for GpuFrame {}

impl GpuFrame {
    pub(crate) fn from_sample(
        sample: Sample,
        pipeline: &Pipeline,
        timestamp_ns: u64,
    ) -> Result<Self> {
        let (width, height) = sample.dimensions()?;
        // SAFETY: The pipeline owns the VPP that published this GstContext
        // during startup. A successful lookup transfers a full reference.
        let context = unsafe {
            (sample.api.element_get_context)(
                pipeline.element.ptr.as_ptr(),
                c"gst.va.display.handle".as_ptr(),
            )
        };
        Ok(Self {
            width,
            height,
            timestamp_ns,
            sample,
            context: NonNull::new(context)
                .ok_or_else(|| Error::Pipeline("VA capture has no display context".into()))?,
        })
    }

    /// Borrow the GstSample while this frame owns its reference.
    #[must_use]
    pub fn as_raw_ptr(&self) -> *const c_void {
        self.sample.ptr.as_ptr()
    }

    pub(crate) fn copy_buffer(&self) -> Result<NonNull<ffi::Buffer>> {
        let buffer = self.sample.buffer()?;
        // SAFETY: gst_buffer_copy copies metadata and timestamps to an owned
        // header sharing the GstMemory. For pooled memory GStreamer also
        // retains the parent buffer until the copy is released downstream.
        let copy = unsafe { (self.sample.api.mini_copy)(buffer.as_ptr().cast()) };
        NonNull::new(copy.cast())
            .ok_or_else(|| Error::Pipeline("cannot reference VA surface".into()))
    }
}

impl Drop for GpuFrame {
    fn drop(&mut self) {
        // SAFETY: This frame owns the reference returned by get_context.
        unsafe { (self.sample.api.mini_unref)(self.context.as_ptr().cast()) }
    }
}

/// The live encoder may keep its target size while capture renegotiates.
/// Retain only metadata between submissions, leaving the surface pool free.
pub(crate) struct VaInput {
    api: &'static ffi::Api,
    context: NonNull<ffi::Object>,
    caps: Option<NonNull<ffi::Object>>,
}

impl VaInput {
    pub(crate) fn new(frame: &GpuFrame) -> Self {
        let api = frame.sample.api;
        // SAFETY: The frame owns the GstContext while we take our own reference.
        unsafe { (api.mini_ref)(frame.context.as_ptr().cast()) };
        Self {
            api,
            context: frame.context,
            caps: None,
        }
    }

    pub(crate) fn configure(&mut self, frame: &GpuFrame, input: &Object, fps: f64) -> Result<()> {
        if frame.context != self.context {
            return Err(Error::Pipeline("VA capture display changed".into()));
        }
        let api = self.api;
        // SAFETY: The sample holds these fixed caps throughout submission.
        let caps = NonNull::new(unsafe { (api.sample_get_caps)(frame.sample.ptr.as_ptr()) })
            .ok_or_else(|| Error::Pipeline("VA sample has no caps".into()))?;
        if self.caps == Some(caps) {
            return Ok(());
        }
        // SAFETY: Successful copy yields a writable owned GstCaps with a single
        // fixed structure. G_TYPE_FRACTION takes two promoted C ints in varargs.
        unsafe {
            let normalized = NonNull::new((api.mini_copy)(caps.as_ptr().cast()).cast())
                .ok_or_else(|| Error::Pipeline("cannot copy VA sample caps".into()))?;
            let structure = (api.caps_get_structure)(normalized.as_ptr(), 0);
            (api.structure_remove_field)(structure.cast_mut(), c"max-framerate".as_ptr());
            (api.caps_set_simple)(
                normalized.as_ptr(),
                c"framerate".as_ptr(),
                (api.fraction_get_type)(),
                (fps * 1000.0).round() as i32,
                1000_i32,
                std::ptr::null::<std::ffi::c_char>(),
            );
            (api.source_set_caps)(input.ptr.as_ptr(), normalized.as_ptr());
            (api.mini_unref)(normalized.as_ptr().cast());
            // Hold the original immutable caps so identity comparison remains
            // valid even after the producer releases its sample.
            (api.mini_ref)(caps.as_ptr().cast());
            if let Some(previous) = self.caps.replace(caps) {
                (api.mini_unref)(previous.as_ptr().cast());
            }
        }
        Ok(())
    }
}

impl Drop for VaInput {
    fn drop(&mut self) {
        // SAFETY: The tracker owns each reference until replacement or drop.
        unsafe {
            (self.api.mini_unref)(self.context.as_ptr().cast());
            if let Some(caps) = self.caps {
                (self.api.mini_unref)(caps.as_ptr().cast());
            }
        }
    }
}

impl Pipeline {
    pub(crate) fn new_with_va_frame(description: &str, frame: &GpuFrame) -> Result<Self> {
        Self::with_setup(description, |element| {
            // SAFETY: The pipeline propagates this live GstContext to its
            // children before state change. The encoder sees surface IDs on
            // the same VADisplay as the VPP which allocated them.
            unsafe {
                (element.api.element_set_context)(element.ptr.as_ptr(), frame.context.as_ptr())
            };
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    #[ignore = "requires a VA driver with DMA-BUF export and import"]
    fn dma_buf_to_va_keeps_the_same_memory_for_repeated_submissions() {
        let producer = Pipeline::new(
            "videotestsrc num-buffers=1 ! video/x-raw,format=BGRA,width=96,height=64 ! \
             vapostproc ! video/x-raw(memory:DMABuf),format=DMA_DRM ! \
             vapostproc disable-passthrough=true ! video/x-raw(memory:VAMemory),format=NV12 ! \
             appsink name=frames sync=false",
        )
        .unwrap();
        let sample = producer.pull(Duration::from_secs(2)).unwrap().unwrap();
        let frame = GpuFrame::from_sample(sample, &producer, 0).unwrap();
        let input = frame.sample.buffer().unwrap();
        let api = frame.sample.api;
        let copy = frame.copy_buffer().unwrap();
        let again = frame.copy_buffer().unwrap();
        // SAFETY: The captured sample and both independently owned headers are
        // live throughout. Borrowed GstMemory pointers are compared, never mapped.
        unsafe {
            let memory = (api.buffer_peek_memory)(input.as_ptr(), 0);
            assert!(!memory.is_null());
            assert_ne!((api.memory_is_type)(memory, c"VAMemory".as_ptr()), 0);
            assert_ne!(copy, again);
            assert_eq!((api.buffer_peek_memory)(copy.as_ptr(), 0), memory);
            assert_eq!((api.buffer_peek_memory)(again.as_ptr(), 0), memory);
            (api.mini_unref)(copy.as_ptr().cast());
            (api.mini_unref)(again.as_ptr().cast());
        }
    }
}
