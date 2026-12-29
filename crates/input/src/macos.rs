//! Quartz input injection in the logged-in macOS session.
//!
//! CGDisplayBounds and CGEvent use logical desktop coordinates, independently
//! of the capture stream's Retina pixel dimensions. The daemon requests
//! Accessibility consent at startup; remote connections only check that access.
//! Remote control and input events also declare remote user activity through
//! IOKit Power Management so `UserIsActive` transitions to active for display
//! wake and lock-screen authentication—unless the MacBook lid is closed with
//! no external display and macOS clamshell sleep is active, where declaring
//! activity would wake the built-in display into a sleep/wake disconnect loop
//! (matching `deskfleet-capture`'s closed-lid wake guard).

use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use objc2_core_foundation::{CFBoolean, CFDictionary, CFRetained, CFString, CGPoint, CGRect};
use objc2_core_graphics::{
    CGDisplayBounds, CGDisplayIsBuiltin, CGDisplayIsOnline, CGEvent, CGEventField, CGEventFlags,
    CGEventSource, CGEventSourceStateID, CGEventTapLocation, CGEventType, CGGetOnlineDisplayList,
    CGMomentumScrollPhase, CGMouseButton, CGPreflightPostEventAccess, CGScrollEventUnit,
    CGScrollPhase,
};
use objc2_io_kit::{
    IOObjectRelease, IOPMAssertionDeclareUserActivity, IOPMAssertionID, IOPMUserActiveType,
    IORegistryEntryCreateCFProperty, IOReturn, IOServiceGetMatchingService, IOServiceMatching,
    kIOMainPortDefault, kIOPMNullAssertionID, kIOReturnSuccess,
};

use crate::{InputError, Result};

use crate::macos_keys as keys;

/// Minimum interval between IOKit remote user-activity declarations while input
/// is arriving. Short enough to recover well inside `loginwindow`'s 5-second
/// unlock activity wait without spamming `powerd` on high-rate pointer motion.
const USER_ACTIVITY_INTERVAL: Duration = Duration::from_secs(2);

/// Minimum interval between closed-lid clamshell probes while input is arriving.
/// Shorter than `USER_ACTIVITY_INTERVAL` so opening the lid can declare activity
/// for display wake / lock-screen unlock without waiting out a full declare
/// throttle started by a skipped probe.
const CLOSED_LID_PROBE_INTERVAL: Duration = Duration::from_millis(500);

/// Idle gap after which a continuous macOS scroll gesture closes with `Ended`.
const SCROLL_END_TIMEOUT: Duration = Duration::from_millis(150);

/// Assertion name reported to IOKit Power Management (`<= 128` characters).
const USER_ACTIVITY_NAME: &str = "DeskFleet remote desktop input";

/// Process-wide assertion ID passed back to `IOPMAssertionDeclareUserActivity`
/// so repeated calls and reconnected control sessions refresh one `UserIsActive`
/// assertion in `powerd` rather than accumulating entries.
static SHARED_ACTIVITY_ASSERTION: AtomicU32 = AtomicU32::new(kIOPMNullAssertionID);

pub(super) struct PlatformInput {
    display_id: u32,
    source: CFRetained<CGEventSource>,
    position: CGPoint,
    buttons: [bool; 5],
    modifiers: [bool; 9],
    caps_lock: bool,
    scroll_remainder: [f64; 2],
    scroll_gesture: ScrollGesture,
    clicks: [Option<Click>; 5],
    clipboard: crate::macos_clipboard::MacOsClipboard,
    focus: crate::focus::FocusProbe<CGRect>,
    _observers: crate::background_poll::ObserverRuntime,
    user_activity: UserActivity,
}

/// Tracks continuous pixel-scroll phase transitions (`Began` -> `Changed` -> `Ended`)
/// so AppKit/SwiftUI `NSScrollView` containers (such as System Settings) recognize
/// synthetic Quartz pixel scroll events.
#[derive(Default)]
struct ScrollGesture {
    last_event: Option<Instant>,
}

impl ScrollGesture {
    fn begin_or_continue(&mut self, now: Instant) -> bool {
        let began = self.last_event.is_none();
        self.last_event = Some(now);
        began
    }

