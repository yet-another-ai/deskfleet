//! HarmonyOS NEXT (`ohos`) N-API and `OH_NativeXComponent` bridge for `libdeskfleet_viewer.so`.

#![allow(unsafe_code)]

use std::ffi::{CStr, c_char, c_double, c_int, c_uint, c_void};
use std::io;
use std::ptr::{NonNull, null, null_mut};
use std::sync::{Arc, OnceLock};

use deskfleet_native::rtc::mobile_ports;
use parking_lot::Mutex;

use crate::input::PointerPhase;
use crate::renderer::NativeWindow;

type NapiEnv = *mut c_void;
type NapiValue = *mut c_void;
type NapiCallbackInfo = *mut c_void;
type NapiThreadsafeFunction = *mut c_void;
type NapiStatus = i32;
type NapiCallback = extern "C" fn(NapiEnv, NapiCallbackInfo) -> NapiValue;
type NapiFinalize = Option<extern "C" fn(NapiEnv, *mut c_void, *mut c_void)>;
type NapiTsfnCallJs = extern "C" fn(NapiEnv, NapiValue, *mut c_void, *mut c_void);

const NAPI_OK: NapiStatus = 0;
const NAPI_DEFAULT_ATTR: u32 = 0;
const NAPI_TSFN_NONBLOCKING: i32 = 0;
const NAPI_TSFN_RELEASE: i32 = 0;

#[repr(C)]
struct NapiPropertyDescriptor {
    utf8name: *const c_char,
    name: NapiValue,
    method: Option<NapiCallback>,
    getter: Option<NapiCallback>,
    setter: Option<NapiCallback>,
    value: NapiValue,
    attributes: u32,
    data: *mut c_void,
}

// SAFETY: Static property descriptors only hold `'static` C-string pointers and function pointers.
unsafe impl Sync for NapiPropertyDescriptor {}

#[repr(C)]
struct NapiModule {
    nm_version: c_int,
    nm_flags: c_uint,
    nm_filename: *const c_char,
    nm_register_func: extern "C" fn(NapiEnv, NapiValue) -> NapiValue,
    nm_modname: *const c_char,
    nm_priv: *mut c_void,
    reserved: [*mut c_void; 4],
}

// SAFETY: `NapiModule` is registered once at library load time with static pointers.
unsafe impl Sync for NapiModule {}

#[repr(C)]
struct OH_NativeXComponent {
    _private: [u8; 0],
}

#[repr(C)]
struct OH_NativeXComponent_Callback {
    on_surface_created: extern "C" fn(*mut OH_NativeXComponent, *mut c_void),
    on_surface_changed: extern "C" fn(*mut OH_NativeXComponent, *mut c_void),
    on_surface_destroyed: extern "C" fn(*mut OH_NativeXComponent, *mut c_void),
    dispatch_touch_event: extern "C" fn(*mut OH_NativeXComponent, *mut c_void),
}

// SAFETY: Holds only `extern "C"` function pointers with `'static` lifetime.
unsafe impl Sync for OH_NativeXComponent_Callback {}

#[link(name = "ace_napi.z")]
unsafe extern "C" {
    fn napi_module_register(mod_ptr: *mut NapiModule);
    fn napi_define_properties(
        env: NapiEnv,
        object: NapiValue,
        property_count: usize,
        properties: *const NapiPropertyDescriptor,
    ) -> NapiStatus;
    fn napi_get_cb_info(
        env: NapiEnv,
        cbinfo: NapiCallbackInfo,
        argc: *mut usize,
        argv: *mut NapiValue,
        this_arg: *mut NapiValue,
        data: *mut *mut c_void,
    ) -> NapiStatus;
    fn napi_get_undefined(env: NapiEnv, result: *mut NapiValue) -> NapiStatus;
    fn napi_create_string_utf8(
        env: NapiEnv,
        str_ptr: *const c_char,
        length: usize,
        result: *mut NapiValue,
    ) -> NapiStatus;
    fn napi_get_value_string_utf8(
        env: NapiEnv,
        value: NapiValue,
        buf: *mut c_char,
        bufsize: usize,
        result: *mut usize,
    ) -> NapiStatus;
    fn napi_get_value_int32(env: NapiEnv, value: NapiValue, result: *mut i32) -> NapiStatus;
    fn napi_get_value_double(env: NapiEnv, value: NapiValue, result: *mut c_double) -> NapiStatus;
    fn napi_get_named_property(
        env: NapiEnv,
        object: NapiValue,
        utf8name: *const c_char,
        result: *mut NapiValue,
    ) -> NapiStatus;
    fn napi_unwrap(env: NapiEnv, js_object: NapiValue, result: *mut *mut c_void) -> NapiStatus;
    fn napi_call_function(
        env: NapiEnv,
        recv: NapiValue,
        func: NapiValue,
        argc: usize,
        argv: *const NapiValue,
        result: *mut NapiValue,
    ) -> NapiStatus;
    fn napi_create_threadsafe_function(
        env: NapiEnv,
        func: NapiValue,
        async_resource: NapiValue,
        async_resource_name: NapiValue,
        max_queue_size: usize,
        initial_thread_count: usize,
        thread_finalize_data: *mut c_void,
        thread_finalize_cb: NapiFinalize,
        context: *mut c_void,
        call_js_cb: NapiTsfnCallJs,
        result: *mut NapiThreadsafeFunction,
    ) -> NapiStatus;
    fn napi_call_threadsafe_function(
        func: NapiThreadsafeFunction,
        data: *mut c_void,
        is_blocking: i32,
    ) -> NapiStatus;
    fn napi_release_threadsafe_function(func: NapiThreadsafeFunction, mode: i32) -> NapiStatus;
}

