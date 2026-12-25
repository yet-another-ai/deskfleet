//! Per-surface NSH TSX controls binding for HarmonyOS NEXT (`nsh-platform-harmonyos`).

#![allow(unsafe_code)]

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi_derive_ohos::napi;
use napi_ohos::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_ohos::{Env, Error, Result, Status};
use nsh_platform_harmonyos::NshSurface;

use crate::nsh_controls::ToolbarState;
use crate::nsh_tsx::ControlsSlot;

// Registers `nsh/base` + `deskfleet/viewer` UI sets and retains `nsh-platform-harmonyos`'s
// N-API exports inside the combined `libnsh_platform_harmonyos.so` library.
nsh_platform_harmonyos::app!(sets = [crate::nsh_tsx::viewer_registry]);

struct ControlsHost {
    slot: Arc<ControlsSlot>,
    alive: Arc<AtomicBool>,
}

static NEXT_HANDLE: AtomicI64 = AtomicI64::new(1);
static HOSTS: OnceLock<Mutex<HashMap<i64, ControlsHost>>> = OnceLock::new();

fn hosts() -> &'static Mutex<HashMap<i64, ControlsHost>> {
    HOSTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn slot_for(handle: i64) -> Option<Arc<ControlsSlot>> {
    hosts()
        .lock()
        .ok()?
        .get(&handle)
        .map(|host| Arc::clone(&host.slot))
}

#[napi]
pub fn viewer_attach_controls(
    env: Env,
    session_id: String,
    surface: &NshSurface,
    state_json: String,
    #[napi(ts_arg_type = "(actionJson: string) => void")] on_action: ThreadsafeFunction<
        String,
        (),
        String,
        Status,
        false,
    >,
) -> Result<i64> {
    let mut initial: ToolbarState =
        serde_json::from_str(&state_json).map_err(|error| Error::from_reason(error.to_string()))?;
    initial.mobile = true;
    let alive = Arc::new(AtomicBool::new(true));
    let callback_alive = Arc::clone(&alive);
    let slot = Arc::new(ControlsSlot::for_session(
        Some(session_id),
        initial,
        move |action| {
            if !callback_alive.load(Ordering::Acquire) {
                return;
            }
            let Ok(payload) = serde_json::to_string(&action) else {
                return;
            };
            let _ = on_action.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
        },
    ));
    surface.load_source(env, slot.source(), None)?;
    let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut hosts) = hosts().lock()
        && let Some(previous) = hosts.insert(handle, ControlsHost { slot, alive })
    {
        previous.alive.store(false, Ordering::Release);
    }
    Ok(handle)
}

#[napi]
pub fn viewer_update_controls(handle: i64, state_json: String) -> Result<()> {
    let mut next: ToolbarState =
        serde_json::from_str(&state_json).map_err(|error| Error::from_reason(error.to_string()))?;
    next.mobile = true;
    if let Some(slot) = slot_for(handle) {
        slot.update(next);
    }
    Ok(())
}

#[napi]
pub fn viewer_detach_controls(handle: i64) {
    if let Ok(mut hosts) = hosts().lock()
        && let Some(host) = hosts.remove(&handle)
    {
        host.alive.store(false, Ordering::Release);
    }
}

#[napi]
pub fn viewer_controls_hit(handle: i64, x: f64, y: f64) -> bool {
    slot_for(handle).is_none_or(|slot| slot.hits(x as f32, y as f32))
}

#[napi]
pub fn viewer_controls_own_focus(handle: i64) -> bool {
    slot_for(handle).is_none_or(|slot| slot.capturing())
}

#[napi]
pub fn viewer_control_effects(state_json: String, action_json: String) -> Result<String> {
    deskfleet_viewer_controls::effects_json(&state_json, &action_json)
        .map_err(|error| Error::from_reason(error.to_string()))
}
