//! Per-surface NSH controls binding for HarmonyOS NEXT (`nsh-platform-harmonyos`).

#![allow(unsafe_code)]

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use napi_derive_ohos::napi;
use napi_ohos::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_ohos::{Env, Error, Result, Status};
use nsh_platform_harmonyos::NshSurface;
use serde::Deserialize;

use crate::mobile_overlay::MobileOverlay;
use crate::nsh_controls::{ToolbarState, controls_root};

// Registers `nsh/base` UI sets and retains `nsh-platform-harmonyos`'s N-API exports
// inside the combined `libnsh_platform_harmonyos.so` library.
nsh_platform_harmonyos::app!();

#[derive(Deserialize)]
struct OhosControlsState {
    #[serde(flatten)]
    toolbar: ToolbarState,
    insets: [f32; 4],
}

struct ControlsHost {
    overlay: Arc<Mutex<MobileOverlay>>,
    alive: Arc<AtomicBool>,
}

static NEXT_HANDLE: AtomicI64 = AtomicI64::new(1);
static HOSTS: OnceLock<Mutex<HashMap<i64, ControlsHost>>> = OnceLock::new();

fn hosts() -> &'static Mutex<HashMap<i64, ControlsHost>> {
    HOSTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn overlay(handle: i64) -> Option<Arc<Mutex<MobileOverlay>>> {
    hosts()
        .lock()
        .ok()?
        .get(&handle)
        .map(|host| Arc::clone(&host.overlay))
}

#[napi]
pub fn viewer_attach_controls(
    env: Env,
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
    let input: OhosControlsState =
        serde_json::from_str(&state_json).map_err(|error| Error::from_reason(error.to_string()))?;
    let alive = Arc::new(AtomicBool::new(true));
    let callback_alive = Arc::clone(&alive);
    let (overlay, bridge) = MobileOverlay::attach(input.toolbar, input.insets, move |action| {
        if !callback_alive.load(Ordering::Acquire) {
            return;
        }
        let Ok(payload) = serde_json::to_string(&action) else {
            return;
        };
        let _ = on_action.call(payload, ThreadsafeFunctionCallMode::NonBlocking);
    });
    surface.load_root(env, controls_root(bridge))?;
    let handle = NEXT_HANDLE.fetch_add(1, Ordering::Relaxed);
    if let Ok(mut hosts) = hosts().lock()
        && let Some(previous) = hosts.insert(handle, ControlsHost { overlay, alive })
    {
        previous.alive.store(false, Ordering::Release);
    }
    Ok(handle)
}

#[napi]
pub fn viewer_update_controls(handle: i64, state_json: String) -> Result<()> {
    let input: OhosControlsState =
        serde_json::from_str(&state_json).map_err(|error| Error::from_reason(error.to_string()))?;
    if let Some(overlay) = overlay(handle) {
        overlay
            .lock()
            .expect("viewer layout lock")
            .update(input.toolbar, input.insets);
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
pub fn viewer_controls_hit(handle: i64, x: f64, y: f64, grip: bool) -> bool {
    overlay(handle).map_or(!grip, |overlay| {
        overlay
            .lock()
            .expect("viewer layout lock")
            .hit(x as f32, y as f32, grip)
    })
}

#[napi]
pub fn viewer_drag_toolbar(handle: i64, dx: f64, dy: f64) {
    if let Some(overlay) = overlay(handle) {
        overlay
            .lock()
            .expect("viewer layout lock")
            .drag(dx as f32, dy as f32);
    }
}

#[napi]
pub fn viewer_dismiss_panel(handle: i64) -> bool {
    overlay(handle)
        .is_some_and(|overlay| overlay.lock().expect("viewer layout lock").dismiss_panel())
}

#[napi]
pub fn viewer_controls_own_focus(handle: i64) -> bool {
    overlay(handle).is_none_or(|overlay| overlay.lock().expect("viewer layout lock").owns_focus())
}

#[napi]
pub fn viewer_control_effects(state_json: String, action_json: String) -> Result<String> {
    deskfleet_viewer_controls::effects_json(&state_json, &action_json)
        .map_err(|error| Error::from_reason(error.to_string()))
}