#[link(name = "ace_ndk.z")]
unsafe extern "C" {
    fn OH_NativeXComponent_GetXComponentSize(
        component: *mut OH_NativeXComponent,
        window: *const c_void,
        width: *mut u64,
        height: *mut u64,
    ) -> i32;
    fn OH_NativeXComponent_RegisterCallback(
        component: *mut OH_NativeXComponent,
        callback: *const OH_NativeXComponent_Callback,
    ) -> i32;
}

struct TsfnHandle(NapiThreadsafeFunction);

// SAFETY: `napi_threadsafe_function` is specifically designed by Node-API for cross-thread calls.
unsafe impl Send for TsfnHandle {}
// SAFETY: Concurrent `napi_call_threadsafe_function` calls are synchronized by `libace_napi.z.so`.
unsafe impl Sync for TsfnHandle {}

impl TsfnHandle {
    fn create(env: NapiEnv, js_cb: NapiValue, resource_label: &CStr) -> Option<Self> {
        let mut resource_name: NapiValue = null_mut();
        // SAFETY: `env` and `resource_label` are valid during the N-API call.
        let name_rc = unsafe {
            napi_create_string_utf8(
                env,
                resource_label.as_ptr(),
                resource_label.to_bytes().len(),
                &mut resource_name,
            )
        };
        if name_rc != NAPI_OK || resource_name.is_null() {
            return None;
        }
        let mut tsfn: NapiThreadsafeFunction = null_mut();
        // SAFETY: `js_cb` and `resource_name` are live JS values on `env`.
        let rc = unsafe {
            napi_create_threadsafe_function(
                env,
                js_cb,
                null_mut(),
                resource_name,
                0,
                1,
                null_mut(),
                None,
                null_mut(),
                call_js_with_string,
                &mut tsfn,
            )
        };
        if rc == NAPI_OK && !tsfn.is_null() {
            Some(Self(tsfn))
        } else {
            None
        }
    }

    fn emit(&self, payload: String) -> io::Result<()> {
        let ptr = Box::into_raw(Box::new(payload)).cast::<c_void>();
        // SAFETY: `self.0` is retained until `Drop` calls `napi_release_threadsafe_function`.
        let rc = unsafe { napi_call_threadsafe_function(self.0, ptr, NAPI_TSFN_NONBLOCKING) };
        if rc != NAPI_OK {
            // SAFETY: `napi_call_threadsafe_function` rejected the item, so we still own `ptr`.
            unsafe { drop(Box::from_raw(ptr.cast::<String>())) };
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "OHOS threadsafe function closed",
            ));
        }
        Ok(())
    }
}

impl Drop for TsfnHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: Releases our single initial thread reference on `self.0`.
            unsafe {
                let _ = napi_release_threadsafe_function(self.0, NAPI_TSFN_RELEASE);
            }
        }
    }
}

