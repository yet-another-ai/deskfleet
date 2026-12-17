//! macOS Accessibility-based text-input focus detection.

#![allow(unsafe_code)]

use std::collections::HashSet;
use std::ffi::c_void;
use std::ptr::{NonNull, null};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use dispatch2::DispatchQueue;
use objc2::{
    MainThreadMarker, class, msg_send,
    rc::{Retained, autoreleasepool},
    runtime::AnyObject,
};
use objc2_core_foundation::{CFBoolean, CFRetained, CFString, CFType, CGPoint, CGRect, CGSize};

use crate::focus::{
    FocusSample, MacOsElementInfo, SelfFocusDispatcher, TextInputFocus, classify_macos_element,
};

type AXUIElementRef = *const c_void;
type AXError = i32;

const K_AX_ERROR_SUCCESS: AXError = 0;
const K_AX_ERROR_ATTRIBUTE_UNSUPPORTED: AXError = -25205;
const K_AX_ERROR_API_DISABLED: AXError = -25211;
const K_AX_ERROR_NO_VALUE: AXError = -25212;
const K_AX_VALUE_CGPOINT_TYPE: u32 = 1;
const K_AX_VALUE_CGSIZE_TYPE: u32 = 2;
const MESSAGING_TIMEOUT_SECS: f32 = 0.05;
const MAX_NUDGED_PIDS: usize = 256;

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut i32) -> AXError;
    fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, timeout_in_seconds: f32) -> AXError;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: *const c_void,
        value: *mut *const c_void,
    ) -> AXError;
    fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: *const c_void,
        value: *const c_void,
    ) -> AXError;
    fn AXUIElementIsAttributeSettable(
        element: AXUIElementRef,
        attribute: *const c_void,
        settable: *mut bool,
    ) -> AXError;
    fn AXValueGetValue(value: *const c_void, value_type: u32, value_ptr: *mut c_void) -> bool;
}

enum ExternalFocus {
    Focused(CFRetained<CFType>),
    Empty,
    Unavailable,
    SelfProcess(i32),
}

pub(super) struct MacOsFocusMonitor {
    system_wide: Option<CFRetained<CFType>>,
    nudged_pids: HashSet<i32>,
    last_focused_rect: Option<CGRect>,
    self_probe: SelfFocusDispatcher<CGRect>,
    self_nudged: Arc<AtomicBool>,
}

