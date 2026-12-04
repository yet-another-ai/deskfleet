//! Per-view NSH root binding. The Android activity retains platform input and video ownership.
//!
//! SAFETY: Exported JNI names/signatures match DeskFleetBridge and NSH Native declarations.
//! NshView owns each native handle; Android detaches its bridge before destroying that view.

#![allow(unsafe_code)]

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use jni::objects::{JClass, JObject, JString, JValue};
use jni::strings::JNIString;
use jni::sys::{jboolean, jfloat, jlong};
use jni::{EnvUnowned, jni_sig, jni_str};
use serde::Deserialize;

use crate::mobile_overlay::MobileOverlay;
use crate::nsh_controls::{ControlsBridge, ToolbarState, controls_root};

#[derive(Deserialize)]
struct AndroidControlsState {
    #[serde(flatten)]
    toolbar: ToolbarState,
    insets: [f32; 4],
}

struct ControlsHost {
    overlay: Arc<Mutex<MobileOverlay>>,
    bridge: ControlsBridge,
    alive: Arc<AtomicBool>,
}

// NshView sets ndk-context during construction. Audio negotiation can finish
// before the first Activity finishes building its overlay.
pub(crate) static ANDROID_CONTEXT_READY: AtomicBool = AtomicBool::new(false);

static HOSTS: OnceLock<Mutex<HashMap<jlong, ControlsHost>>> = OnceLock::new();

fn hosts() -> &'static Mutex<HashMap<jlong, ControlsHost>> {
    HOSTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Installs the bridge before NshView.runRustApp starts this view's engine.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeAttachControls<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    view: JObject<'local>,
    callback: JObject<'local>,
    state_json: JString<'local>,
) -> jlong {
    ANDROID_CONTEXT_READY.store(true, Ordering::Release);
    unowned_env
        .with_env(|env| -> Result<jlong, jni::errors::Error> {
            let handle = env
                .get_field(&view, jni_str!("handle"), jni_sig!("J"))?
                .j()?;
            let input = match serde_json::from_str::<AndroidControlsState>(&state_json.to_string())
            {
                Ok(state) => state,
                Err(error) => {
                    env.throw_new(
                        jni_str!("java/lang/IllegalArgumentException"),
                        JNIString::from(error.to_string()),
                    )?;
                    return Ok(0);
                }
            };
            let vm = env.get_java_vm()?;
            let callback = env.new_global_ref(callback)?;
            let alive = Arc::new(AtomicBool::new(true));
            let callback_alive = Arc::clone(&alive);
            let (overlay, bridge) =
                MobileOverlay::attach(input.toolbar, input.insets, move |action| {
                    if !callback_alive.load(Ordering::Acquire) {
                        return;
                    }
                    let Ok(payload) = serde_json::to_string(&action) else {
                        return;
                    };
                    if let Err(error) =
                        vm.attach_current_thread(|env| -> Result<(), jni::errors::Error> {
                            let value = JString::from_str(env, &payload)?;
                            env.call_method(
                                &callback,
                                jni_str!("onControlsAction"),
                                jni_sig!("(Ljava/lang/String;)V"),
                                &[JValue::Object(value.as_ref())],
                            )?;
                            Ok(())
                        })
                    {
                        tracing::error!(%error, "Android viewer controls callback failed");
                    }
                });
            if let Ok(mut hosts) = hosts().lock()
                && let Some(previous) = hosts.insert(
                    handle,
                    ControlsHost {
                        overlay,
                        bridge,
                        alive,
                    },
                )
            {
                previous.alive.store(false, Ordering::Release);
            }
            Ok(handle)
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

/// NshView's standard Rust entry, with the bridge for its own native handle.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_longbridge_nsh_Native_runRust<'local>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
) {
    let bridge = hosts()
        .lock()
        .ok()
        .and_then(|hosts| hosts.get(&handle).map(|host| host.bridge.clone()));
    if let Some(bridge) = bridge {
        nsh_android_platform::run_root(handle, controls_root(bridge));
    } else {
        tracing::error!(handle, "Android viewer controls started without a bridge");
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeUpdateControls<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    state_json: JString<'local>,
) {
    unowned_env
        .with_env(|env| -> Result<(), jni::errors::Error> {
            let input = match serde_json::from_str::<AndroidControlsState>(&state_json.to_string())
            {
                Ok(state) => state,
                Err(error) => {
                    env.throw_new(
                        jni_str!("java/lang/IllegalArgumentException"),
                        JNIString::from(error.to_string()),
                    )?;
                    return Ok(());
                }
            };
            if let Some(overlay) = overlay(handle) {
                overlay
                    .lock()
                    .expect("viewer layout lock")
                    .update(input.toolbar, input.insets);
            }
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeDetachControls<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
) {
    if let Ok(mut hosts) = hosts().lock()
        && let Some(host) = hosts.remove(&handle)
    {
        host.alive.store(false, Ordering::Release);
    }
}

fn overlay(handle: jlong) -> Option<Arc<Mutex<MobileOverlay>>> {
    hosts()
        .lock()
        .ok()?
        .get(&handle)
        .map(|host| Arc::clone(&host.overlay))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeControlsHit<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    x: jfloat,
    y: jfloat,
    grip: jboolean,
) -> jboolean {
    overlay(handle).map_or(!grip, |overlay| {
        overlay.lock().expect("viewer layout lock").hit(x, y, grip)
    })
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeDragToolbar<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    dx: jfloat,
    dy: jfloat,
) {
    if let Some(overlay) = overlay(handle) {
        overlay.lock().expect("viewer layout lock").drag(dx, dy);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeDismissPanel<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
) -> jboolean {
    overlay(handle)
        .is_some_and(|overlay| overlay.lock().expect("viewer layout lock").dismiss_panel())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeControlsOwnFocus<
    'local,
>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
) -> jboolean {
    overlay(handle).is_none_or(|overlay| overlay.lock().expect("viewer layout lock").owns_focus())
}

/// Called synchronously on the Activity thread, after queued NSH callbacks and
/// any intervening permission, focus or peer changes.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeControlEffects<
    'local,
>(
    mut env: EnvUnowned<'local>,
    _class: JClass<'local>,
    state: JString<'local>,
    action: JString<'local>,
) -> jni::sys::jstring {
    env.with_env(|env| -> Result<_, jni::errors::Error> {
        match deskfleet_viewer_controls::effects_json(&state.to_string(), &action.to_string()) {
            Ok(json) => Ok(JString::from_str(env, json)?.into_raw()),
            Err(error) => {
                env.throw_new(
                    jni_str!("java/lang/IllegalArgumentException"),
                    JNIString::from(error.to_string()),
                )?;
                Ok(std::ptr::null_mut())
            }
        }
    })
    .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}