extern "C" fn call_js_with_string(
    env: NapiEnv,
    js_callback: NapiValue,
    _context: *mut c_void,
    data: *mut c_void,
) {
    if data.is_null() {
        return;
    }
    // SAFETY: `data` was allocated by `Box::into_raw(Box::new(payload))` in `TsfnHandle::emit`.
    let payload = unsafe { Box::from_raw(data.cast::<String>()) };
    if env.is_null() || js_callback.is_null() {
        return;
    }
    // SAFETY: `env` and `js_callback` are valid on the ArkTS main thread during `call_js_cb`.
    unsafe {
        let mut recv: NapiValue = null_mut();
        if napi_get_undefined(env, &mut recv) != NAPI_OK {
            return;
        }
        let mut arg: NapiValue = null_mut();
        if napi_create_string_utf8(
            env,
            payload.as_ptr().cast::<c_char>(),
            payload.len(),
            &mut arg,
        ) != NAPI_OK
        {
            return;
        }
        let mut result: NapiValue = null_mut();
        let _ = napi_call_function(env, recv, js_callback, 1, &arg, &mut result);
    }
}

static CURRENT_SURFACE: OnceLock<Mutex<Option<(NativeWindow, u32, u32)>>> = OnceLock::new();

fn surface_slot() -> &'static Mutex<Option<(NativeWindow, u32, u32)>> {
    CURRENT_SURFACE.get_or_init(|| Mutex::new(None))
}

fn query_xcomponent_size(component: *mut OH_NativeXComponent, window: *mut c_void) -> (u32, u32) {
    let mut w = 0_u64;
    let mut h = 0_u64;
    // SAFETY: `component` and `window` come from `OH_NativeXComponent` callbacks.
    let rc = unsafe { OH_NativeXComponent_GetXComponentSize(component, window, &mut w, &mut h) };
    if rc == 0 {
        (
            u32::try_from(w).unwrap_or(1).max(1),
            u32::try_from(h).unwrap_or(1).max(1),
        )
    } else {
        (1, 1)
    }
}

extern "C" fn on_surface_created(component: *mut OH_NativeXComponent, window: *mut c_void) {
    let Some(ptr) = NonNull::new(window) else {
        return;
    };
    let (width, height) = query_xcomponent_size(component, window);
    // SAFETY: `ptr` is a live `OHNativeWindow*` delivered by `OnSurfaceCreated`.
    let native_window = unsafe { NativeWindow::retain_raw(ptr) };
    *surface_slot().lock() = Some((native_window.clone(), width, height));
    crate::android::attach_surface(native_window, width, height);
}

extern "C" fn on_surface_changed(component: *mut OH_NativeXComponent, window: *mut c_void) {
    let (width, height) = query_xcomponent_size(component, window);
    if let Some(entry) = surface_slot().lock().as_mut() {
        entry.1 = width;
        entry.2 = height;
    }
    crate::android::resize_surface(width, height);
}

extern "C" fn on_surface_destroyed(_component: *mut OH_NativeXComponent, _window: *mut c_void) {
    *surface_slot().lock() = None;
    crate::android::destroy_surface();
}

extern "C" fn on_dispatch_touch_event(_component: *mut OH_NativeXComponent, _window: *mut c_void) {
    // ArkUI gestures on `<XComponent>` forward touch, pinch, mouse, wheel, and keyboard events.
}

static XCOMPONENT_CALLBACK: OH_NativeXComponent_Callback = OH_NativeXComponent_Callback {
    on_surface_created,
    on_surface_changed,
    on_surface_destroyed,
    dispatch_touch_event: on_dispatch_touch_event,
};

fn js_undefined(env: NapiEnv) -> NapiValue {
    let mut out: NapiValue = null_mut();
    // SAFETY: `env` is valid for the synchronous N-API callback invocation.
    unsafe {
        let _ = napi_get_undefined(env, &mut out);
    }
    out
}

fn read_args<const N: usize>(env: NapiEnv, info: NapiCallbackInfo) -> ([NapiValue; N], usize) {
    let mut argv = [null_mut(); N];
    let mut argc = N;
    // SAFETY: `argv` has room for `N` `napi_value` slots.
    unsafe {
        let _ = napi_get_cb_info(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            null_mut(),
            null_mut(),
        );
    }
    (argv, argc)
}