    fn take_expired(&mut self, now: Instant) -> bool {
        if self
            .last_event
            .is_some_and(|last| now.saturating_duration_since(last) >= SCROLL_END_TIMEOUT)
        {
            self.last_event = None;
            true
        } else {
            false
        }
    }

    fn take_active(&mut self) -> bool {
        self.last_event.take().is_some()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct ClamshellPowerState {
    lid_closed: bool,
    clamshell_causes_sleep: bool,
    sleep_disabled: bool,
}

/// Whether declaring remote user activity is safe for the current lid/display
/// topology. Matches capture's closed-lid guard: skip wake when the lid is
/// closed, clamshell sleep is enforced, sleep is not disabled, and no external
/// display is online.
const fn should_declare_user_activity(
    has_external_online_display: bool,
    clamshell: ClamshellPowerState,
) -> bool {
    if has_external_online_display {
        return true;
    }
    !(clamshell.lid_closed && clamshell.clamshell_causes_sleep && !clamshell.sleep_disabled)
}

#[allow(unsafe_code)]
fn has_external_online_display() -> bool {
    let mut count = 0u32;
    // SAFETY: Passing a null display buffer queries the online display count.
    let status = unsafe { CGGetOnlineDisplayList(0, std::ptr::null_mut(), &raw mut count) };
    if status != objc2_core_graphics::CGError::Success || count == 0 {
        return false;
    }
    let mut ids = vec![0u32; count as usize];
    let mut actual = 0u32;
    // SAFETY: `ids` has capacity for `count` display IDs and `actual` is a valid out pointer.
    let status = unsafe { CGGetOnlineDisplayList(count, ids.as_mut_ptr(), &raw mut actual) };
    if status != objc2_core_graphics::CGError::Success {
        return false;
    }
    ids[..actual as usize]
        .iter()
        .any(|&id| !CGDisplayIsBuiltin(id))
}

#[allow(unsafe_code)]
fn read_root_domain_bool(service: u32, key: &'static str) -> bool {
    let cf_key = CFString::from_static_str(key);
    // SAFETY: `service` is a valid IORegistry entry owned by the caller and
    // `cf_key` is a valid CFString.
    let Some(value) = (unsafe { IORegistryEntryCreateCFProperty(service, Some(&cf_key), None, 0) })
    else {
        return false;
    };
    value
        .downcast_ref::<CFBoolean>()
        .is_some_and(CFBoolean::value)
}

#[allow(unsafe_code)]
fn read_clamshell_power_state() -> ClamshellPowerState {
    // SAFETY: `"IOPMrootDomain"` is a static NUL-terminated C string.
    let Some(matching) = (unsafe { IOServiceMatching(c"IOPMrootDomain".as_ptr()) }) else {
        return ClamshellPowerState::default();
    };
    // SAFETY: `CFMutableDictionary` is toll-free / layout-compatible with its
    // supertype `CFDictionary`; transferring the raw pointer preserves the +1
    // retain count consumed by `IOServiceGetMatchingService`.
    let service = unsafe {
        let raw = objc2_core_foundation::CFRetained::into_raw(matching).cast::<CFDictionary>();
        let dict = objc2_core_foundation::CFRetained::from_raw(raw);
        IOServiceGetMatchingService(kIOMainPortDefault, Some(dict))
    };
    if service == 0 {
        return ClamshellPowerState::default();
    }
    let state = ClamshellPowerState {
        lid_closed: read_root_domain_bool(service, "AppleClamshellState"),
        clamshell_causes_sleep: read_root_domain_bool(service, "AppleClamshellCausesSleep"),
        sleep_disabled: read_root_domain_bool(service, "SleepDisabled"),
    };
    IOObjectRelease(service);
    state
}

struct UserActivity {
    name: CFRetained<CFString>,
    last_declared: Option<Instant>,
    last_closed_lid_probe: Option<Instant>,
}

impl UserActivity {
    fn new() -> Self {
        Self {
            name: CFString::from_static_str(USER_ACTIVITY_NAME),
            last_declared: None,
            last_closed_lid_probe: None,
        }
    }

    fn declare(&mut self) {
        let mut assertion_id = SHARED_ACTIVITY_ASSERTION.load(Ordering::Acquire);
        self.declare_at(
            Instant::now(),
            &mut assertion_id,
            || {
                let clamshell = read_clamshell_power_state();
                let allow = should_declare_user_activity(has_external_online_display(), clamshell);
                if !allow {
                    tracing::debug!(
                        ?clamshell,
                        "skipping remote user activity because closed-lid clamshell sleep is active"
                    );
                }
                allow
            },
            declare_remote_user_activity,
        );
        SHARED_ACTIVITY_ASSERTION.store(assertion_id, Ordering::Release);
    }

    fn declare_at(
        &mut self,
        now: Instant,
        assertion_id: &mut IOPMAssertionID,
        allow: impl FnOnce() -> bool,
        declare: impl FnOnce(&CFString, &mut IOPMAssertionID) -> IOReturn,
    ) {
        if self
            .last_declared
            .is_some_and(|last| now.saturating_duration_since(last) < USER_ACTIVITY_INTERVAL)
        {
            return;
        }
        if self
            .last_closed_lid_probe
            .is_some_and(|last| now.saturating_duration_since(last) < CLOSED_LID_PROBE_INTERVAL)
        {
            return;
        }
        if !allow() {
            // Probe-only throttle: do not start the declare window, so a later
            // lid-open / SleepDisabled transition can declare promptly.
            self.last_closed_lid_probe = Some(now);
            return;
        }
        self.last_closed_lid_probe = None;
        self.last_declared = Some(now);
        let status = declare(&self.name, assertion_id);
        if status != kIOReturnSuccess {
            *assertion_id = kIOPMNullAssertionID;
            tracing::warn!(status, "failed to declare remote user activity");
        }
    }
}

#[allow(unsafe_code)]
fn declare_remote_user_activity(name: &CFString, assertion_id: &mut IOPMAssertionID) -> IOReturn {
    // SAFETY: `name` is a valid non-null `CFString` reference and `assertion_id`
    // is a valid, aligned writable pointer to an initialized `IOPMAssertionID`.
    unsafe {
        IOPMAssertionDeclareUserActivity(
            Some(name),
            IOPMUserActiveType::Remote,
            std::ptr::from_mut(assertion_id),
        )
    }
}

#[derive(Clone, Copy)]
struct Click {
    at: Instant,
    position: CGPoint,
    count: i64,
}

impl PlatformInput {
    pub(super) fn new(display_id: u32) -> Result<Self> {
        check_permission()?;
        let bounds = display_bounds(display_id)?;
        let source = CGEventSource::new(CGEventSourceStateID::Private)
            .ok_or_else(|| InputError::Platform("cannot create Quartz input source".into()))?;
        let caps_lock = CGEventSource::flags_state(CGEventSourceStateID::CombinedSessionState)
            .contains(CGEventFlags::MaskAlphaShift);
        let mut user_activity = UserActivity::new();
        user_activity.declare();
        let observers = crate::background_poll::ObserverRuntime::new()?;
        Ok(Self {
            display_id,
            source,
            position: bounds.origin,
            buttons: [false; 5],
            modifiers: [false; 9],
            caps_lock,
            scroll_remainder: [0.0; 2],
            scroll_gesture: ScrollGesture::default(),
            clicks: [None; 5],
            clipboard: crate::macos_clipboard::MacOsClipboard::new(&observers),
            focus: crate::macos_focus::probe(&observers),
            _observers: observers,
            user_activity,
        })
    }

    pub(super) fn prepare(&mut self) -> Result<bool> {
        if self.scroll_gesture.take_expired(Instant::now()) {
            self.scroll_remainder = [0.0; 2];
            let _ = self.post_scroll(0, 0, CGScrollPhase::Ended);
        }
        Ok(false)
    }

    pub(super) fn set_clipboard(&mut self, text: &str) -> Result<()> {
        self.clipboard.set_text(text)
    }

    pub(super) fn clipboard_unchanged(&self) -> bool {
        self.clipboard.unchanged()
    }

    pub(super) fn poll_clipboard(&mut self) -> Result<Option<String>> {
        self.clipboard.poll_text()
    }

    pub(super) fn poll_text_input_focus(&mut self) -> Option<crate::TextInputFocus> {
        self.focus.poll()
    }

    pub(super) fn pointer_in_focused_text_input(&self) -> Option<bool> {
        self.focus.contains_point(self.position)
    }

    pub(super) fn move_pointer(&mut self, x: f64, y: f64) -> Result<()> {
        let bounds = display_bounds(self.display_id)?;
        let position = display_position(bounds, x, y);
        let (kind, button) = motion_kind(&self.buttons);
        let event = CGEvent::new_mouse_event(Some(&self.source), kind, position, button)
            .ok_or_else(event_creation_error)?;
        CGEvent::set_double_value_field(
            Some(&event),
            CGEventField::MouseEventDeltaX,
            position.x - self.position.x,
        );
        CGEvent::set_double_value_field(
            Some(&event),
            CGEventField::MouseEventDeltaY,
            position.y - self.position.y,
        );
        let flags = self.flags();
        self.post(&event, flags)?;
        self.position = position;
        Ok(())
    }

    pub(super) fn button(&mut self, button: u8, pressed: bool) -> Result<()> {
        self.end_active_scroll()?;
        let (kind, quartz_button) = button_kind(button, pressed)?;
        let event =
            CGEvent::new_mouse_event(Some(&self.source), kind, self.position, quartz_button)
                .ok_or_else(event_creation_error)?;
        let previous = self.clicks[usize::from(button)];
        let click = if pressed {
            next_click(previous, self.position, Instant::now())
        } else {
            previous.unwrap_or(Click {
                at: Instant::now(),
                position: self.position,
                count: 1,
            })
        };
        CGEvent::set_integer_value_field(
            Some(&event),
            CGEventField::MouseEventClickState,
            click.count,
        );
        let flags = self.flags();
        self.post(&event, flags)?;
        self.buttons[usize::from(button)] = pressed;
        if button == 0 && !pressed {
            self.focus.invalidate();
        }
        self.clicks[usize::from(button)] = Some(click);
        Ok(())
    }

    pub(super) fn wheel(&mut self, dx: f64, dy: f64) -> Result<()> {
        let totals = [self.scroll_remainder[0] + dx, self.scroll_remainder[1] + dy];
        let pixels = [totals[0].trunc() as i32, totals[1].trunc() as i32];
        if pixels != [0, 0] {
            if self.scroll_gesture.begin_or_continue(Instant::now()) {
                self.post_scroll(0, 0, CGScrollPhase::Began)?;
            }
            // Quartz's positive axes are up/left; the wire follows DOM down/right.
            self.post_scroll(-pixels[1], -pixels[0], CGScrollPhase::Changed)?;
        }
        self.scroll_remainder = [
            totals[0] - f64::from(pixels[0]),
            totals[1] - f64::from(pixels[1]),
        ];
        Ok(())
    }

    fn end_active_scroll(&mut self) -> Result<()> {
        if self.scroll_gesture.take_active() {
            self.scroll_remainder = [0.0; 2];
            self.post_scroll(0, 0, CGScrollPhase::Ended)?;
        }
        Ok(())
    }

    fn post_scroll(&mut self, dy: i32, dx: i32, phase: CGScrollPhase) -> Result<()> {
        let event = CGEvent::new_scroll_wheel_event2(
            Some(&self.source),
            CGScrollEventUnit::Pixel,
            2,
            dy,
            dx,
            0,
        )
        .ok_or_else(event_creation_error)?;
        CGEvent::set_integer_value_field(
            Some(&event),
            CGEventField::ScrollWheelEventIsContinuous,
            1,
        );
        CGEvent::set_integer_value_field(
            Some(&event),
            CGEventField::ScrollWheelEventScrollPhase,
            i64::from(phase.0),
        );
        CGEvent::set_integer_value_field(
            Some(&event),
            CGEventField::ScrollWheelEventMomentumPhase,
            i64::from(CGMomentumScrollPhase::None.0),
        );
        CGEvent::set_location(Some(&event), self.position);
        let flags = self.flags();
        self.post(&event, flags)
    }

    pub(super) fn key(&mut self, code: &str, pressed: bool, repeat: bool) -> Result<()> {
        self.end_active_scroll()?;
        let keycode = keys::keycode(code).ok_or(InputError::UnsupportedKey)?;
        let event = CGEvent::new_keyboard_event(Some(&self.source), keycode, pressed)
            .ok_or_else(event_creation_error)?;
        let mut modifiers = self.modifiers;
        if let Some(index) = keys::modifier_index(code) {
            modifiers[index] = pressed;
            CGEvent::set_type(Some(&event), CGEventType::FlagsChanged);
        }
        let caps_lock = if code == "CapsLock" {
            CGEvent::set_type(Some(&event), CGEventType::FlagsChanged);
            self.caps_lock ^ (pressed && !repeat)
        } else {
            self.caps_lock
        };
        let mut flags = modifier_flags(&modifiers, caps_lock);
        if code.starts_with("Numpad") {
            flags |= CGEventFlags::MaskNumericPad;
        }
        CGEvent::set_integer_value_field(
            Some(&event),
            CGEventField::KeyboardEventAutorepeat,
            i64::from(pressed && repeat),
        );
        self.post(&event, flags)?;
        self.modifiers = modifiers;
        self.caps_lock = caps_lock;
        Ok(())
    }

    pub(super) fn text(&mut self, text: &str) -> Result<()> {
        self.end_active_scroll()?;
        for segment in split_text_segments(text) {
            match segment {
                TextSegment::Enter => {
                    self.key("Enter", true, false)?;
                    self.key("Enter", false, false)?;
                }
                TextSegment::Tab => {
                    self.key("Tab", true, false)?;
                    self.key("Tab", false, false)?;
                }
                TextSegment::Unicode(chunk) => {
                    self.post_unicode_chunk(&chunk)?;
                }
            }
        }
        Ok(())
    }

    #[allow(unsafe_code)]
    fn post_unicode_chunk(&mut self, utf16: &[u16]) -> Result<()> {
        for pressed in [true, false] {
            let event = CGEvent::new_keyboard_event(Some(&self.source), 0, pressed)
                .ok_or_else(event_creation_error)?;
            // SAFETY: `utf16` is a valid non-null slice of `utf16.len()` UTF-16 code units
            // that outlives `CGEvent::keyboard_set_unicode_string`.
            unsafe {
                CGEvent::keyboard_set_unicode_string(
                    Some(&event),
                    utf16.len() as _,
                    utf16.as_ptr(),
                );
            }
            // Clear modifier flags so held Shift/CapsLock never alters Unicode delivery.
            self.post(&event, CGEventFlags::empty())?;
        }
        Ok(())
    }

    fn flags(&self) -> CGEventFlags {
        modifier_flags(&self.modifiers, self.caps_lock)
    }

    fn post(&mut self, event: &CGEvent, flags: CGEventFlags) -> Result<()> {
        // CGEventPost has no return value. Preflight avoids silently accepting
        // commands after Accessibility access has been revoked.
        check_permission()?;
        self.user_activity.declare();
        CGEvent::set_flags(Some(event), flags);
        CGEvent::post(CGEventTapLocation::HIDEventTap, Some(event));
        Ok(())
    }
}

impl Drop for PlatformInput {
    fn drop(&mut self) {
        let _ = self.end_active_scroll();
    }
}

/// Maximum UTF-16 code units accepted by `CGEventKeyboardSetUnicodeString`.
const MAX_QUARTZ_UNICODE_UNITS: usize = 20;

#[derive(Debug, PartialEq, Eq)]
enum TextSegment {
    Enter,
    Tab,
    Unicode(Vec<u16>),
}

fn split_text_segments(text: &str) -> Vec<TextSegment> {
    let mut out = Vec::new();
    let mut buf = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' && chars.peek() == Some(&'\n') {
            continue;
        }
        match ch {
            '\n' | '\r' => {
                if !buf.is_empty() {
                    out.push(TextSegment::Unicode(std::mem::take(&mut buf)));
                }
                out.push(TextSegment::Enter);
            }
            '\t' => {
                if !buf.is_empty() {
                    out.push(TextSegment::Unicode(std::mem::take(&mut buf)));
                }
                out.push(TextSegment::Tab);
            }
            _ => {
                let mut units = [0u16; 2];
                let encoded = ch.encode_utf16(&mut units);
                if buf.len() + encoded.len() > MAX_QUARTZ_UNICODE_UNITS {
                    out.push(TextSegment::Unicode(std::mem::take(&mut buf)));
                }
                buf.extend_from_slice(encoded);
            }
        }
    }
    if !buf.is_empty() {
        out.push(TextSegment::Unicode(buf));
    }
    out
}

