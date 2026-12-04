//! Query the default output and record its monitor through the desktop user's
//! PulseAudio server (including PipeWire's PulseAudio-compatible service).
#![allow(unsafe_code)]

use std::cell::UnsafeCell;
use std::ffi::{CStr, CString, c_int, c_void};
use std::ptr;
use std::task::Poll;
use std::time::{Duration, Instant};

use crate::CaptureError;
use ffi::{Api, Handle};

mod ffi;

pub(super) const QUERY_TIMEOUT: Duration = Duration::from_millis(500);
pub(super) const REFRESH_PERIOD: Duration = Duration::from_secs(1);

fn unavailable(reason: &'static str) -> CaptureError {
    CaptureError::Platform(reason.into())
}

#[derive(Default)]
struct SinkQuery {
    name: Option<CString>,
    complete: bool,
}

unsafe extern "C" fn sink_info(_: Handle, info: *const ffi::SinkInfo, eol: c_int, data: Handle) {
    // SAFETY: Connection retains this boxed callback state until disconnect. Only
    // its own thread dispatches callbacks, with no outstanding borrow of the box.
    let query = unsafe { &mut *data.cast::<SinkQuery>() };
    if eol != 0 {
        query.complete = true;
        return;
    }
    // SAFETY: For a result libpulse loans a valid sink and its C strings.
    if let Some(info) = unsafe { info.as_ref() }
        && info.monitor_source != u32::MAX
        && !info.monitor_source_name.is_null()
    {
        // SAFETY: monitor_source_name is a non-null, borrowed C string.
        let name = unsafe { CStr::from_ptr(info.monitor_source_name) };
        if !name.is_empty() {
            query.name = Some(name.to_owned());
        }
    }
}

pub(super) struct Connection {
    api: &'static Api,
    mainloop: Handle,
    context: Handle,
    query: Box<UnsafeCell<SinkQuery>>,
    pending: bool,
    query_due: Instant,
    deadline: Instant,
}

impl Connection {
    pub(super) fn open() -> Result<Self, CaptureError> {
        let api = ffi::api()?;
        // SAFETY: Constructors return owned objects. The context borrows the
        // mainloop API. Drop releases both in order, including partial setup.
        unsafe {
            let mainloop = (api.mainloop_new)();
            if mainloop.is_null() {
                return Err(unavailable("cannot create PulseAudio mainloop"));
            }
            let context =
                (api.context_new)((api.mainloop_get_api)(mainloop), c"DeskFleet".as_ptr());
            let now = Instant::now();
            let connection = Self {
                api,
                mainloop,
                context,
                query: Box::default(),
                pending: false,
                query_due: now,
                deadline: now + QUERY_TIMEOUT,
            };
            if context.is_null()
                || (api.context_connect)(
                    context,
                    ptr::null(),
                    ffi::CONTEXT_NOAUTOSPAWN,
                    ptr::null_mut(),
                ) < 0
            {
                return Err(unavailable(
                    "cannot connect to the desktop PulseAudio server",
                ));
            }
            Ok(connection)
        }
    }

    /// Nonblocking. A completed lookup reports either a monitor name or no sink.
    pub(super) fn poll_monitor(&mut self) -> Result<Poll<Option<CString>>, CaptureError> {
        let now = Instant::now();
        // SAFETY: Context and loop belong to this thread. A zero block flag
        // dispatches only ready events. Bound dispatch work per video poll.
        unsafe {
            for _ in 0..8 {
                match (self.api.mainloop_iterate)(self.mainloop, 0, ptr::null_mut()) {
                    n if n < 0 => return Err(unavailable("PulseAudio mainloop failed")),
                    0 => break,
                    _ => {}
                }
            }
            match (self.api.context_get_state)(self.context) {
                ffi::CONTEXT_READY => {}
                0..=3 if now < self.deadline => return Ok(Poll::Pending),
                _ => return Err(unavailable("desktop PulseAudio server is unavailable")),
            }

            let query = &mut *self.query.get();
            if query.complete {
                self.pending = false;
                self.query_due = now + REFRESH_PERIOD;
                return Ok(Poll::Ready(std::mem::take(query).name));
            }
            if self.pending {
                if now >= self.deadline {
                    return Err(unavailable("PulseAudio output query timed out"));
                }
            } else if now >= self.query_due {
                // The null sink name asks for the server's current default
                // playback sink. A null recording source would mean microphone.
                let op = (self.api.context_get_sink_info_by_name)(
                    self.context,
                    ptr::null(),
                    sink_info,
                    self.query.get().cast(),
                );
                if op.is_null() {
                    return Err(unavailable("cannot query default PulseAudio output"));
                }
                (self.api.operation_unref)(op);
                self.pending = true;
                self.deadline = now + QUERY_TIMEOUT;
            }
        }
        Ok(Poll::Pending)
    }

