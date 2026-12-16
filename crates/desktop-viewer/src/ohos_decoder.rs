//! Worker-owned HarmonyOS NEXT (`OH_VideoDecoder`) H.264/HEVC/AV1 decoder.

#![allow(unsafe_code)]

use std::cell::RefCell;
use std::collections::VecDeque;
use std::ffi::{CStr, c_char, c_void};
use std::time::{Duration, Instant};

use deskfleet_native::rtc::VideoCodec;
use parking_lot::Mutex;

use crate::rtp_video::{AccessUnit, Assembler, OutputDemand};
use crate::{Error, Frame};

const AV_ERR_OK: i32 = 0;
const AV_PIXEL_FORMAT_YUVI420: i32 = 1;
const AV_PIXEL_FORMAT_NV12: i32 = 2;
const AV_PIXEL_FORMAT_NV21: i32 = 3;
const AV_PIXEL_FORMAT_RGBA: i32 = 5;

#[repr(C)]
struct OH_AVCodec {
    _private: [u8; 0],
}

#[repr(C)]
struct OH_AVFormat {
    _private: [u8; 0],
}

#[repr(C)]
struct OH_AVBuffer {
    _private: [u8; 0],
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct OH_AVCodecBufferAttr {
    pts: i64,
    size: i32,
    offset: i32,
    flags: u32,
}

#[repr(C)]
struct OH_AVCodecCallback {
    on_error: extern "C" fn(*mut OH_AVCodec, i32, *mut c_void),
    on_stream_changed: extern "C" fn(*mut OH_AVCodec, *mut OH_AVFormat, *mut c_void),
    on_need_input_buffer: extern "C" fn(*mut OH_AVCodec, u32, *mut OH_AVBuffer, *mut c_void),
    on_new_output_buffer: extern "C" fn(*mut OH_AVCodec, u32, *mut OH_AVBuffer, *mut c_void),
}

#[link(name = "native_media_vdec")]
#[link(name = "native_media_core")]
#[link(name = "native_media_codecbase")]
unsafe extern "C" {
    static OH_MD_KEY_WIDTH: *const c_char;
    static OH_MD_KEY_HEIGHT: *const c_char;
    static OH_MD_KEY_PIXEL_FORMAT: *const c_char;
    static OH_MD_KEY_VIDEO_STRIDE: *const c_char;
    static OH_MD_KEY_VIDEO_SLICE_HEIGHT: *const c_char;
    static OH_MD_KEY_VIDEO_PIC_WIDTH: *const c_char;
    static OH_MD_KEY_VIDEO_PIC_HEIGHT: *const c_char;
    static OH_MD_KEY_VIDEO_CROP_LEFT: *const c_char;
    static OH_MD_KEY_VIDEO_CROP_TOP: *const c_char;
    static OH_MD_KEY_VIDEO_CROP_RIGHT: *const c_char;
    static OH_MD_KEY_VIDEO_CROP_BOTTOM: *const c_char;
    static OH_MD_KEY_RANGE_FLAG: *const c_char;
    static OH_MD_KEY_COLOR_PRIMARIES: *const c_char;

    fn OH_VideoDecoder_CreateByMime(mime: *const c_char) -> *mut OH_AVCodec;
    fn OH_VideoDecoder_Destroy(codec: *mut OH_AVCodec) -> i32;
    fn OH_VideoDecoder_RegisterCallback(
        codec: *mut OH_AVCodec,
        callback: OH_AVCodecCallback,
        user_data: *mut c_void,
    ) -> i32;
    fn OH_VideoDecoder_Configure(codec: *mut OH_AVCodec, format: *mut OH_AVFormat) -> i32;
    fn OH_VideoDecoder_Prepare(codec: *mut OH_AVCodec) -> i32;
    fn OH_VideoDecoder_Start(codec: *mut OH_AVCodec) -> i32;
    fn OH_VideoDecoder_Stop(codec: *mut OH_AVCodec) -> i32;
    fn OH_VideoDecoder_Flush(codec: *mut OH_AVCodec) -> i32;
    fn OH_VideoDecoder_GetOutputDescription(codec: *mut OH_AVCodec) -> *mut OH_AVFormat;
    fn OH_VideoDecoder_PushInputBuffer(codec: *mut OH_AVCodec, index: u32) -> i32;
    fn OH_VideoDecoder_FreeOutputBuffer(codec: *mut OH_AVCodec, index: u32) -> i32;

    fn OH_AVFormat_Create() -> *mut OH_AVFormat;
    fn OH_AVFormat_Destroy(format: *mut OH_AVFormat);
    fn OH_AVFormat_SetIntValue(format: *mut OH_AVFormat, key: *const c_char, value: i32) -> bool;
    fn OH_AVFormat_GetIntValue(format: *mut OH_AVFormat, key: *const c_char, out: *mut i32)
    -> bool;

    fn OH_AVBuffer_GetAddr(buffer: *mut OH_AVBuffer) -> *mut u8;
    fn OH_AVBuffer_GetCapacity(buffer: *mut OH_AVBuffer) -> i32;
    fn OH_AVBuffer_GetBufferAttr(buffer: *mut OH_AVBuffer, attr: *mut OH_AVCodecBufferAttr) -> i32;
    fn OH_AVBuffer_SetBufferAttr(
        buffer: *mut OH_AVBuffer,
        attr: *const OH_AVCodecBufferAttr,
    ) -> i32;
}

const fn mime_cstr(codec: VideoCodec) -> &'static CStr {
    match codec {
        VideoCodec::H264 => c"video/avc",
        VideoCodec::H265 => c"video/hevc",
        VideoCodec::Av1 => c"video/av01",
        VideoCodec::PyroWave => unreachable!(),
    }
}