fn check_permission() -> Result<()> {
    if CGPreflightPostEventAccess() {
        Ok(())
    } else {
        Err(InputError::PermissionDenied)
    }
}

fn display_bounds(display_id: u32) -> Result<CGRect> {
    if !CGDisplayIsOnline(display_id) {
        return Err(InputError::Platform("selected display is offline".into()));
    }
    let bounds = CGDisplayBounds(display_id);
    if !bounds.origin.x.is_finite()
        || !bounds.origin.y.is_finite()
        || !bounds.size.width.is_finite()
        || !bounds.size.height.is_finite()
        || bounds.size.width < 1.0
        || bounds.size.height < 1.0
    {
        return Err(InputError::Platform(
            "selected display has invalid bounds".into(),
        ));
    }
    Ok(bounds)
}

fn display_position(bounds: CGRect, x: f64, y: f64) -> CGPoint {
    CGPoint {
        x: bounds.origin.x + x * (bounds.size.width - 1.0),
        y: bounds.origin.y + y * (bounds.size.height - 1.0),
    }
}

fn event_creation_error() -> InputError {
    InputError::Platform("cannot create Quartz input event".into())
}

fn button_kind(button: u8, pressed: bool) -> Result<(CGEventType, CGMouseButton)> {
    let quartz_button = match button {
        0 => CGMouseButton::Left,
        1 => CGMouseButton::Center,
        2 => CGMouseButton::Right,
        3 | 4 => CGMouseButton(u32::from(button)),
        _ => return Err(InputError::InvalidEvent("unsupported mouse button")),
    };
    let kind = match (button, pressed) {
        (0, true) => CGEventType::LeftMouseDown,
        (0, false) => CGEventType::LeftMouseUp,
        (2, true) => CGEventType::RightMouseDown,
        (2, false) => CGEventType::RightMouseUp,
        (_, true) => CGEventType::OtherMouseDown,
        (_, false) => CGEventType::OtherMouseUp,
    };
    Ok((kind, quartz_button))
}

