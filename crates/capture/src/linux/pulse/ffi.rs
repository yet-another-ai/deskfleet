//! Stable libpulse ABI from pulse/{mainloop,context,introspect,stream}.h.
//! The client library is optional on headless installations.
#![allow(unsafe_code)]

use std::ffi::{c_char, c_int, c_void};
use std::sync::OnceLock;

use libloading::Library;

use crate::CaptureError;

pub(super) type Handle = *mut c_void;
pub(super) const CONTEXT_READY: c_int = 4;
pub(super) const STREAM_READY: c_int = 2;
pub(super) const CONTEXT_NOAUTOSPAWN: u32 = 1;
pub(super) const STREAM_DONT_MOVE: u32 = 0x0200;
pub(super) const STREAM_ADJUST_LATENCY: u32 = 0x2000;

#[repr(C)]
pub(super) struct SampleSpec {
    pub format: c_int,
    pub rate: u32,
    pub channels: u8,
}

#[repr(C)]
struct ChannelMap {
    channels: u8,
    positions: [c_int; 32],
}

#[repr(C)]
struct Volume {
    channels: u8,
    values: [u32; 32],
}

// Public prefix of pa_sink_info through monitor_source_name.
#[repr(C)]
pub(super) struct SinkInfo {
    name: *const c_char,
    index: u32,
    description: *const c_char,
    sample_spec: SampleSpec,
    channel_map: ChannelMap,
    owner_module: u32,
    volume: Volume,
    mute: c_int,
    pub monitor_source: u32,
    pub monitor_source_name: *const c_char,
}

#[repr(C)]
pub(super) struct BufferAttr {
    pub maxlength: u32,
    pub tlength: u32,
    pub prebuf: u32,
    pub minreq: u32,
    pub fragsize: u32,
}

type SinkCallback = unsafe extern "C" fn(Handle, *const SinkInfo, c_int, Handle);

macro_rules! pulse_api {
    ($($name:ident : $ty:ty),+ $(,)?) => {
        pub(super) struct Api {
            $(pub $name: $ty,)+
            _library: Library,
        }

        impl Api {
            fn load() -> Result<Self, libloading::Error> {
                // SAFETY: libpulse.so.0 is the stable client ABI. The library is
                // retained for every function pointer and object derived from it.
                let library = unsafe { Library::new("libpulse.so.0") }?;
                Ok(Self {
                    // SAFETY: Signatures below match the corresponding C headers.
                    $($name: unsafe { *library.get(concat!("pa_", stringify!($name), "\0").as_bytes())? },)+
                    _library: library,
                })
            }
        }
    };
}

pulse_api! {
    mainloop_new: unsafe extern "C" fn() -> Handle,
    mainloop_get_api: unsafe extern "C" fn(Handle) -> Handle,
    mainloop_iterate: unsafe extern "C" fn(Handle, c_int, *mut c_int) -> c_int,
    mainloop_free: unsafe extern "C" fn(Handle),
    context_new: unsafe extern "C" fn(Handle, *const c_char) -> Handle,
    context_connect: unsafe extern "C" fn(Handle, *const c_char, u32, Handle) -> c_int,
    context_get_state: unsafe extern "C" fn(Handle) -> c_int,
    context_get_sink_info_by_name: unsafe extern "C" fn(Handle, *const c_char, SinkCallback, Handle) -> Handle,
    context_disconnect: unsafe extern "C" fn(Handle),
    context_unref: unsafe extern "C" fn(Handle),
    operation_unref: unsafe extern "C" fn(Handle),
    stream_new: unsafe extern "C" fn(Handle, *const c_char, *const SampleSpec, Handle) -> Handle,
    stream_connect_record: unsafe extern "C" fn(Handle, *const c_char, *const BufferAttr, u32) -> c_int,
    stream_get_state: unsafe extern "C" fn(Handle) -> c_int,
    stream_get_device_name: unsafe extern "C" fn(Handle) -> *const c_char,
    stream_peek: unsafe extern "C" fn(Handle, *mut *const c_void, *mut usize) -> c_int,
    stream_drop: unsafe extern "C" fn(Handle) -> c_int,
    stream_disconnect: unsafe extern "C" fn(Handle) -> c_int,
    stream_unref: unsafe extern "C" fn(Handle),
}

pub(super) fn api() -> Result<&'static Api, CaptureError> {
    static API: OnceLock<Result<Api, String>> = OnceLock::new();
    API.get_or_init(|| Api::load().map_err(|error| error.to_string()))
        .as_ref()
        .map_err(|error| CaptureError::Platform(error.clone()))
}