fn read_utf8(env: NapiEnv, val: NapiValue) -> Option<String> {
    if val.is_null() {
        return None;
    }
    let mut len = 0_usize;
    // SAFETY: Passing a null buffer queries the UTF-8 byte length excluding NUL.
    if unsafe { napi_get_value_string_utf8(env, val, null_mut(), 0, &mut len) } != NAPI_OK {
        return None;
    }
    let mut buf = vec![0_u8; len + 1];
    let mut written = 0_usize;
    // SAFETY: `buf` has `len + 1` writable bytes for UTF-8 + trailing NUL.
    let rc = unsafe {
        napi_get_value_string_utf8(
            env,
            val,
            buf.as_mut_ptr().cast::<c_char>(),
            buf.len(),
            &mut written,
        )
    };
    if rc != NAPI_OK {
        return None;
    }
    buf.truncate(written);
    String::from_utf8(buf).ok()
}

fn read_i32(env: NapiEnv, val: NapiValue) -> Option<i32> {
    let mut out = 0_i32;
    // SAFETY: `env` and `val` come from `napi_get_cb_info`.
    (unsafe { napi_get_value_int32(env, val, &mut out) } == NAPI_OK).then_some(out)
}

fn read_f64(env: NapiEnv, val: NapiValue) -> Option<f64> {
    let mut out = 0.0_f64;
    // SAFETY: `env` and `val` come from `napi_get_cb_info`.
    (unsafe { napi_get_value_double(env, val, &mut out) } == NAPI_OK).then_some(out)
}

fn create_utf8(env: NapiEnv, text: &str) -> NapiValue {
    let mut out: NapiValue = null_mut();
    // SAFETY: `text` is valid UTF-8 of `text.len()` bytes.
    if unsafe { napi_create_string_utf8(env, text.as_ptr().cast::<c_char>(), text.len(), &mut out) }
        == NAPI_OK
    {
        out
    } else {
        js_undefined(env)
    }
}

extern "C" fn js_viewer_start(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();
    let ([cb], argc) = read_args::<1>(env, info);
    if argc >= 1
        && let Some(tsfn) = TsfnHandle::create(env, cb, c"deskfleet_viewer_events")
    {
        let handle = Arc::new(tsfn);
        crate::android::start_session(Box::new(move |payload| handle.emit(payload)));
        if let Some((window, width, height)) = surface_slot().lock().clone() {
            crate::android::attach_surface(window, width, height);
        }
    }
    js_undefined(env)
}

extern "C" fn js_viewer_send_command(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let ([cmd_val], argc) = read_args::<1>(env, info);
    if argc >= 1
        && let Some(raw) = read_utf8(env, cmd_val)
    {
        crate::android::send_command(&raw);
    }
    js_undefined(env)
}

extern "C" fn js_viewer_stop(env: NapiEnv, _info: NapiCallbackInfo) -> NapiValue {
    crate::android::stop_session();
    js_undefined(env)
}

extern "C" fn js_viewer_send_pointer(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let ([phase_v, mask_v, x_v, y_v], argc) = read_args::<4>(env, info);
    if argc >= 4
        && let (Some(phase_code), Some(mask), Some(x), Some(y)) = (
            read_i32(env, phase_v),
            read_i32(env, mask_v),
            read_f64(env, x_v),
            read_f64(env, y_v),
        )
    {
        let buttons = u8::try_from(mask.clamp(0, 255)).unwrap_or(0);
        let phase = match phase_code {
            0 => PointerPhase::Hover,
            1 => PointerPhase::Begin(buttons),
            2 => PointerPhase::Drag(buttons),
            _ => PointerPhase::End,
        };
        crate::android::send_pointer(phase, (x, y));
    }
    js_undefined(env)
}

extern "C" fn js_viewer_send_touch(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let ([kind_v, x_v, y_v, dx_v, dy_v], argc) = read_args::<5>(env, info);
    if argc >= 5
        && let (Some(kind), Some(x), Some(y), Some(dx), Some(dy)) = (
            read_i32(env, kind_v),
            read_f64(env, x_v),
            read_f64(env, y_v),
            read_f64(env, dx_v),
            read_f64(env, dy_v),
        )
    {
        crate::android::send_touch(kind, x, y, dx, dy);
    }
    js_undefined(env)
}

extern "C" fn js_ports_init(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let ([cb], argc) = read_args::<1>(env, info);
    if argc >= 1
        && let Some(tsfn) = TsfnHandle::create(env, cb, c"deskfleet_ports_events")
    {
        let handle = Arc::new(tsfn);
        mobile_ports::set_event_emitter(Some(Arc::new(move |payload| {
            let _ = handle.emit(payload);
        })));
    }
    js_undefined(env)
}