pub(crate) fn supported_codecs() -> Result<Vec<VideoCodec>, Error> {
    let mut supported = Vec::new();
    for codec in [VideoCodec::Av1, VideoCodec::H265, VideoCodec::H264] {
        // SAFETY: `mime_cstr` returns a static NUL-terminated string, and any non-null
        // decoder probe instance is immediately destroyed before continuing.
        let ok = unsafe {
            let dec = OH_VideoDecoder_CreateByMime(mime_cstr(codec).as_ptr());
            if dec.is_null() {
                false
            } else {
                let _ = OH_VideoDecoder_Destroy(dec);
                true
            }
        };
        if ok {
            supported.push(codec);
        }
    }
    Ok(supported)
}

#[derive(Clone, Copy)]
struct OutputLayout {
    width: u32,
    height: u32,
    stride: usize,
    slice_height: usize,
    crop_left: usize,
    crop_top: usize,
    pixel_format: i32,
    bt709: bool,
    full_range: bool,
}

fn format_i32(format: *mut OH_AVFormat, key: *const c_char) -> Option<i32> {
    if format.is_null() || key.is_null() {
        return None;
    }
    let mut out = 0_i32;
    // SAFETY: `format` and `key` were checked non-null and `out` is a valid stack i32.
    let ok = unsafe { OH_AVFormat_GetIntValue(format, key, &mut out) };
    ok.then_some(out)
}

fn format_usize(format: *mut OH_AVFormat, key: *const c_char) -> Option<usize> {
    format_i32(format, key).and_then(|v| usize::try_from(v).ok())
}