fn motion_kind(buttons: &[bool; 5]) -> (CGEventType, CGMouseButton) {
    if buttons[0] {
        (CGEventType::LeftMouseDragged, CGMouseButton::Left)
    } else if buttons[2] {
        (CGEventType::RightMouseDragged, CGMouseButton::Right)
    } else if buttons[1] {
        (CGEventType::OtherMouseDragged, CGMouseButton::Center)
    } else if buttons[3] {
        (CGEventType::OtherMouseDragged, CGMouseButton(3))
    } else if buttons[4] {
        (CGEventType::OtherMouseDragged, CGMouseButton(4))
    } else {
        (CGEventType::MouseMoved, CGMouseButton::Left)
    }
}

fn modifier_flags(modifiers: &[bool; 9], caps_lock: bool) -> CGEventFlags {
    let mut flags = CGEventFlags::empty();
    for (held, flag) in [
        (modifiers[0] || modifiers[1], CGEventFlags::MaskShift),
        (modifiers[2] || modifiers[3], CGEventFlags::MaskControl),
        (modifiers[4] || modifiers[5], CGEventFlags::MaskAlternate),
        (modifiers[6] || modifiers[7], CGEventFlags::MaskCommand),
        (modifiers[8], CGEventFlags::MaskSecondaryFn),
        (caps_lock, CGEventFlags::MaskAlphaShift),
    ] {
        if held {
            flags |= flag;
        }
    }
    flags
}