extern "C" fn js_ports_call(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let ([req_val], argc) = read_args::<1>(env, info);
    let raw = if argc >= 1 {
        read_utf8(env, req_val).unwrap_or_default()
    } else {
        String::new()
    };
    let reply = mobile_ports::handle_command(&raw);
    create_utf8(env, &reply)
}

extern "C" fn js_ports_close_all(env: NapiEnv, _info: NapiCallbackInfo) -> NapiValue {
    mobile_ports::set_event_emitter(None);
    mobile_ports::close_all();
    js_undefined(env)
}

extern "C" fn js_test_nat(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let ([server_val, cb_val], argc) = read_args::<2>(env, info);
    if argc >= 2
        && let (Some(server), Some(tsfn)) = (
            read_utf8(env, server_val),
            TsfnHandle::create(env, cb_val, c"deskfleet_test_nat"),
        )
    {
        let _ = std::thread::Builder::new()
            .name("ohos nat probe".into())
            .spawn(move || {
                let json = crate::android::test_nat_json(&server);
                let _ = tsfn.emit(json);
            });
    }
    js_undefined(env)
}

const fn prop(name: &'static CStr, method: NapiCallback) -> NapiPropertyDescriptor {
    NapiPropertyDescriptor {
        utf8name: name.as_ptr(),
        name: null_mut(),
        method: Some(method),
        getter: None,
        setter: None,
        value: null_mut(),
        attributes: NAPI_DEFAULT_ATTR,
        data: null_mut(),
    }
}

extern "C" fn init_module(env: NapiEnv, exports: NapiValue) -> NapiValue {
    let props = [
        prop(c"viewerStart", js_viewer_start),
        prop(c"viewerSendCommand", js_viewer_send_command),
        prop(c"viewerStop", js_viewer_stop),
        prop(c"viewerSendPointer", js_viewer_send_pointer),
        prop(c"viewerSendTouch", js_viewer_send_touch),
        prop(c"portsInit", js_ports_init),
        prop(c"portsCall", js_ports_call),
        prop(c"portsCloseAll", js_ports_close_all),
        prop(c"testNat", js_test_nat),
    ];
    // SAFETY: `env`, `exports`, and `props` are valid for the duration of `napi_define_properties`.
    unsafe {
        let _ = napi_define_properties(env, exports, props.len(), props.as_ptr());
    }

    let mut raw_xcomponent: NapiValue = null_mut();
    // SAFETY: Checks whether ArkUI attached `__NATIVE_XCOMPONENT_OBJ__` to `exports`.
    let has_xc = unsafe {
        napi_get_named_property(
            env,
            exports,
            c"__NATIVE_XCOMPONENT_OBJ__".as_ptr(),
            &mut raw_xcomponent,
        ) == NAPI_OK
            && !raw_xcomponent.is_null()
    };
    if has_xc {
        let mut xc_ptr: *mut c_void = null_mut();
        // SAFETY: Unwraps the native `OH_NativeXComponent*` pointer if present.
        if unsafe { napi_unwrap(env, raw_xcomponent, &mut xc_ptr) } == NAPI_OK && !xc_ptr.is_null()
        {
            // SAFETY: `xc_ptr` is a valid `OH_NativeXComponent*` and `XCOMPONENT_CALLBACK` has `'static` lifetime.
            unsafe {
                let _ = OH_NativeXComponent_RegisterCallback(
                    xc_ptr.cast::<OH_NativeXComponent>(),
                    &XCOMPONENT_CALLBACK,
                );
            }
        }
    }

    exports
}

static mut DESKFLEET_VIEWER_MODULE: NapiModule = NapiModule {
    nm_version: 1,
    nm_flags: 0,
    nm_filename: c"libdeskfleet_viewer.so".as_ptr(),
    nm_register_func: init_module,
    nm_modname: c"deskfleet_viewer".as_ptr(),
    nm_priv: null_mut(),
    reserved: [null_mut(); 4],
};

extern "C" fn register_deskfleet_viewer_module() {
    // SAFETY: Called once by the dynamic linker during `.init_array` before any threads access the module struct.
    unsafe {
        napi_module_register(&raw mut DESKFLEET_VIEWER_MODULE);
    }
}

#[used]
#[unsafe(link_section = ".init_array")]
static INIT_DESKFLEET_VIEWER: extern "C" fn() = register_deskfleet_viewer_module;

#[allow(dead_code)]
const _: *const c_void = null();