impl OutputLayout {
    fn from_format(format: *mut OH_AVFormat, fallback_width: u32, fallback_height: u32) -> Self {
        // SAFETY: `OH_MD_KEY_*` are immutable C string pointer globals exported by `libnative_media_codecbase.so`.
        unsafe {
            let raw_w = format_usize(format, OH_MD_KEY_VIDEO_PIC_WIDTH)
                .filter(|&v| v > 0)
                .or_else(|| format_usize(format, OH_MD_KEY_WIDTH).filter(|&v| v > 0))
                .unwrap_or(fallback_width as usize);
            let raw_h = format_usize(format, OH_MD_KEY_VIDEO_PIC_HEIGHT)
                .filter(|&v| v > 0)
                .or_else(|| format_usize(format, OH_MD_KEY_HEIGHT).filter(|&v| v > 0))
                .unwrap_or(fallback_height as usize);
            let crop_left = format_usize(format, OH_MD_KEY_VIDEO_CROP_LEFT).unwrap_or(0);
            let crop_top = format_usize(format, OH_MD_KEY_VIDEO_CROP_TOP).unwrap_or(0);
            let width = format_usize(format, OH_MD_KEY_VIDEO_CROP_RIGHT)
                .and_then(|r| r.checked_add(1)?.checked_sub(crop_left))
                .filter(|&w| w > 0)
                .unwrap_or(raw_w) as u32;
            let height = format_usize(format, OH_MD_KEY_VIDEO_CROP_BOTTOM)
                .and_then(|b| b.checked_add(1)?.checked_sub(crop_top))
                .filter(|&h| h > 0)
                .unwrap_or(raw_h) as u32;
            let stride = format_usize(format, OH_MD_KEY_VIDEO_STRIDE)
                .filter(|&v| v > 0)
                .unwrap_or(raw_w)
                .max(raw_w);
            let slice_height = format_usize(format, OH_MD_KEY_VIDEO_SLICE_HEIGHT)
                .filter(|&v| v > 0)
                .unwrap_or(raw_h)
                .max(raw_h);
            let pixel_format =
                format_i32(format, OH_MD_KEY_PIXEL_FORMAT).unwrap_or(AV_PIXEL_FORMAT_NV12);
            // ColorPrimaries COLOR_PRIMARY_BT709 == 1 in OHOS native_avcodec_base.h.
            let bt709 = format_i32(format, OH_MD_KEY_COLOR_PRIMARIES) == Some(1);
            let full_range = format_i32(format, OH_MD_KEY_RANGE_FLAG) == Some(1);
            Self {
                width,
                height,
                stride,
                slice_height,
                crop_left,
                crop_top,
                pixel_format,
                bt709,
                full_range,
            }
        }
    }
}

struct SharedState {
    inputs: VecDeque<(u32, *mut OH_AVBuffer)>,
    outputs: VecDeque<(u32, *mut OH_AVBuffer)>,
    layout: OutputLayout,
    error: Option<i32>,
}

// SAFETY: `OH_AVBuffer` pointers queued by `OH_VideoDecoder` callbacks remain owned by the
// application until returned via `PushInputBuffer` or `FreeOutputBuffer` on the decoder worker.
unsafe impl Send for SharedState {}

extern "C" fn on_codec_error(_codec: *mut OH_AVCodec, error_code: i32, user_data: *mut c_void) {
    if user_data.is_null() {
        return;
    }
    // SAFETY: `user_data` points to `Mutex<SharedState>` kept alive past `OH_VideoDecoder_Destroy`.
    let mutex = unsafe { &*user_data.cast::<Mutex<SharedState>>() };
    mutex.lock().error = Some(error_code);
}

extern "C" fn on_stream_changed(
    _codec: *mut OH_AVCodec,
    format: *mut OH_AVFormat,
    user_data: *mut c_void,
) {
    if user_data.is_null() || format.is_null() {
        return;
    }
    // SAFETY: `user_data` points to `Mutex<SharedState>` and `format` is valid during the callback.
    let mutex = unsafe { &*user_data.cast::<Mutex<SharedState>>() };
    let mut guard = mutex.lock();
    guard.layout = OutputLayout::from_format(format, guard.layout.width, guard.layout.height);
}

extern "C" fn on_need_input_buffer(
    _codec: *mut OH_AVCodec,
    index: u32,
    buffer: *mut OH_AVBuffer,
    user_data: *mut c_void,
) {
    if user_data.is_null() || buffer.is_null() {
        return;
    }
    // SAFETY: `user_data` points to `Mutex<SharedState>` kept alive past `OH_VideoDecoder_Destroy`.
    let mutex = unsafe { &*user_data.cast::<Mutex<SharedState>>() };
    mutex.lock().inputs.push_back((index, buffer));
}

