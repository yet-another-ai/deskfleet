//! Per-view NSH TSX root binding for Android.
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

use crate::nsh_controls::ToolbarState;
use crate::nsh_tsx::{ControlsSlot, ui_sets};

fn ensure_ui_sets() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| nsh_android_platform::set_ui_sets(ui_sets()));
}

struct ControlsHost {
    slot: Arc<ControlsSlot>,
    alive: Arc<AtomicBool>,
}

// NshView sets ndk-context during construction. Audio negotiation can finish
// before the first Activity finishes building its overlay.
pub(crate) static ANDROID_CONTEXT_READY: AtomicBool = AtomicBool::new(false);

static HOSTS: OnceLock<Mutex<HashMap<jlong, ControlsHost>>> = OnceLock::new();

fn hosts() -> &'static Mutex<HashMap<jlong, ControlsHost>> {
    HOSTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn slot_for(handle: jlong) -> Option<Arc<ControlsSlot>> {
    hosts()
        .lock()
        .ok()?
        .get(&handle)
        .map(|host| Arc::clone(&host.slot))
}

/// Installs the bridge before NshView.runRustApp starts this view's engine.
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeAttachControls<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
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
            let session_id = session_id.to_string();
            let mut initial = match serde_json::from_str::<ToolbarState>(&state_json.to_string()) {
                Ok(state) => state,
                Err(error) => {
                    env.throw_new(
                        jni_str!("java/lang/IllegalArgumentException"),
                        JNIString::from(error.to_string()),
                    )?;
                    return Ok(0);
                }
            };
            initial.mobile = true;
            let vm = env.get_java_vm()?;
            let callback = env.new_global_ref(callback)?;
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
                },
            ));
            if let Ok(mut hosts) = hosts().lock()
                && let Some(previous) = hosts.insert(handle, ControlsHost { slot, alive })
            {
                previous.alive.store(false, Ordering::Release);
            }
            Ok(handle)
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

/// NshView's standard entry, loading the per-handle TSX controls bundle.
#[unsafe(no_mangle)]
pub extern "system" fn Java_com_longbridge_nsh_Native_runRust<'local>(
    mut unowned_env: EnvUnowned<'local>,
    class: JClass<'local>,
    handle: jlong,
) {
    if let Some(slot) = slot_for(handle) {
        ensure_ui_sets();
        let source = slot.source();
        unowned_env
            .with_env(|env| -> Result<(), jni::errors::Error> {
                let code = env.byte_array_from_slice(source.as_bytes())?;
                let null_str = JObject::null();
                env.call_static_method(
                    &class,
                    jni_str!("load"),
                    jni_sig!(
                        "(J[BZLjava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V"
                    ),
                    &[
                        JValue::Long(handle),
                        JValue::Object(code.as_ref()),
                        JValue::Bool(false),
                        JValue::Object(&null_str),
                        JValue::Object(&null_str),
                        JValue::Object(&null_str),
                        JValue::Object(&null_str),
                    ],
                )?;
                Ok(())
            })
            .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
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
            let mut next = match serde_json::from_str::<ToolbarState>(&state_json.to_string()) {
                Ok(state) => state,
                Err(error) => {
                    env.throw_new(
                        jni_str!("java/lang/IllegalArgumentException"),
                        JNIString::from(error.to_string()),
                    )?;
                    return Ok(());
                }
            };
            next.mobile = true;
            if let Some(slot) = slot_for(handle) {
                slot.update(next);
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

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeControlsHit<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
    x: jfloat,
    y: jfloat,
) -> jboolean {
    slot_for(handle).is_none_or(|slot| slot.hits(x, y))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeControlsOwnFocus<
    'local,
>(
    _env: EnvUnowned<'local>,
    _class: JClass<'local>,
    handle: jlong,
) -> jboolean {
    slot_for(handle).is_none_or(|slot| slot.capturing())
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