impl MacOsFocusMonitor {
    pub(super) fn new() -> Self {
        // SAFETY: `AXUIElementCreateSystemWide` returns a +1 retained CF object (or null).
        let system_wide = unsafe { wrap_ax_element(AXUIElementCreateSystemWide()) };
        Self {
            system_wide,
            nudged_pids: HashSet::new(),
            last_focused_rect: None,
            self_probe: SelfFocusDispatcher::new(),
            self_nudged: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(super) fn contains_point(&self, point: CGPoint) -> Option<bool> {
        let rect = self.last_focused_rect?;
        if rect.size.width <= 0.0 || rect.size.height <= 0.0 {
            return None;
        }
        Some(
            point.x >= rect.origin.x
                && point.x <= rect.origin.x + rect.size.width
                && point.y >= rect.origin.y
                && point.y <= rect.origin.y + rect.size.height,
        )
    }

    pub(super) fn poll(&mut self) -> Option<TextInputFocus> {
        let self_pid = current_pid();
        let front_pid = frontmost_application_pid();
        if let Some(self_pid) = self_pid
            && front_pid == Some(self_pid)
        {
            return self.poll_self(self_pid);
        }

        self.self_probe.enter_external();
        match self.copy_focused_element_external(front_pid, self_pid) {
            ExternalFocus::Focused(element) => {
                let sample = sample_focused_element(&element);
                self.last_focused_rect = sample.rect;
                sample.focus
            }
            ExternalFocus::Empty => {
                self.last_focused_rect = None;
                Some(TextInputFocus::default())
            }
            ExternalFocus::Unavailable => {
                self.last_focused_rect = None;
                None
            }
            ExternalFocus::SelfProcess(pid) => self.poll_self(pid),
        }
    }

    fn poll_self(&mut self, self_pid: i32) -> Option<TextInputFocus> {
        // HIServices short-circuits AX calls targeting the current PID into direct
        // in-process AppKit/Electron `NSAccessibility` callbacks. Those must run on
        // the main thread (`CrBrowserMain`), never on the `desktop-input` worker.
        if MainThreadMarker::new().is_some() {
            let sample = sample_self_focus_on_main_thread(self_pid, &self.self_nudged);
            self.last_focused_rect = sample.rect;
            return sample.focus;
        }

        let self_nudged = Arc::clone(&self.self_nudged);
        match self.self_probe.poll_self(
            |job| DispatchQueue::main().exec_async(move || job()),
            move || sample_self_focus_on_main_thread(self_pid, &self_nudged),
        ) {
            Some(sample) => {
                self.last_focused_rect = sample.rect;
                sample.focus
            }
            None => {
                self.last_focused_rect = None;
                None
            }
        }
    }

    fn copy_focused_element_external(
        &mut self,
        front_pid: Option<i32>,
        self_pid: Option<i32>,
    ) -> ExternalFocus {
        let app_element = front_pid.and_then(|pid| {
            // SAFETY: `AXUIElementCreateApplication` returns a +1 retained CF object (or null).
            unsafe { wrap_ax_element(AXUIElementCreateApplication(pid)) }
        });
        let mut needs_nudge = false;
        let mut nudged_manual = false;
        if let (Some(pid), Some(app)) = (front_pid, &app_element)
            && !self.nudged_pids.contains(&pid)
        {
            needs_nudge = true;
            if self.nudged_pids.len() >= MAX_NUDGED_PIDS {
                self.nudged_pids.clear();
            }
            let app_ptr = as_ax_ptr(app);
            if copy_bool_attribute(app_ptr, "AXManualAccessibility") == Some(false) {
                set_bool_attribute(app_ptr, "AXManualAccessibility", true);
                nudged_manual = true;
                self.nudged_pids.insert(pid);
            }
        }

        let result = self.query_focused_element(app_element.as_ref());
        // Guard against a window-switch race where DeskFleet became frontmost between
        // `frontmost_application_pid()` and the system-wide AX query.
        if let Ok(Some(element)) = &result
            && let Some(self_pid) = self_pid
            && element_pid(as_ax_ptr(element)) == Some(self_pid)
        {
            return ExternalFocus::SelfProcess(self_pid);
        }
        if needs_nudge
            && !nudged_manual
            && let Ok(focused) = &result
        {
            self.maybe_nudge_enhanced_ui(front_pid, app_element.as_ref(), focused.as_ref());
        }
        match result {
            Ok(Some(element)) => ExternalFocus::Focused(element),
            Ok(None) => ExternalFocus::Empty,
            Err(()) => ExternalFocus::Unavailable,
        }
    }

    fn query_focused_element(
        &self,
        app_element: Option<&CFRetained<CFType>>,
    ) -> std::result::Result<Option<CFRetained<CFType>>, ()> {
        if let Some(system_wide) = &self.system_wide {
            match copy_attribute(as_ax_ptr(system_wide), "AXFocusedUIElement") {
                Ok(element) => return Ok(Some(element)),
                Err(K_AX_ERROR_API_DISABLED) => return Err(()),
                Err(_) => {}
            }
        }
        // Headless daemons without an NSApplication receive `kAXErrorCannotComplete`
        // from the system-wide element; fall back to the frontmost application.
        let app = app_element.ok_or(())?;
        match copy_attribute(as_ax_ptr(app), "AXFocusedUIElement") {
            Ok(element) => Ok(Some(element)),
            Err(K_AX_ERROR_NO_VALUE | K_AX_ERROR_ATTRIBUTE_UNSUPPORTED) => Ok(None),
            Err(_) => Err(()),
        }
    }

    fn maybe_nudge_enhanced_ui(
        &mut self,
        pid: Option<i32>,
        app_element: Option<&CFRetained<CFType>>,
        focused: Option<&CFRetained<CFType>>,
    ) {
        let (Some(pid), Some(app)) = (pid, app_element) else {
            return;
        };
        let hidden_tree = match focused {
            None => true,
            Some(element) => matches!(
                copy_string_attribute(as_ax_ptr(element), "AXRole").as_deref(),
                Some("AXWindow")
            ),
        };
        if hidden_tree {
            let app_ptr = as_ax_ptr(app);
            if copy_bool_attribute(app_ptr, "AXEnhancedUserInterface") == Some(false) {
                set_bool_attribute(app_ptr, "AXEnhancedUserInterface", true);
            }
        }
        self.nudged_pids.insert(pid);
    }
}

fn sample_self_focus_on_main_thread(
    self_pid: i32,
    self_nudged: &AtomicBool,
) -> FocusSample<CGRect> {
    autoreleasepool(|_| {
        // Query `AXUIElementCreateApplication(self_pid)` directly on the main thread
        // rather than `AXUIElementCreateSystemWide()` so HIServices uses in-process
        // AppKit dispatch instead of a Mach IPC round-trip back to this same thread.
        // SAFETY: `AXUIElementCreateApplication` returns a +1 retained CF object (or null).
        let Some(app_element) =
            (unsafe { wrap_ax_element(AXUIElementCreateApplication(self_pid)) })
        else {
            return FocusSample {
                focus: None,
                rect: None,
            };
        };
        let app_ptr = as_ax_ptr(&app_element);

        let mut needs_nudge = false;
        let mut nudged_manual = false;
        if !self_nudged.load(Ordering::Acquire) {
            needs_nudge = true;
            if copy_bool_attribute(app_ptr, "AXManualAccessibility") == Some(false) {
                set_bool_attribute(app_ptr, "AXManualAccessibility", true);
                nudged_manual = true;
                self_nudged.store(true, Ordering::Release);
            }
        }

        let focused = match copy_attribute(app_ptr, "AXFocusedUIElement") {
            Ok(element) => Some(element),
            Err(K_AX_ERROR_NO_VALUE | K_AX_ERROR_ATTRIBUTE_UNSUPPORTED) => None,
            Err(_) => {
                return FocusSample {
                    focus: None,
                    rect: None,
                };
            }
        };

        if needs_nudge && !nudged_manual {
            let hidden_tree = match &focused {
                None => true,
                Some(element) => matches!(
                    copy_string_attribute(as_ax_ptr(element), "AXRole").as_deref(),
                    Some("AXWindow")
                ),
            };
            if hidden_tree && copy_bool_attribute(app_ptr, "AXEnhancedUserInterface") == Some(false)
            {
                set_bool_attribute(app_ptr, "AXEnhancedUserInterface", true);
            }
            self_nudged.store(true, Ordering::Release);
        }

        match focused {
            Some(element) => sample_focused_element(&element),
            None => FocusSample {
                focus: Some(TextInputFocus::default()),
                rect: None,
            },
        }
    })
}

fn sample_focused_element(focused: &CFRetained<CFType>) -> FocusSample<CGRect> {
    let focused_ptr = as_ax_ptr(focused);
    // SAFETY: `focused_ptr` is a valid AXUIElementRef owned by `focused`.
    unsafe {
        let _ = AXUIElementSetMessagingTimeout(focused_ptr, MESSAGING_TIMEOUT_SECS);
    }
    let role = copy_string_attribute(focused_ptr, "AXRole");
    let subrole = copy_string_attribute(focused_ptr, "AXSubrole");
    let enabled = copy_bool_attribute(focused_ptr, "AXEnabled");
    let value_settable = is_attribute_settable(focused_ptr, "AXValue");
    let editable = copy_bool_attribute(focused_ptr, "AXEditable");
    let has_insertion_point = copy_attribute(focused_ptr, "AXInsertionPointLineNumber").is_ok();
    let focus = classify_macos_element(MacOsElementInfo {
        role: role.as_deref(),
        subrole: subrole.as_deref(),
        enabled,
        value_settable,
        editable,
        has_insertion_point,
    });
    let rect = focus
        .focused
        .then(|| copy_element_rect(focused_ptr))
        .flatten();
    tracing::trace!(
        ?role,
        ?subrole,
        ?enabled,
        ?value_settable,
        ?editable,
        has_insertion_point,
        ?focus,
        "macOS AX focus sample"
    );
    FocusSample {
        focus: Some(focus),
        rect,
    }
}

fn current_pid() -> Option<i32> {
    i32::try_from(std::process::id())
        .ok()
        .filter(|&pid| pid > 0)
}

fn element_pid(element: AXUIElementRef) -> Option<i32> {
    let mut pid: i32 = 0;
    // SAFETY: `element` is a valid AXUIElementRef and `pid` is an initialized writable i32.
    let status = unsafe { AXUIElementGetPid(element, &mut pid) };
    (status == K_AX_ERROR_SUCCESS && pid > 0).then_some(pid)
}

fn as_ax_ptr(element: &CFRetained<CFType>) -> AXUIElementRef {
    CFRetained::as_ptr(element).as_ptr().cast::<c_void>()
}

/// # Safety
/// `raw` must be null or a +1 retained `AXUIElementRef`.
unsafe fn wrap_ax_element(raw: AXUIElementRef) -> Option<CFRetained<CFType>> {
    if !raw.is_null() {
        // SAFETY: `raw` is a valid non-null AXUIElementRef.
        let _ = unsafe { AXUIElementSetMessagingTimeout(raw, MESSAGING_TIMEOUT_SECS) };
    }
    NonNull::new(raw.cast_mut().cast::<CFType>()).map(|ptr| {
        // SAFETY: Caller guarantees +1 ownership of `raw`.
        unsafe { CFRetained::from_raw(ptr) }
    })
}

fn frontmost_application_pid() -> Option<i32> {
    autoreleasepool(|_| {
        // SAFETY: `NSWorkspace.sharedWorkspace`, `frontmostApplication`, and
        // `processIdentifier` are standard AppKit queries safe from worker threads.
        unsafe {
            let workspace: Option<Retained<AnyObject>> =
                msg_send![class!(NSWorkspace), sharedWorkspace];
            let workspace = workspace?;
            let app: Option<Retained<AnyObject>> = msg_send![&workspace, frontmostApplication];
            let app = app?;
            let pid: i32 = msg_send![&app, processIdentifier];
            (pid > 0).then_some(pid)
        }
    })
}

fn set_bool_attribute(element: AXUIElementRef, attribute: &'static str, value: bool) {
    let attr = CFString::from_static_str(attribute);
    let cf_bool = CFBoolean::new(value);
    let attr_ptr = std::ptr::from_ref(&*attr).cast::<c_void>();
    let value_ptr = std::ptr::from_ref(cf_bool).cast::<c_void>();
    // SAFETY: `element`, `attr`, and `cf_bool` are valid CF object pointers.
    unsafe {
        let _ = AXUIElementSetAttributeValue(element, attr_ptr, value_ptr);
    }
}

fn copy_attribute(
    element: AXUIElementRef,
    attribute: &'static str,
) -> std::result::Result<CFRetained<CFType>, AXError> {
    let attr = CFString::from_static_str(attribute);
    let mut raw: *const c_void = null();
    let attr_ptr = std::ptr::from_ref(&*attr).cast::<c_void>();
    // SAFETY: `element` and `attr` are valid CF object pointers, and `raw` receives a +1 CF object on success.
    let status = unsafe { AXUIElementCopyAttributeValue(element, attr_ptr, &mut raw) };
    if status != K_AX_ERROR_SUCCESS {
        return Err(status);
    }
    let Some(ptr) = NonNull::new(raw.cast_mut().cast::<CFType>()) else {
        return Err(K_AX_ERROR_NO_VALUE);
    };
    // SAFETY: `AXUIElementCopyAttributeValue` follows CoreFoundation Create/Copy ownership rules.
    Ok(unsafe { CFRetained::from_raw(ptr) })
}

fn copy_string_attribute(element: AXUIElementRef, attribute: &'static str) -> Option<String> {
    let value = copy_attribute(element, attribute).ok()?;
    Some(value.downcast::<CFString>().ok()?.to_string())
}

fn copy_bool_attribute(element: AXUIElementRef, attribute: &'static str) -> Option<bool> {
    let value = copy_attribute(element, attribute).ok()?;
    Some(value.downcast::<CFBoolean>().ok()?.as_bool())
}

fn is_attribute_settable(element: AXUIElementRef, attribute: &'static str) -> Option<bool> {
    let attr = CFString::from_static_str(attribute);
    let mut settable = false;
    let attr_ptr = std::ptr::from_ref(&*attr).cast::<c_void>();
    // SAFETY: `element` and `attr` are valid CF pointers; `settable` is an initialized writable bool.
    let status = unsafe { AXUIElementIsAttributeSettable(element, attr_ptr, &mut settable) };
    (status == K_AX_ERROR_SUCCESS).then_some(settable)
}

fn copy_element_rect(element: AXUIElementRef) -> Option<CGRect> {
    let pos_val = copy_attribute(element, "AXPosition").ok()?;
    let size_val = copy_attribute(element, "AXSize").ok()?;
    let mut origin = CGPoint::ZERO;
    let mut size = CGSize::ZERO;
    // SAFETY: `pos_val`/`size_val` are retained AXValue objects and `origin`/`size` match the requested AXValueType.
    let ok = unsafe {
        AXValueGetValue(
            as_ax_ptr(&pos_val),
            K_AX_VALUE_CGPOINT_TYPE,
            std::ptr::from_mut(&mut origin).cast::<c_void>(),
        ) && AXValueGetValue(
            as_ax_ptr(&size_val),
            K_AX_VALUE_CGSIZE_TYPE,
            std::ptr::from_mut(&mut size).cast::<c_void>(),
        )
    };
    ok.then_some(CGRect { origin, size })
}