extern "C" fn on_new_output_buffer(
    _codec: *mut OH_AVCodec,
    index: u32,
    buffer: *mut OH_AVBuffer,
    user_data: *mut c_void,
) {
    if user_data.is_null() || buffer.is_null() {
        return;
    }
    // SAFETY: `user_data` points to `Mutex<SharedState>` kept alive past `OH_VideoDecoder_Destroy`.
    let mutex = unsafe { &*user_data.cast::<Mutex<SharedState>>() };
    mutex.lock().outputs.push_back((index, buffer));
}

pub(crate) struct RtpVideoDecoder(RefCell<Decoder>);

struct Decoder {
    codec: *mut OH_AVCodec,
    state: *mut Mutex<SharedState>,
    stopped: bool,
    assembler: Assembler,
    pending: Option<AccessUnit>,
    ticks: u64,
    last_timestamp: Option<u32>,
}

impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: `OH_VideoDecoder_Destroy` stops and joins internal callback threads
        // before we reclaim `self.state`.
        unsafe {
            if !self.stopped {
                let _ = OH_VideoDecoder_Stop(self.codec);
            }
            let _ = OH_VideoDecoder_Destroy(self.codec);
            drop(Box::from_raw(self.state));
        }
    }
}

impl RtpVideoDecoder {
    pub(crate) fn with_codec(
        payload_type: u8,
        video: VideoCodec,
        width: u32,
        height: u32,
    ) -> Result<Self, Error> {
        let aligned_w = i32::try_from((width.max(2) + 1) & !1)?;
        let aligned_h = i32::try_from((height.max(2) + 1) & !1)?;
        // SAFETY: `mime_cstr` is a static C string.
        let codec = unsafe { OH_VideoDecoder_CreateByMime(mime_cstr(video).as_ptr()) };
        if codec.is_null() {
            return Err(format!("no OHOS VideoDecoder for {video:?}").into());
        }

        let initial_layout = OutputLayout {
            width: width.max(2),
            height: height.max(2),
            stride: width.max(2) as usize,
            slice_height: height.max(2) as usize,
            crop_left: 0,
            crop_top: 0,
            pixel_format: AV_PIXEL_FORMAT_NV12,
            bt709: true,
            full_range: false,
        };
        let state = Box::into_raw(Box::new(Mutex::new(SharedState {
            inputs: VecDeque::new(),
            outputs: VecDeque::new(),
            layout: initial_layout,
            error: None,
        })));

        let setup_res: Result<(), Error> = (|| {
            let cb = OH_AVCodecCallback {
                on_error: on_codec_error,
                on_stream_changed,
                on_need_input_buffer,
                on_new_output_buffer,
            };
            // SAFETY: `codec` is valid and `state` outlives `codec`.
            let reg_rc =
                unsafe { OH_VideoDecoder_RegisterCallback(codec, cb, state.cast::<c_void>()) };
            if reg_rc != AV_ERR_OK {
                return Err(format!("OH_VideoDecoder_RegisterCallback failed ({reg_rc})").into());
            }

            let configure_with_fmt = |pix_fmt: Option<i32>| -> Result<i32, Error> {
                // SAFETY: `format` is created and destroyed within this scope.
                unsafe {
                    let format = OH_AVFormat_Create();
                    if format.is_null() {
                        return Err("OH_AVFormat_Create returned null".into());
                    }
                    let _ = OH_AVFormat_SetIntValue(format, OH_MD_KEY_WIDTH, aligned_w);
                    let _ = OH_AVFormat_SetIntValue(format, OH_MD_KEY_HEIGHT, aligned_h);
                    if let Some(pf) = pix_fmt {
                        let _ = OH_AVFormat_SetIntValue(format, OH_MD_KEY_PIXEL_FORMAT, pf);
                    }
                    let rc = OH_VideoDecoder_Configure(codec, format);
                    OH_AVFormat_Destroy(format);
                    Ok(rc)
                }
            };

            let mut cfg_rc = configure_with_fmt(Some(AV_PIXEL_FORMAT_NV12))?;
            if cfg_rc != AV_ERR_OK {
                cfg_rc = configure_with_fmt(None)?;
            }
            if cfg_rc != AV_ERR_OK {
                return Err(format!("OH_VideoDecoder_Configure failed ({cfg_rc})").into());
            }

            // SAFETY: `codec` is configured and callbacks are registered.
            let prep_rc = unsafe { OH_VideoDecoder_Prepare(codec) };
            if prep_rc != AV_ERR_OK {
                return Err(format!("OH_VideoDecoder_Prepare failed ({prep_rc})").into());
            }
            // SAFETY: `codec` is prepared.
            let start_rc = unsafe { OH_VideoDecoder_Start(codec) };
            if start_rc != AV_ERR_OK {
                return Err(format!("OH_VideoDecoder_Start failed ({start_rc})").into());
            }
            // SAFETY: `desc` is owned by the caller and freed via `OH_AVFormat_Destroy`.
            unsafe {
                let desc = OH_VideoDecoder_GetOutputDescription(codec);
                if !desc.is_null() {
                    (*state).lock().layout = OutputLayout::from_format(desc, width, height);
                    OH_AVFormat_Destroy(desc);
                }
            }
            Ok(())
        })();

        if let Err(err) = setup_res {
            // SAFETY: Destroy failed `codec` before dropping `state`.
            unsafe {
                let _ = OH_VideoDecoder_Destroy(codec);
                drop(Box::from_raw(state));
            }
            return Err(err);
        }

        tracing::info!(?video, width, height, "OHOS VideoDecoder viewer started");
        Ok(Self(RefCell::new(Decoder {
            codec,
            state,
            stopped: false,
            assembler: Assembler::for_codec(payload_type, video),
            pending: None,
            ticks: 0,
            last_timestamp: None,
        })))
    }

