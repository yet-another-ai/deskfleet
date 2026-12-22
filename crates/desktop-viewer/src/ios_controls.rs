//! Per-window NSH TSX host for UIKit.

#![allow(unsafe_code)]

use std::ffi::{CStr, CString, c_char};
use std::sync::OnceLock;

use nsh_platform_ios::{AppView, SurfaceOptions};
use objc2::{MainThreadMarker, MainThreadOnly};
use objc2_foundation::NSRect;
use objc2_ui_kit::{UIColor, UIView, UIViewAutoresizing};

use crate::nsh_controls::ToolbarState;
use crate::nsh_tsx::{ControlsSlot, ui_sets};

type ActionCallback = extern "C" fn(u64, *const c_char);

fn ensure_ui_sets() {
    static INIT: OnceLock<()> = OnceLock::new();
    INIT.get_or_init(|| nsh_platform_ios::set_ui_sets(ui_sets()));
}

struct Controls {
    app: AppView,
    slot: ControlsSlot,
}

/// # Safety
/// Swift passes the live overlay wrapper and a valid NUL-terminated `session_id` on the main thread.
/// The returned owner must be destroyed there, before the wrapper is discarded.
#[unsafe(no_mangle)]
unsafe extern "C" fn deskfleet_ios_controls_create(
    wrapper: &UIView,
    session_id: *const c_char,
    identity: u64,
    callback: Option<ActionCallback>,
) -> *mut Controls {
    ensure_ui_sets();
    // SAFETY: Caller keeps `session_id` valid for this call when non-null.
    let session_id = unsafe { crate::android::cstr_arg(session_id) }
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let slot = ControlsSlot::for_session(session_id, ToolbarState::default(), move |action| {
        if let Some(callback) = callback
            && let Ok(json) = serde_json::to_string(&action)
            && let Ok(json) = CString::new(json)
        {
            callback(identity, json.as_ptr());
        }
    });
    let app = AppView::new(wrapper.mtm(), NSRect::ZERO, SurfaceOptions::default());
    app.set_error_handler(|message| tracing::error!(%message, "iOS remote desktop controls"));
    let hosted = app.view();
    hosted.setFrame(wrapper.bounds());
    hosted.setAutoresizingMask(
        UIViewAutoresizing::FlexibleWidth | UIViewAutoresizing::FlexibleHeight,
    );
    hosted.setOpaque(false);
    hosted.setBackgroundColor(Some(&UIColor::clearColor()));
    wrapper.addSubview(hosted);
    app.load(slot.bundle());
    Box::into_raw(Box::new(Controls { app, slot }))
}

/// # Safety
/// All operations borrow the live owner on the UIKit main thread. Swift keeps
/// the NUL-terminated state snapshot alive for this call.
#[unsafe(no_mangle)]
unsafe extern "C" fn deskfleet_ios_controls_update(controls: &Controls, json: *const c_char) {
    // SAFETY: The caller uses withCString for the entire call.
    let bytes = unsafe { CStr::from_ptr(json).to_bytes() };
    match serde_json::from_slice::<ToolbarState>(bytes) {
        Ok(mut input) => {
            input.mobile = true;
            controls.slot.update(input);
        }
        Err(error) => tracing::warn!(%error, "invalid iOS controls state"),
    }
}

/// # Safety
/// Swift borrows the live owner on the main thread.
#[unsafe(no_mangle)]
unsafe extern "C" fn deskfleet_ios_controls_owns_focus(controls: &Controls) -> bool {
    controls.slot.capturing()
}

/// # Safety
/// The main-thread wrapper transfers its owner back exactly once.
#[unsafe(no_mangle)]
unsafe extern "C" fn deskfleet_ios_controls_destroy(handle: *mut Controls) {
    debug_assert!(MainThreadMarker::new().is_some());
    // SAFETY: This consumes the Box returned by create.
    let controls = unsafe { Box::from_raw(handle) };
    controls.app.view().removeFromSuperview();
}
