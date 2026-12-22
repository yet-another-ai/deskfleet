//! HarmonyOS NEXT (`ohos`) N-API bridge for viewer session, video surface, and TCP port forwarding.

#![allow(unsafe_code)]

use std::ffi::c_void;
use std::io;
use std::ptr::{NonNull, null_mut};
use std::sync::{Arc, OnceLock};

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::mobile_ports;
use napi_derive_ohos::napi;
use napi_ohos::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_ohos::{Error, Result, Status};
use parking_lot::Mutex;

use crate::input::PointerPhase;
use crate::nsh_keyboard::chord_events;
use crate::renderer::NativeWindow;

#[link(name = "native_window")]
unsafe extern "C" {
    fn OH_NativeWindow_CreateNativeWindowFromSurfaceId(
        surface_id: u64,
        window: *mut *mut c_void,
    ) -> i32;
    fn OH_NativeWindow_DestroyNativeWindow(window: *mut c_void);
}

#[derive(Clone)]
struct AttachedSurface {
    id: String,
    window: NativeWindow,
    width: u32,
    height: u32,
}

static CURRENT_SURFACE: OnceLock<Mutex<Option<AttachedSurface>>> = OnceLock::new();

fn surface_slot() -> &'static Mutex<Option<AttachedSurface>> {
    CURRENT_SURFACE.get_or_init(|| Mutex::new(None))
}

fn clamp_surface_dim(px: f64) -> u32 {
    if !px.is_finite() || px <= 1.0 {
        1
    } else if px >= f64::from(u32::MAX) {
        u32::MAX
    } else {
        px.round() as u32
    }
}

#[napi]
pub fn viewer_start(
    #[napi(ts_arg_type = "(payload: string) => void")] on_event: ThreadsafeFunction<
        String,
        (),
        String,
        Status,
        false,
    >,
) {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();
    crate::android::start_session(
        crate::android::DEFAULT_SESSION_ID.to_owned(),
        Box::new(move |payload| {
            let rc = on_event.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
            if rc == Status::Ok {
                Ok(())
            } else {
                Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "OHOS viewer event callback closed",
                ))
            }
        }),
    );
    if let Some(attached) = surface_slot().lock().clone() {
        crate::android::attach_surface(attached.window, attached.width, attached.height);
    }
}

#[napi]
pub fn viewer_send_command(command_json: String) {
    crate::android::send_command(crate::android::DEFAULT_SESSION_ID, &command_json);
}

#[napi]
pub fn viewer_send_sequence(events_json: String) -> Result<()> {
    let events: Vec<InputEvent> = serde_json::from_str(&events_json)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    if !events.is_empty() {
        crate::android::send_view_input(crate::android::DEFAULT_SESSION_ID, events);
    }
    Ok(())
}

#[napi]
pub fn viewer_send_chord(codes: Vec<String>) {
    if !codes.is_empty() {
        crate::android::send_view_input(crate::android::DEFAULT_SESSION_ID, chord_events(&codes));
    }
}

#[napi]
pub fn viewer_stop() {
    crate::android::stop_session(crate::android::DEFAULT_SESSION_ID);
}

#[napi]
pub fn viewer_surface_created(surface_id: String, width: f64, height: f64) -> Result<()> {
    let id: u64 = surface_id
        .trim()
        .parse()
        .map_err(|_| Error::from_reason(format!("invalid XComponent surfaceId: {surface_id}")))?;
    let mut raw: *mut c_void = null_mut();
    // SAFETY: `raw` is a valid out-pointer; `OH_NativeWindow_CreateNativeWindowFromSurfaceId`
    // returns `0` and an `OHNativeWindow*` with refcount 1 when `id` belongs to this process.
    let rc = unsafe { OH_NativeWindow_CreateNativeWindowFromSurfaceId(id, &mut raw) };
    if rc != 0 || raw.is_null() {
        return Err(Error::from_reason(format!(
            "OH_NativeWindow_CreateNativeWindowFromSurfaceId failed ({rc})"
        )));
    }
    let Some(ptr) = NonNull::new(raw) else {
        return Err(Error::from_reason("null OHNativeWindow pointer"));
    };
    // SAFETY: `NativeWindow::retain_raw` increments the object reference count, and
    // `OH_NativeWindow_DestroyNativeWindow` releases the initial refcount=1 handle so
    // `NativeWindow::drop` solely owns the balanced reference.
    let native_window = unsafe {
        let retained = NativeWindow::retain_raw(ptr);
        OH_NativeWindow_DestroyNativeWindow(ptr.as_ptr());
        retained
    };
    let w = clamp_surface_dim(width);
    let h = clamp_surface_dim(height);
    *surface_slot().lock() = Some(AttachedSurface {
        id: surface_id,
        window: native_window.clone(),
        width: w,
        height: h,
    });
    crate::android::attach_surface(native_window, w, h);
    Ok(())
}

#[napi]
pub fn viewer_surface_changed(surface_id: String, width: f64, height: f64) {
    let w = clamp_surface_dim(width);
    let h = clamp_surface_dim(height);
    let mut guard = surface_slot().lock();
    if let Some(entry) = guard.as_mut()
        && entry.id == surface_id
    {
        entry.width = w;
        entry.height = h;
    }
    drop(guard);
    crate::android::resize_surface(w, h);
}

#[napi]
pub fn viewer_surface_destroyed(surface_id: String) {
    let mut guard = surface_slot().lock();
    if guard.as_ref().is_some_and(|entry| entry.id == surface_id) {
        *guard = None;
        drop(guard);
        crate::android::destroy_surface();
    }
}

#[napi]
pub fn viewer_send_pointer(phase_code: i32, mask: i32, x: f64, y: f64) {
    let buttons = u8::try_from(mask.clamp(0, 255)).unwrap_or(0);
    let phase = match phase_code {
        0 => PointerPhase::Hover,
        1 => PointerPhase::Begin(buttons),
        2 => PointerPhase::Drag(buttons),
        _ => PointerPhase::End,
    };
    crate::android::send_pointer(crate::android::DEFAULT_SESSION_ID, phase, (x, y));
}

#[napi]
pub fn viewer_send_touch(kind: i32, x: f64, y: f64, dx: f64, dy: f64) {
    crate::android::send_touch(kind, x, y, dx, dy);
}

#[napi]
pub fn ports_init(
    #[napi(ts_arg_type = "(payload: string) => void")] on_event: ThreadsafeFunction<
        String,
        (),
        String,
        Status,
        false,
    >,
) {
    mobile_ports::set_event_emitter(Some(Arc::new(move |payload| {
        let _ = on_event.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
    })));
}

#[napi]
pub fn ports_call(request_json: String) -> String {
    mobile_ports::handle_command(&request_json)
}

#[napi]
pub fn ports_close_all() {
    mobile_ports::set_event_emitter(None);
    mobile_ports::close_all();
}

#[napi]
pub fn test_nat(
    server: String,
    #[napi(ts_arg_type = "(resultJson: string) => void")] on_done: ThreadsafeFunction<
        String,
        (),
        String,
        Status,
        false,
    >,
) {
    let _ = std::thread::Builder::new()
        .name("ohos nat probe".into())
        .spawn(move || {
            let json = crate::android::test_nat_json(&server);
            let _ = on_done.call(json, ThreadsafeFunctionCallMode::NonBlocking);
        });
}