    pub(super) fn record(
        &self,
        monitor: CString,
        rate: u32,
        channels: u16,
    ) -> Result<Stream, CaptureError> {
        // PA_SAMPLE_FLOAT32LE/BE. Requesting a concrete rate and channel count
        // delegates mixing and resampling to the server.
        let format = if cfg!(target_endian = "little") { 5 } else { 6 };
        let spec = ffi::SampleSpec {
            format,
            rate,
            channels: u8::try_from(channels)
                .map_err(|_| CaptureError::InvalidConfig("invalid audio channel count"))?,
        };
        let bytes_per_second = rate * u32::from(channels) * 4;
        let attr = ffi::BufferAttr {
            maxlength: bytes_per_second / 4,
            tlength: u32::MAX,
            prebuf: u32::MAX,
            minreq: u32::MAX,
            fragsize: bytes_per_second / 100,
        };
        // SAFETY: Context is ready, arguments live through the call, and the
        // returned stream is owned by Stream, even when connect_record fails.
        unsafe {
            let handle = (self.api.stream_new)(
                self.context,
                c"Desktop system audio".as_ptr(),
                &spec,
                ptr::null_mut(),
            );
            if handle.is_null() {
                return Err(unavailable("cannot create PulseAudio recording stream"));
            }
            let stream = Stream {
                api: self.api,
                handle,
                monitor,
                deadline: Instant::now() + QUERY_TIMEOUT,
            };
            // Pin the route: a removed monitor must never be rescued onto the
            // default microphone. We explicitly re-open on default sink changes.
            if (self.api.stream_connect_record)(
                handle,
                stream.monitor.as_ptr(),
                &attr,
                ffi::STREAM_DONT_MOVE | ffi::STREAM_ADJUST_LATENCY,
            ) < 0
            {
                return Err(unavailable("cannot open PulseAudio output monitor"));
            }
            Ok(stream)
        }
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        // SAFETY: Disconnect cancels pending operations before callback storage
        // goes away. This mainloop is never dispatched by a different thread.
        unsafe {
            if !self.context.is_null() {
                (self.api.context_disconnect)(self.context);
                (self.api.context_unref)(self.context);
            }
            (self.api.mainloop_free)(self.mainloop);
        }
    }
}

pub(super) struct Stream {
    api: &'static Api,
    handle: Handle,
    pub monitor: CString,
    deadline: Instant,
}

impl Stream {
    pub(super) fn read(&self, channels: u16) -> Result<Option<Vec<f32>>, CaptureError> {
        // SAFETY: Retain the stream, copy the borrowed fragment before dropping
        // it, and never call stream_drop on an empty queue. A hole (nonzero
        // length, null pointer) denotes silence and still requires stream_drop.
        unsafe {
            match (self.api.stream_get_state)(self.handle) {
                ffi::STREAM_READY => {}
                0 | 1 if Instant::now() < self.deadline => return Ok(None),
                _ => return Err(unavailable("PulseAudio monitor disconnected")),
            }
            // A server/session policy can override stream flags. libpulse caches
            // the actual source on this thread, so this check requires no I/O.
            let device = (self.api.stream_get_device_name)(self.handle);
            if device.is_null() || CStr::from_ptr(device) != self.monitor.as_c_str() {
                return Err(unavailable(
                    "PulseAudio stream moved off its output monitor",
                ));
            }
            let mut data: *const c_void = ptr::null();
            let mut size = 0;
            if (self.api.stream_peek)(self.handle, &raw mut data, &raw mut size) < 0 {
                return Err(unavailable("cannot read PulseAudio monitor"));
            }
            if size == 0 {
                return Ok(None);
            }
            if !size.is_multiple_of(usize::from(channels) * size_of::<f32>()) {
                return Err(unavailable("misaligned PulseAudio sample frame"));
            }
            let samples = if data.is_null() {
                vec![0.0; size / size_of::<f32>()]
            } else {
                std::slice::from_raw_parts(data.cast::<u8>(), size)
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .copied()
                    .map(f32::from_ne_bytes)
                    .collect()
            };
            if (self.api.stream_drop)(self.handle) < 0 {
                return Err(unavailable("cannot release PulseAudio fragment"));
            }
            Ok(Some(samples))
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        // SAFETY: Stream owns this handle and is dropped before its context.
        unsafe {
            (self.api.stream_disconnect)(self.handle);
            (self.api.stream_unref)(self.handle);
        }
    }
}