    pub(crate) fn try_push(&self, packet: &[u8]) -> Result<bool, Error> {
        let mut inner = self.0.borrow_mut();
        if inner.pending.is_some() {
            return Ok(false);
        }
        inner.assembler.push(packet).map_err(Into::into)
    }

    pub(crate) fn next_frame(
        &self,
        timeout: Duration,
        demand: &mut OutputDemand,
    ) -> Result<Option<Frame>, Error> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(frame) = self.0.borrow_mut().poll(demand)? {
                return Ok(Some(frame));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            std::thread::sleep(
                Duration::from_millis(1).min(deadline.saturating_duration_since(Instant::now())),
            );
        }
    }

    pub(crate) fn set_reorder_window(&self, window: Duration) -> Result<(), Error> {
        self.0.borrow_mut().assembler.set_reorder_window(window);
        Ok(())
    }

    pub(crate) fn take_keyframe_request(&self) -> bool {
        self.0.borrow_mut().assembler.take_request()
    }

    pub(crate) fn stop(&self) -> Result<(), Error> {
        let mut inner = self.0.borrow_mut();
        if !inner.stopped {
            inner.stopped = true;
            // SAFETY: `inner.codec` and `inner.state` remain valid until `Decoder::drop`.
            unsafe {
                let _ = OH_VideoDecoder_Flush(inner.codec);
                let _ = OH_VideoDecoder_Stop(inner.codec);
                let mut guard = (*inner.state).lock();
                guard.inputs.clear();
                guard.outputs.clear();
            }
        }
        Ok(())
    }
}