fn next_click(previous: Option<Click>, position: CGPoint, now: Instant) -> Click {
    let count = previous
        .filter(|click| {
            now.duration_since(click.at) <= Duration::from_millis(500)
                && (click.position.x - position.x).abs() <= 4.0
                && (click.position.y - position.y).abs() <= 4.0
        })
        .map_or(1, |click| (click.count + 1).min(3));
    Click {
        at: now,
        position,
        count,
    }
}

#[cfg(test)]
mod tests {
    use objc2_core_foundation::CGSize;

    use super::*;

    #[test]
    fn positions_use_display_bounds_including_negative_origins() {
        let bounds = CGRect {
            origin: CGPoint {
                x: -1440.0,
                y: 100.0,
            },
            size: CGSize {
                width: 1440.0,
                height: 900.0,
            },
        };
        assert_eq!(display_position(bounds, 0.0, 0.0), bounds.origin);
        assert_eq!(
            display_position(bounds, 1.0, 1.0),
            CGPoint { x: -1.0, y: 999.0 }
        );
    }

    #[test]
    fn held_buttons_select_drag_events_and_browser_button_order() {
        assert_eq!(motion_kind(&[false; 5]).0, CGEventType::MouseMoved);
        assert_eq!(
            motion_kind(&[false, true, false, false, false]),
            (CGEventType::OtherMouseDragged, CGMouseButton::Center)
        );
        assert_eq!(
            button_kind(2, true).unwrap(),
            (CGEventType::RightMouseDown, CGMouseButton::Right)
        );
        assert!(button_kind(5, true).is_err());
    }

