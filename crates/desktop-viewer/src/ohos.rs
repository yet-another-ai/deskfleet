//! HarmonyOS NEXT (`ohos`) N-API bridge for viewer session, video surface, and TCP port forwarding.

#![allow(unsafe_code)]

use std::collections::HashMap;
use std::ffi::c_void;
use std::io;
use std::ptr::{NonNull, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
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
    generation: u64,
    window: NativeWindow,
    width: u32,
    height: u32,
}

static NEXT_SURFACE_GEN: AtomicU64 = AtomicU64::new(1);
static SURFACES: OnceLock<Mutex<HashMap<String, AttachedSurface>>> = OnceLock::new();

fn surfaces() -> &'static Mutex<HashMap<String, AttachedSurface>> {
    SURFACES.get_or_init(|| Mutex::new(HashMap::new()))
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
    session_id: String,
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
        session_id.clone(),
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
    if let Some(attached) = surfaces().lock().get(&session_id).cloned() {
        crate::android::attach_surface(
            &session_id,
            attached.window,
            attached.width,
            attached.height,
            attached.generation,
        );
    }
}

#[napi]
pub fn viewer_send_command(session_id: String, command_json: String) {
    crate::android::send_command(&session_id, &command_json);
}

#[napi]
pub fn viewer_send_sequence(session_id: String, events_json: String) -> Result<()> {
    let events: Vec<InputEvent> = serde_json::from_str(&events_json)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    if !events.is_empty() {
        crate::android::send_view_input(&session_id, events);
    }
    Ok(())
}

#[napi]
pub fn viewer_send_chord(session_id: String, codes: Vec<String>) {
    if !codes.is_empty() {
        crate::android::send_view_input(&session_id, chord_events(&codes));
    }
}

#[napi]
pub fn viewer_stop(session_id: String) {
    let surface = surfaces().lock().remove(&session_id);
    crate::android::stop_session(&session_id);
    drop(surface);
}

#[napi]
pub fn viewer_surface_created(
    session_id: String,
    surface_id: String,
    width: f64,
    height: f64,
) -> Result<()> {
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
    let generation = NEXT_SURFACE_GEN.fetch_add(1, Ordering::Relaxed);
    surfaces().lock().insert(
        session_id.clone(),
        AttachedSurface {
            id: surface_id,
            generation,
            window: native_window.clone(),
            width: w,
            height: h,
        },
    );
    crate::android::attach_surface(&session_id, native_window, w, h, generation);
    Ok(())
}

#[napi]
pub fn viewer_surface_changed(session_id: String, surface_id: String, width: f64, height: f64) {
    let w = clamp_surface_dim(width);
    let h = clamp_surface_dim(height);
    let mut guard = surfaces().lock();
    let matches = if let Some(entry) = guard.get_mut(&session_id)
        && entry.id == surface_id
    {
        entry.width = w;
        entry.height = h;
        true
    } else {
        false
    };
    drop(guard);
    if matches {
        crate::android::resize_surface(&session_id, w, h);
    }
}

#[napi]
pub fn viewer_surface_destroyed(session_id: String, surface_id: String) {
    let mut guard = surfaces().lock();
    let generation = if guard
        .get(&session_id)
        .is_some_and(|entry| entry.id == surface_id)
    {
        guard.remove(&session_id).map(|entry| entry.generation)
    } else {
        None
    };
    drop(guard);
    if let Some(generation) = generation {
        crate::android::destroy_surface(&session_id, generation);
    }
}

#[napi]
pub fn viewer_send_pointer(session_id: String, phase_code: i32, mask: i32, x: f64, y: f64) {
    let buttons = u8::try_from(mask.clamp(0, 255)).unwrap_or(0);
    let phase = match phase_code {
        0 => PointerPhase::Hover,
        1 => PointerPhase::Begin(buttons),
        2 => PointerPhase::Drag(buttons),
        _ => PointerPhase::End,
    };
    crate::android::send_pointer(&session_id, phase, (x, y));
}

#[napi]
pub fn viewer_send_touch(session_id: String, kind: i32, x: f64, y: f64, dx: f64, dy: f64) {
    crate::android::send_touch(&session_id, kind, x, y, dx, dy);
}

#[allow(clippy::too_many_arguments)]
#[napi]
pub fn viewer_send_touch_frame(
    session_id: String,
    cancelled: bool,
    flags: u32,
    density: f64,
    count: u32,
    id0: i32,
    x0: f64,
    y0: f64,
    id1: i32,
    x1: f64,
    y1: f64,
    id2: i32,
    x2: f64,
    y2: f64,
) {
    crate::android::send_touch_frame(
        &session_id,
        cancelled,
        flags,
        density,
        [
            crate::touch_gesture::TouchContact {
                id: i64::from(id0),
                x: x0,
                y: y0,
            },
            crate::touch_gesture::TouchContact {
                id: i64::from(id1),
                x: x1,
                y: y1,
            },
            crate::touch_gesture::TouchContact {
                id: i64::from(id2),
                x: x2,
                y: y2,
            },
        ],
        u8::try_from(count.min(3)).unwrap_or(0),
    );
}

#[napi]
pub fn viewer_reset_touch(session_id: String) {
    crate::android::reset_touch_gestures(&session_id);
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
    let reply = move |result| {
        let payload = crate::android::format_nat_response(result);
        let status = on_done.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
        if status != Status::Ok {
            tracing::warn!(?status, "OHOS NAT callback unavailable");
        }
    };
    let runtime = match deskfleet_native::rtc::mobile_runtime() {
        Ok(runtime) => runtime,
        Err(error) => return reply(Err(error)),
    };
    let probe = runtime.spawn(async move { deskfleet_native::nat::test_nat(&server).await });
    runtime.spawn(async move {
        reply(match probe.await {
            Ok(result) => result.map_err(|error| error.to_string()),
            Err(error) => Err(error.to_string()),
        });
    });
}