impl Decoder {
    fn poll(&mut self, demand: &mut OutputDemand) -> Result<Option<Frame>, Error> {
        // SAFETY: `self.state` is alive for the lifetime of `self`.
        if let Some(code) = unsafe { (*self.state).lock().error } {
            return Err(format!("OHOS VideoDecoder reported error ({code})").into());
        }
        if let Some(frame) = self.drain_output(demand)? {
            return Ok(Some(frame));
        }
        if self.pending.is_none() {
            self.pending = self.assembler.poll(Instant::now());
        }
        if let Some(unit) = &self.pending {
            // SAFETY: `self.state` is alive for the lifetime of `self`.
            let next_input = unsafe { (*self.state).lock().inputs.pop_front() };
            if let Some((index, buffer)) = next_input {
                let ticks = self.last_timestamp.map_or(0, |prev| {
                    self.ticks + u64::from(unit.timestamp.wrapping_sub(prev))
                });
                let pts_us = i64::try_from(u128::from(ticks) * 1_000_000 / 90_000)?;
                // SAFETY: `buffer` is owned by us until `OH_VideoDecoder_PushInputBuffer(index)`.
                let capacity = unsafe { OH_AVBuffer_GetCapacity(buffer) };
                // SAFETY: `buffer` is valid and `GetAddr` returns its writable base pointer.
                let addr = unsafe { OH_AVBuffer_GetAddr(buffer) };
                let cap_usize = usize::try_from(capacity.max(0))?;
                if addr.is_null() || unit.bytes.len() > cap_usize {
                    return Err("compressed access unit exceeds OHOS AVBuffer capacity".into());
                }
                // SAFETY: `addr` has at least `unit.bytes.len()` writable bytes.
                unsafe {
                    std::ptr::copy_nonoverlapping(unit.bytes.as_ptr(), addr, unit.bytes.len());
                }
                let attr = OH_AVCodecBufferAttr {
                    pts: pts_us,
                    size: i32::try_from(unit.bytes.len())?,
                    offset: 0,
                    flags: 0,
                };
                // SAFETY: `buffer` and `self.codec` are valid.
                let set_rc = unsafe { OH_AVBuffer_SetBufferAttr(buffer, &attr) };
                if set_rc != AV_ERR_OK {
                    return Err(format!("OH_AVBuffer_SetBufferAttr failed ({set_rc})").into());
                }
                // SAFETY: `index` came from `on_need_input_buffer` and its buffer attributes are set.
                let push_rc = unsafe { OH_VideoDecoder_PushInputBuffer(self.codec, index) };
                if push_rc != AV_ERR_OK {
                    return Err(
                        format!("OH_VideoDecoder_PushInputBuffer failed ({push_rc})").into(),
                    );
                }
                let timestamp = unit.timestamp;
                self.pending = None;
                self.last_timestamp = Some(timestamp);
                self.ticks = ticks;
            }
        }
        self.drain_output(demand)
    }

    fn drain_output(&mut self, demand: &mut OutputDemand) -> Result<Option<Frame>, Error> {
        for _ in 0..4 {
            // SAFETY: `self.state` is alive for the lifetime of `self`.
            let item = unsafe {
                let mut guard = (*self.state).lock();
                let layout = guard.layout;
                guard.outputs.pop_front().map(|pair| (pair, layout))
            };
            let Some(((index, buffer), layout)) = item else {
                return Ok(None);
            };
            let mut attr = OH_AVCodecBufferAttr::default();
            // SAFETY: `buffer` is owned by us until `OH_VideoDecoder_FreeOutputBuffer(index)`.
            let attr_rc = unsafe { OH_AVBuffer_GetBufferAttr(buffer, &mut attr) };
            // SAFETY: `buffer` is valid until `FreeOutputBuffer`.
            let addr = unsafe { OH_AVBuffer_GetAddr(buffer) };
            // SAFETY: `buffer` is valid until `FreeOutputBuffer`.
            let cap = unsafe { OH_AVBuffer_GetCapacity(buffer) };

            let frame_res = if attr_rc == AV_ERR_OK && attr.size > 0 && !addr.is_null() && cap > 0 {
                let offset = usize::try_from(attr.offset.max(0)).unwrap_or(0);
                let size = usize::try_from(attr.size.max(0)).unwrap_or(0);
                let total = usize::try_from(cap.max(0)).unwrap_or(0);
                if offset.saturating_add(size) > total {
                    Err("OHOS VideoDecoder output buffer slice out of bounds".into())
                } else if demand.skip_readback(&self.assembler) {
                    Ok(None)
                } else {
                    // SAFETY: `addr` points to `total` readable bytes before `FreeOutputBuffer`.
                    let bytes = unsafe { std::slice::from_raw_parts(addr, total) };
                    decode_buffer_to_rgba(&bytes[offset..offset + size], layout).map(Some)
                }
            } else {
                Ok(None)
            };

            // SAFETY: Always return `index` to `self.codec` so output buffers never leak.
            unsafe {
                let _ = OH_VideoDecoder_FreeOutputBuffer(self.codec, index);
            }

            if let Some(frame) = frame_res? {
                return Ok(Some(frame));
            }
        }
        Ok(None)
    }
}