    #[test]
    fn releasing_one_modifier_side_keeps_the_other_active() {
        let mut held = [false; 9];
        held[0] = true;
        held[1] = true;
        held[0] = false;
        assert_eq!(modifier_flags(&held, false), CGEventFlags::MaskShift);
        held[1] = false;
        assert!(modifier_flags(&held, false).is_empty());
    }

    #[test]
    fn consecutive_clicks_increment_and_distant_clicks_restart() {
        let now = Instant::now();
        let position = CGPoint { x: 10.0, y: 20.0 };
        let first = next_click(None, position, now);
        let second = next_click(Some(first), position, now + Duration::from_millis(100));
        assert_eq!(second.count, 2);
        assert_eq!(
            next_click(Some(second), position, now + Duration::from_secs(1)).count,
            1
        );
        assert_eq!(
            next_click(
                Some(second),
                CGPoint { x: 200.0, y: 20.0 },
                now + Duration::from_millis(200)
            )
            .count,
            1
        );
    }

    #[test]
    fn user_activity_throttles_reuses_and_resets_assertion_id_on_error() {
        let mut activity = UserActivity::new();
        let mut assertion_id = kIOPMNullAssertionID;
        let mut seen = Vec::new();
        let start = Instant::now();

        activity.declare_at(
            start,
            &mut assertion_id,
            || true,
            |_, id| {
                seen.push(*id);
                *id = 42;
                kIOReturnSuccess
            },
        );
        assert_eq!(assertion_id, 42);

        // Inside the throttle window, IOKit is not called again.
        activity.declare_at(
            start + USER_ACTIVITY_INTERVAL - Duration::from_millis(1),
            &mut assertion_id,
            || true,
            |_, id| {
                seen.push(*id);
                *id = 99;
                kIOReturnSuccess
            },
        );
        assert_eq!(assertion_id, 42);
        assert_eq!(seen, [kIOPMNullAssertionID]);

        // After the interval, the previous ID is reused; an error resets it to null.
        activity.declare_at(
            start + USER_ACTIVITY_INTERVAL,
            &mut assertion_id,
            || true,
            |_, id| {
                seen.push(*id);
                -1
            },
        );
        assert_eq!(assertion_id, kIOPMNullAssertionID);
        assert_eq!(seen, [kIOPMNullAssertionID, 42]);

        // Next eligible call starts cleanly from a null ID.
        activity.declare_at(
            start + USER_ACTIVITY_INTERVAL * 2,
            &mut assertion_id,
            || true,
            |_, id| {
                seen.push(*id);
                *id = 88;
                kIOReturnSuccess
            },
        );
        assert_eq!(assertion_id, 88);
        assert_eq!(seen, [kIOPMNullAssertionID, 42, kIOPMNullAssertionID]);
    }