fn decode_buffer_to_rgba(data: &[u8], layout: OutputLayout) -> Result<Frame, Error> {
    let (width, height) = (layout.width as usize, layout.height as usize);
    if width == 0 || height == 0 {
        return Err("invalid decoded frame dimensions".into());
    }
    if layout.pixel_format == AV_PIXEL_FORMAT_RGBA {
        let row_bytes = layout.stride.max((layout.crop_left + width) * 4);
        let needed = (layout.crop_top + height - 1) * row_bytes + (layout.crop_left + width) * 4;
        if data.len() < needed {
            return Err("truncated RGBA buffer from OHOS VideoDecoder".into());
        }
        let mut pixels = vec![0_u8; width * height * 4];
        for y in 0..height {
            let src_start = (layout.crop_top + y) * row_bytes + layout.crop_left * 4;
            let dst_start = y * width * 4;
            pixels[dst_start..dst_start + width * 4]
                .copy_from_slice(&data[src_start..src_start + width * 4]);
        }
        return Ok(Frame {
            width: layout.width,
            height: layout.height,
            pixels: crate::FramePixels::Rgba(pixels),
            ready_at: Instant::now(),
        });
    }

    let stride = layout.stride.max(layout.crop_left + width);
    let slice_height = layout.slice_height.max(layout.crop_top + height);
    let y_plane_size = stride * slice_height;
    let chroma_rows = (layout.crop_top + height).div_ceil(2);
    let planar = layout.pixel_format == AV_PIXEL_FORMAT_YUVI420;
    let swap_uv = layout.pixel_format == AV_PIXEL_FORMAT_NV21;
    let uv_stride = stride / 2;
    let u_plane_size = uv_stride * (slice_height / 2);
    let needed = if planar {
        y_plane_size + u_plane_size + uv_stride * chroma_rows
    } else {
        y_plane_size + stride * chroma_rows
    };
    if data.len() < needed {
        return Err("truncated YUV buffer from OHOS VideoDecoder".into());
    }
    let (scale, red, green_u, green_v, blue) = match (layout.bt709, layout.full_range) {
        (true, false) => (298, 459, 55, 136, 541),
        (false, false) => (298, 409, 100, 208, 516),
        (true, true) => (256, 403, 48, 120, 475),
        (false, true) => (256, 359, 88, 183, 454),
    };
    let luma_offset = if layout.full_range { 0 } else { 16 };
    let mut pixels = vec![0_u8; width * height * 4];
    let chroma_data = &data[y_plane_size..];

    for y in 0..height {
        let src_y = layout.crop_top + y;
        let luma_row = &data[src_y * stride..];
        let cy = src_y / 2;
        for x in 0..width {
            let src_x = layout.crop_left + x;
            let luma = i32::from(luma_row[src_x]) - luma_offset;
            let (u, v) = if planar {
                let cx = cy * uv_stride + src_x / 2;
                (
                    i32::from(chroma_data[cx]) - 128,
                    i32::from(chroma_data[u_plane_size + cx]) - 128,
                )
            } else {
                let cx = cy * stride + (src_x & !1);
                let c0 = i32::from(chroma_data[cx]) - 128;
                let c1 = i32::from(chroma_data[cx + 1]) - 128;
                if swap_uv { (c1, c0) } else { (c0, c1) }
            };
            let dst = &mut pixels[(y * width + x) * 4..][..4];
            dst[0] = ((scale * luma + red * v + 128) >> 8).clamp(0, 255) as u8;
            dst[1] = ((scale * luma - green_u * u - green_v * v + 128) >> 8).clamp(0, 255) as u8;
            dst[2] = ((scale * luma + blue * u + 128) >> 8).clamp(0, 255) as u8;
            dst[3] = 255;
        }
    }

    Ok(Frame {
        width: layout.width,
        height: layout.height,
        pixels: crate::FramePixels::Rgba(pixels),
        ready_at: Instant::now(),
    })
}