    #[test]
    fn skipped_closed_lid_probe_does_not_start_declare_throttle() {
        let mut activity = UserActivity::new();
        let mut assertion_id = kIOPMNullAssertionID;
        let mut calls = 0usize;
        let start = Instant::now();

        activity.declare_at(
            start,
            &mut assertion_id,
            || false,
            |_, _| {
                calls += 1;
                kIOReturnSuccess
            },
        );
        assert_eq!(calls, 0);
        assert!(activity.last_declared.is_none());
        assert_eq!(activity.last_closed_lid_probe, Some(start));

        // Still inside the probe window: allow is not consulted again.
        activity.declare_at(
            start + CLOSED_LID_PROBE_INTERVAL - Duration::from_millis(1),
            &mut assertion_id,
            || true,
            |_, id| {
                calls += 1;
                *id = 7;
                kIOReturnSuccess
            },
        );
        assert_eq!(calls, 0);
        assert!(activity.last_declared.is_none());

        // After the probe interval, a safe declare runs without waiting out
        // USER_ACTIVITY_INTERVAL from the skipped attempt.
        activity.declare_at(
            start + CLOSED_LID_PROBE_INTERVAL,
            &mut assertion_id,
            || true,
            |_, id| {
                calls += 1;
                *id = 7;
                kIOReturnSuccess
            },
        );
        assert_eq!(calls, 1);
        assert_eq!(assertion_id, 7);
        assert_eq!(
            activity.last_declared,
            Some(start + CLOSED_LID_PROBE_INTERVAL)
        );
        assert!(activity.last_closed_lid_probe.is_none());
    }

    #[test]
    fn closed_lid_clamshell_sleep_blocks_user_activity_without_external_display() {
        let active_clamshell_sleep = ClamshellPowerState {
            lid_closed: true,
            clamshell_causes_sleep: true,
            sleep_disabled: false,
        };
        assert!(!should_declare_user_activity(false, active_clamshell_sleep));
        assert!(should_declare_user_activity(true, active_clamshell_sleep));
        assert!(should_declare_user_activity(
            false,
            ClamshellPowerState {
                lid_closed: true,
                clamshell_causes_sleep: true,
                sleep_disabled: true,
            }
        ));
        assert!(should_declare_user_activity(
            false,
            ClamshellPowerState {
                lid_closed: false,
                clamshell_causes_sleep: true,
                sleep_disabled: false,
            }
        ));
        assert!(should_declare_user_activity(
            false,
            ClamshellPowerState {
                lid_closed: true,
                clamshell_causes_sleep: false,
                sleep_disabled: false,
            }
        ));
    }

    #[test]
    fn scroll_gesture_emits_began_once_and_expires_after_idle_timeout() {
        let mut gesture = ScrollGesture::default();
        let t0 = Instant::now();
        assert!(!gesture.take_expired(t0));
        assert!(gesture.begin_or_continue(t0));
        assert!(!gesture.begin_or_continue(t0 + Duration::from_millis(20)));
        assert!(!gesture.take_expired(t0 + Duration::from_millis(100)));
        assert!(gesture.take_expired(t0 + Duration::from_millis(20) + SCROLL_END_TIMEOUT));
        assert!(!gesture.take_expired(t0 + Duration::from_secs(1)));

        // Active gesture can also be terminated immediately (e.g. before click/key).
        assert!(gesture.begin_or_continue(t0 + Duration::from_secs(2)));
        assert!(gesture.take_active());
        assert!(!gesture.take_active());
    }

    #[test]
    fn unicode_text_chunks_preserve_surrogate_pairs_and_control_keys() {
        let segments = split_text_segments("p@ss-密码\t👋\r\nend");
        assert_eq!(
            segments,
            [
                TextSegment::Unicode("p@ss-密码".encode_utf16().collect()),
                TextSegment::Tab,
                TextSegment::Unicode("👋".encode_utf16().collect()),
                TextSegment::Enter,
                TextSegment::Unicode("end".encode_utf16().collect()),
            ]
        );
        // 19 ASCII units + 1 surrogate pair (2 units) must not split the surrogate pair across 20.
        let boundary = format!("{}👋", "a".repeat(19));
        let chunked = split_text_segments(&boundary);
        assert_eq!(chunked.len(), 2);
        assert_eq!(
            chunked[0],
            TextSegment::Unicode("a".repeat(19).encode_utf16().collect())
        );
        assert_eq!(
            chunked[1],
            TextSegment::Unicode("👋".encode_utf16().collect())
        );
    }
}
