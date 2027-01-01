//! Pure hit-test interception helpers shared with host-side unit tests.

/// Outcome of querying an embedded surface during `OnTouchIntercept`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SurfaceHit {
    /// The surface could not be queried safely (re-entrant borrow, invalid scale,
    /// or native query error); keep default hit testing so input is not lost.
    Indeterminate,
    /// App content, a fullscreen video, or the dev error overlay occupies this point.
    Hit,
    /// No hit-testable app content occupies this point (or no runtime/root is mounted).
    Miss,
}

impl SurfaceHit {
    /// Whether `OnTouchIntercept` should set `HitTest::BlockDescendants` on the
    /// surface viewport so the touch reaches siblings underneath.
    pub(crate) fn should_block_descendants(self) -> bool {
        matches!(self, Self::Miss)
    }
}

/// Normalized ArkUI pointer tool category for cross-target testing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum InputTool {
    Mouse,
    Touchpad,
    Pen,
    Other,
}

/// Resolves an event's logical pointer type from ArkUI's source and tool metadata.
///
/// HarmonyOS ArkUI C-API often reports `source_type == Mouse` with `tool_type`
/// left at `Unknown` or `Finger` for real mice and `uinput -M` injections.
pub(crate) fn resolve_pointer_type(
    is_mouse_source: bool,
    tool: InputTool,
) -> nsh_core::PointerType {
    match tool {
        InputTool::Mouse | InputTool::Touchpad => nsh_core::PointerType::Mouse,
        InputTool::Pen => nsh_core::PointerType::Pen,
        InputTool::Other if is_mouse_source => nsh_core::PointerType::Mouse,
        InputTool::Other => nsh_core::PointerType::Touch,
    }
}

/// Deduplicates a single ArkUI touch event bubbling from a hosted `<Window>`
/// modal root up to `ROOT_ID`, while never suppressing distinct events on the
/// same root or synthetic zero-timestamp events.
#[derive(Debug, Default)]
pub(crate) struct TouchBubbleDedup {
    last: Option<(
        i64,
        nsh_core::TouchPhase,
        Option<u32>,
        u32,
        nsh_core::NodeId,
    )>,
}

impl TouchBubbleDedup {
    pub(crate) fn clear(&mut self) {
        self.last = None;
    }

    pub(crate) fn is_duplicate_bubble(
        &mut self,
        event_time_ns: i64,
        phase: nsh_core::TouchPhase,
        changed: Option<u32>,
        count: u32,
        root_id: nsh_core::NodeId,
    ) -> bool {
        if event_time_ns != 0
            && let Some((last_time, last_phase, last_changed, last_count, last_root)) = self.last
            && last_time == event_time_ns
            && last_phase == phase
            && last_changed == changed
            && last_count == count
            && last_root != root_id
        {
            return true;
        }
        self.last = Some((event_time_ns, phase, changed, count, root_id));
        false
    }
}

/// Returns true when a `NODE_ON_MOUSE` press and its paired synthetic
/// `NODE_TOUCH_EVENT` down share the same OS input timestamp (within 5 ms).
pub(crate) fn same_mouse_press_time(a: i64, b: i64) -> bool {
    a != 0 && b != 0 && a.abs_diff(b) <= 5_000_000
}

/// Converts a viewport-local physical-pixel coordinate into root logical `vp`.
pub(crate) fn viewport_px_to_root_vp(point_px: (f32, f32), scale: f32) -> Option<(f32, f32)> {
    if !point_px.0.is_finite() || !point_px.1.is_finite() || !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    Some((point_px.0 / scale, point_px.1 / scale))
}

/// Returns the text a key press would type for `captureKeys="text"`, or `None`
/// for Space, non-character keys, or Control/Alt/Command-modified chords.
///
/// When `caps_lock` is `Some(on)`, ASCII letters from OHOS's uppercase keycap
/// unicode values are normalized via `shift ^ on`. When `caps_lock` is `None`
/// (SDK did not expose lock state), the OS-provided logical character is
/// preserved rather than forced to lowercase.
pub(crate) fn typing_text(
    key: Option<nsh_core::keymap::Key>,
    unicode: u32,
    modifiers: nsh_core::keymap::Modifiers,
    caps_lock: Option<bool>,
    key_text: Option<&str>,
) -> Option<String> {
    printable_key_text(key, unicode, modifiers, caps_lock, key_text, false)
}

/// Resolves printable text for `EventKind::TextInput` on a focused non-native
/// view. Unlike `typing_text` (`captureKeys="text"`), Space produces `" "`.
pub(crate) fn text_input_for_key(
    key: Option<nsh_core::keymap::Key>,
    unicode: u32,
    modifiers: nsh_core::keymap::Modifiers,
    caps_lock: Option<bool>,
    key_text: Option<&str>,
) -> Option<String> {
    printable_key_text(key, unicode, modifiers, caps_lock, key_text, true)
}

/// Matches a non-modifier key press against a keymap's typed-character bindings
/// (`on_key_char`), returning `(KeyMatch, text)` only when `Keymap::find_with`
/// returned [`nsh_core::keymap::KeyMatch::None`], the keymap listens for typed
/// characters, and the key produces printable non-space text.
#[allow(clippy::too_many_arguments)]
pub(crate) fn match_typed_keymap(
    map: &nsh_core::keymap::Keymap,
    keystroke_match: nsh_core::keymap::KeyMatch,
    window: nsh_core::NodeId,
    key: Option<nsh_core::keymap::Key>,
    unicode: u32,
    modifiers: nsh_core::keymap::Modifiers,
    caps_lock: Option<bool>,
    key_text: Option<&str>,
    key_focus: nsh_core::keymap::KeyFocus,
    repeat: bool,
) -> Option<(nsh_core::keymap::KeyMatch, String)> {
    if keystroke_match != nsh_core::keymap::KeyMatch::None || !map.takes_typed() {
        return None;
    }
    let text = typing_text(key, unicode, modifiers, caps_lock, key_text)?;
    let matched = map.find_typed(window, &text, modifiers, key_focus, repeat, false);
    Some((matched, text))
}

fn shift_us_ascii_symbol(ch: char) -> char {
    match ch {
        '1' => '!',
        '2' => '@',
        '3' => '#',
        '4' => '$',
        '5' => '%',
        '6' => '^',
        '7' => '&',
        '8' => '*',
        '9' => '(',
        '0' => ')',
        '-' => '_',
        '=' => '+',
        '[' => '{',
        ']' => '}',
        '\\' => '|',
        ';' => ':',
        '\'' => '"',
        ',' => '<',
        '.' => '>',
        '/' => '?',
        '`' => '~',
        other => other,
    }
}

fn reported_printable_char(unicode: u32, key_text: Option<&str>) -> Option<char> {
    if unicode != 0
        && let Some(ch) = char::from_u32(unicode)
        && !ch.is_control()
    {
        return Some(ch);
    }
    if let Some(text) = key_text
        && !text.is_empty()
        && !text.starts_with("KEYCODE_")
        && !text.chars().any(char::is_control)
    {
        let mut chars = text.chars();
        if let Some(ch) = chars.next()
            && chars.next().is_none()
        {
            return Some(ch);
        }
    }
    None
}

/// Returns whether a key press produced a character from the keyboard layout's
/// AltGr (level-3) layer rather than invoking a shortcut chord.
///
/// HarmonyOS maps both Alt keys into `alt`, and PC keyboard layouts may report
/// AltGr as either Right Alt (`AltRight`) or `Ctrl+Alt`. To remain
/// layout-aware (so Right Alt shortcuts on layouts without an AltGr mapping on
/// that key still count as shortcuts), AltGr is set only when `cmd` is not
/// held, either Right Alt or `Ctrl+Alt` is active, the key is not a named
/// navigation/function key, and the OS reports a printable non-control
/// character that differs from the key's own unmodified (or Shift-level)
/// character.
pub(crate) fn resolve_alt_graph(
    mapped: Option<nsh_core::keymap::Key>,
    unicode: u32,
    key_text: Option<&str>,
    modifiers: nsh_core::keymap::Modifiers,
    alt_right: bool,
) -> bool {
    if modifiers.cmd || !(alt_right || (modifiers.ctrl && modifiers.alt)) {
        return false;
    }
    let base = match mapped {
        Some(nsh_core::keymap::Key::Char(ch)) => Some(ch),
        None => None,
        Some(_) => return false,
    };
    let Some(ch) = reported_printable_char(unicode, key_text) else {
        return false;
    };
    match base {
        Some(own) if own.is_ascii_alphabetic() => !ch.eq_ignore_ascii_case(&own),
        Some(own) => ch != own && !(modifiers.shift && ch == shift_us_ascii_symbol(own)),
        None => true,
    }
}

/// Returns whether a key event switches focus modality to keyboard.
///
/// Modifier-only presses and shortcut chords (`Modifiers::holds_shortcut()`,
/// which excludes AltGr text entry) preserve the current focus modality.
pub(crate) fn switches_to_keyboard_modality(
    action: i32,
    is_modifier_key: bool,
    modifiers: nsh_core::keymap::Modifiers,
) -> bool {
    action == 1 && !is_modifier_key && !modifiers.holds_shortcut()
}

fn printable_key_text(
    key: Option<nsh_core::keymap::Key>,
    unicode: u32,
    modifiers: nsh_core::keymap::Modifiers,
    caps_lock: Option<bool>,
    key_text: Option<&str>,
    allow_space: bool,
) -> Option<String> {
    if modifiers.cmd || modifiers.holds_shortcut() {
        return None;
    }
    match key {
        Some(nsh_core::keymap::Key::Char(_)) | None => {}
        Some(_) => return None,
    }
    if unicode != 0
        && let Some(ch) = char::from_u32(unicode)
        && !ch.is_control()
        && (allow_space || ch != ' ')
    {
        // ArkUI's `OH_ArkUI_KeyEvent_GetUnicode` reports uppercase ASCII
        // letters ('A'..'Z') for letter keycodes even when Shift and CapsLock
        // are both off; normalize matching ASCII letter case when lock state is
        // known, and keep the OS character as-is when lock state is unavailable.
        let ch = match (key, caps_lock) {
            (Some(nsh_core::keymap::Key::Char(base)), Some(caps))
                if base.is_ascii_alphabetic() && ch.eq_ignore_ascii_case(&base) =>
            {
                if modifiers.shift ^ caps {
                    base.to_ascii_uppercase()
                } else {
                    base.to_ascii_lowercase()
                }
            }
            _ => ch,
        };
        return Some(ch.to_string());
    }
    let uppercase = modifiers.shift ^ caps_lock.unwrap_or(false);
    if let Some(text) = key_text
        && !text.is_empty()
        && !text.starts_with("KEYCODE_")
        && (allow_space || text != " ")
        && !text.chars().any(char::is_control)
        && (!text.is_ascii() || text.len() == 1)
    {
        // ArkUI reports uppercase keycap labels (e.g. "K") in `key_text` even
        // when Shift is not held; fall through to `Key::Char` + shift ^ caps_lock
        // for ASCII letters when `unicode` is unavailable.
        let is_ascii_letter_label = matches!(
            key,
            Some(nsh_core::keymap::Key::Char(ch))
                if ch.is_ascii_alphabetic()
                    && text.len() == 1
                    && text.as_bytes()[0].eq_ignore_ascii_case(&(ch as u8))
        );
        if !is_ascii_letter_label {
            return Some(text.to_owned());
        }
    }
    if let Some(nsh_core::keymap::Key::Char(ch)) = key
        && !ch.is_control()
        && (allow_space || ch != ' ')
    {
        let ch = if ch.is_ascii_alphabetic() {
            if uppercase {
                ch.to_ascii_uppercase()
            } else {
                ch.to_ascii_lowercase()
            }
        } else if modifiers.shift {
            shift_us_ascii_symbol(ch)
        } else {
            ch
        };
        return Some(ch.to_string());
    }
    None
}

/// Returns whether a test surface is ready for initial screen-coordinate input.
///
/// On HarmonyOS desktop (2in1), `FirstBatch` often finishes before SceneBoard
/// finishes activating the floating window (`WINDOW_ACTIVE`); waiting until the
/// window has been visible and focused at least once prevents early taps from
/// being dropped before the window can accept focus, while keeping bounds
/// queries working later when a system dialog temporarily takes focus.
#[cfg(any(feature = "dev", test))]
pub(crate) fn desktop_surface_ready_for_input(
    is_desktop: bool,
    window_state: Option<nsh_core::desktop::WindowState>,
    activated_once: bool,
) -> bool {
    if !is_desktop || activated_once {
        return true;
    }
    window_state.is_some_and(|state| state.visible && state.focused)
}

/// Returns whether a desktop pointer press on a descendant chain should keep the
/// currently focused node focused instead of blurring it.
///
/// Outside a focused `<Input>`, pointer presses blur so key navigation transfers
/// away from the field, except for text selection, `focusable={false}`
/// controls, or pressing a clickable control while an IME composition is active
/// (so handlers like "Send" can read or commit the active preview before blur).
pub(crate) fn desktop_press_preserves_focus(
    focused_input: bool,
    focused_composing: bool,
    starts_selection: bool,
    selectable_view: bool,
    focusable_prop: Option<bool>,
    wrapper_key_focusable: bool,
    hits_pressable: bool,
) -> bool {
    if focused_input {
        starts_selection
            || selectable_view
            || focusable_prop == Some(false)
            || (focused_composing && hits_pressable && focusable_prop != Some(true))
    } else {
        wrapper_key_focusable || hits_pressable
    }
}

/// Computes ArkUI `NODE_RESPONSE_REGION` (`[x_vp, y_vp, width_pct, height_pct]`)
/// from a node's frame, `hitSlop`, and optional `clipPath`.
///
/// Returns `None` when neither `hitSlop` nor `clipPath` customizes the node's
/// default hit region.
pub(crate) fn response_region_percent(
    frame_width: f32,
    frame_height: f32,
    slop: nsh_core::EdgeInsets,
    clip_path: Option<&nsh_core::ClipPath>,
) -> Option<[f32; 4]> {
    let has_area = frame_width > 0.0 && frame_height > 0.0;
    if !has_area {
        return clip_path.map(|_| [0.0, 0.0, 0.0, 0.0]);
    }
    if clip_path.is_none() && slop == nsh_core::EdgeInsets::default() {
        return None;
    }
    let mut x0 = -slop.left.0;
    let mut y0 = -slop.top.0;
    let mut x1 = frame_width + slop.right.0;
    let mut y1 = frame_height + slop.bottom.0;
    if let Some(clip) = clip_path {
        let rect = clip.bounds(nsh_core::geometry::size(
            nsh_core::Points(frame_width),
            nsh_core::Points(frame_height),
        ));
        x0 = x0.max(rect.origin.x.0);
        y0 = y0.max(rect.origin.y.0);
        x1 = x1.min(rect.origin.x.0 + rect.size.width.0);
        y1 = y1.min(rect.origin.y.0 + rect.size.height.0);
    }
    let rw = (x1 - x0).max(0.0);
    let rh = (y1 - y0).max(0.0);
    Some([
        x0,
        y0,
        (rw * 100.0) / frame_width,
        (rh * 100.0) / frame_height,
    ])
}

#[cfg(test)]
mod tests {
    use super::{SurfaceHit, response_region_percent, viewport_px_to_root_vp};

    #[test]
    fn only_confirmed_miss_blocks_descendants() {
        assert!(SurfaceHit::Miss.should_block_descendants());
        assert!(!SurfaceHit::Hit.should_block_descendants());
        assert!(!SurfaceHit::Indeterminate.should_block_descendants());
    }

    #[test]
    fn converts_viewport_px_to_root_vp_and_rejects_invalid_inputs() {
        assert_eq!(
            viewport_px_to_root_vp((300.0, 540.0), 2.0),
            Some((150.0, 270.0))
        );
        assert_eq!(viewport_px_to_root_vp((0.0, 0.0), 3.0), Some((0.0, 0.0)));
        assert_eq!(viewport_px_to_root_vp((100.0, 200.0), 0.0), None);
        assert_eq!(viewport_px_to_root_vp((100.0, 200.0), -1.0), None);
        assert_eq!(viewport_px_to_root_vp((100.0, 200.0), f32::NAN), None);
        assert_eq!(viewport_px_to_root_vp((f32::NAN, 200.0), 2.0), None);
        assert_eq!(viewport_px_to_root_vp((100.0, f32::INFINITY), 2.0), None);
    }

    #[test]
    fn typing_text_accepts_printable_keys_and_rejects_space_or_shortcuts() {
        use super::typing_text;
        use nsh_core::keymap::{Key, Modifiers};

        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                0,
                Modifiers::default(),
                Some(false),
                None
            )
            .as_deref(),
            Some("a")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                0,
                Modifiers {
                    shift: true,
                    ..Modifiers::default()
                },
                Some(false),
                None
            )
            .as_deref(),
            Some("A")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('q')),
                '@' as u32,
                Modifiers {
                    alt: true,
                    alt_graph: true,
                    ..Modifiers::default()
                },
                Some(false),
                Some("KEYCODE_Q")
            )
            .as_deref(),
            Some("@")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('q')),
                '@' as u32,
                Modifiers {
                    ctrl: true,
                    alt: true,
                    alt_graph: true,
                    ..Modifiers::default()
                },
                Some(false),
                Some("KEYCODE_Q")
            )
            .as_deref(),
            Some("@")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                0,
                Modifiers {
                    alt_graph: true,
                    ..Modifiers::default()
                },
                Some(false),
                Some("á")
            )
            .as_deref(),
            Some("á")
        );
        assert_eq!(
            typing_text(None, '中' as u32, Modifiers::default(), Some(false), None).as_deref(),
            Some("中")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char(' ')),
                ' ' as u32,
                Modifiers::default(),
                Some(false),
                Some(" ")
            ),
            None
        );
        assert_eq!(
            typing_text(
                Some(Key::Enter),
                0,
                Modifiers::default(),
                Some(false),
                Some("\n")
            ),
            None
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                0,
                Modifiers {
                    ctrl: true,
                    ..Modifiers::default()
                },
                Some(false),
                Some("a")
            ),
            None
        );
        // ArkUI delivers hardware key names such as KEYCODE_CTRL_LEFT / KEYCODE_A
        // in key_text; never insert those identifiers verbatim.
        assert_eq!(
            typing_text(
                None,
                0,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_CTRL_LEFT")
            ),
            None
        );
        assert_eq!(
            typing_text(
                None,
                0,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_SHIFT_LEFT")
            ),
            None
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                0,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_A")
            )
            .as_deref(),
            Some("a")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                0,
                Modifiers {
                    shift: true,
                    ..Modifiers::default()
                },
                Some(false),
                Some("KEYCODE_A")
            )
            .as_deref(),
            Some("A")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('a')),
                'ä' as u32,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_A")
            )
            .as_deref(),
            Some("ä")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char(' ')),
                0,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_SPACE")
            ),
            None
        );
        // ArkUI reports uppercase keycap labels and uppercase ASCII unicode
        // (e.g. 'K' / "K") even when Shift and CapsLock are off; normalize via
        // shift ^ caps_lock when lock state is known.
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                0,
                Modifiers::default(),
                Some(false),
                Some("K")
            )
            .as_deref(),
            Some("k")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                'K' as u32,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_K")
            )
            .as_deref(),
            Some("k")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                'K' as u32,
                Modifiers::default(),
                Some(true),
                Some("KEYCODE_K")
            )
            .as_deref(),
            Some("K")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                'K' as u32,
                Modifiers {
                    shift: true,
                    ..Modifiers::default()
                },
                Some(true),
                Some("KEYCODE_K")
            )
            .as_deref(),
            Some("k")
        );
        // When SDK does not report Caps Lock (`None`), preserve system unicode case.
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                'K' as u32,
                Modifiers::default(),
                None,
                Some("KEYCODE_K")
            )
            .as_deref(),
            Some("K")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                0,
                Modifiers {
                    shift: true,
                    ..Modifiers::default()
                },
                Some(false),
                Some("K")
            )
            .as_deref(),
            Some("K")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('k')),
                'k' as u32,
                Modifiers::default(),
                Some(false),
                Some("K")
            )
            .as_deref(),
            Some("k")
        );
        assert_eq!(
            typing_text(
                Some(Key::Char('1')),
                0,
                Modifiers::default(),
                Some(false),
                Some("!")
            )
            .as_deref(),
            Some("!")
        );
        assert_eq!(
            typing_text(None, 0, Modifiers::default(), Some(false), Some("VolumeUp")),
            None
        );
    }

    #[test]
    fn desktop_surface_readiness_waits_for_initial_window_activation_only() {
        use super::desktop_surface_ready_for_input;
        use nsh_core::desktop::WindowState;

        let mut unfocused = WindowState::default();
        unfocused.visible = true;
        unfocused.focused = false;
        let mut hidden = WindowState::default();
        hidden.visible = false;
        hidden.focused = true;
        let mut active = WindowState::default();
        active.visible = true;
        active.focused = true;

        assert!(desktop_surface_ready_for_input(false, None, false));
        assert!(desktop_surface_ready_for_input(
            false,
            Some(unfocused),
            false
        ));
        assert!(!desktop_surface_ready_for_input(true, None, false));
        assert!(!desktop_surface_ready_for_input(
            true,
            Some(unfocused),
            false
        ));
        assert!(!desktop_surface_ready_for_input(true, Some(hidden), false));
        assert!(desktop_surface_ready_for_input(true, Some(active), false));
        // Once activated at least once, temporarily losing focus (e.g. system
        // AlertDialog / ActionSheet) must not block surface geometry queries.
        assert!(desktop_surface_ready_for_input(true, Some(unfocused), true));
        assert!(desktop_surface_ready_for_input(true, None, true));
    }

    #[test]
    fn response_region_percent_combines_hit_slop_and_clip_path() {
        use nsh_core::{ClipInset, EdgeInsets, Points, geometry::Percentage};

        assert_eq!(
            response_region_percent(200.0, 100.0, EdgeInsets::default(), None),
            None
        );
        assert_eq!(
            response_region_percent(0.0, 0.0, EdgeInsets::all(Points(8.0)), None),
            None
        );
        let slop_region =
            response_region_percent(100.0, 50.0, EdgeInsets::all(Points(10.0)), None).unwrap();
        assert!((slop_region[0] - (-10.0)).abs() < 1e-3);
        assert!((slop_region[1] - (-10.0)).abs() < 1e-3);
        assert!((slop_region[2] - 120.0).abs() < 1e-3);
        assert!((slop_region[3] - 140.0).abs() < 1e-3);
        let right_only = ClipInset::new().left(Percentage(0.65));
        let region =
            response_region_percent(260.0, 68.0, EdgeInsets::default(), Some(&right_only.into()))
                .unwrap();
        assert!((region[0] - 169.0).abs() < 1e-3);
        assert!((region[1] - 0.0).abs() < 1e-3);
        assert!((region[2] - 35.0).abs() < 1e-3);
        assert!((region[3] - 100.0).abs() < 1e-3);

        let inset_box = ClipInset::new()
            .top(Points(24.0))
            .right(Points(40.0))
            .bottom(Points(24.0))
            .left(Points(40.0));
        assert_eq!(
            response_region_percent(
                200.0,
                100.0,
                EdgeInsets::all(Points(12.0)),
                Some(&inset_box.into())
            ),
            Some([40.0, 24.0, 60.0, 52.0])
        );

        let collapsed = ClipInset::new().left(Percentage(1.0));
        let empty =
            response_region_percent(200.0, 100.0, EdgeInsets::default(), Some(&collapsed.into()))
                .unwrap();
        assert_eq!(empty[2], 0.0);
        assert_eq!(
            response_region_percent(0.0, 0.0, EdgeInsets::default(), Some(&inset_box.into())),
            Some([0.0, 0.0, 0.0, 0.0])
        );
    }

    #[test]
    fn resolve_pointer_type_maps_mouse_source_and_tool_uniformly() {
        use super::{InputTool, resolve_pointer_type};
        use nsh_core::PointerType;

        assert_eq!(
            resolve_pointer_type(false, InputTool::Mouse),
            PointerType::Mouse
        );
        assert_eq!(
            resolve_pointer_type(false, InputTool::Touchpad),
            PointerType::Mouse
        );
        assert_eq!(resolve_pointer_type(true, InputTool::Pen), PointerType::Pen);
        assert_eq!(
            resolve_pointer_type(true, InputTool::Other),
            PointerType::Mouse
        );
        assert_eq!(
            resolve_pointer_type(false, InputTool::Other),
            PointerType::Touch
        );
    }

    #[test]
    fn touch_bubble_dedup_skips_bubbled_root_without_dropping_real_events() {
        use super::TouchBubbleDedup;
        use nsh_core::TouchPhase;

        let mut dedup = TouchBubbleDedup::default();
        assert!(!dedup.is_duplicate_bubble(1000, TouchPhase::Start, Some(0), 1, 10));
        // Exact same event bubbling from Modal (10) -> ROOT_ID (0) is skipped.
        assert!(dedup.is_duplicate_bubble(1000, TouchPhase::Start, Some(0), 1, 0));
        // Different phase or timestamp on another root is processed normally.
        assert!(!dedup.is_duplicate_bubble(1000, TouchPhase::Move, None, 1, 10));
        assert!(dedup.is_duplicate_bubble(1000, TouchPhase::Move, None, 1, 0));
        assert!(!dedup.is_duplicate_bubble(2000, TouchPhase::Move, None, 1, 0));
        // Same timestamp on the exact same root is never treated as a cross-root bubble.
        assert!(!dedup.is_duplicate_bubble(2000, TouchPhase::Move, None, 1, 0));
        // Zero-timestamp synthetic events are never suppressed.
        assert!(!dedup.is_duplicate_bubble(0, TouchPhase::Start, Some(0), 1, 10));
        assert!(!dedup.is_duplicate_bubble(0, TouchPhase::Start, Some(0), 1, 0));
        // `clear()` resets prior bubble state.
        assert!(!dedup.is_duplicate_bubble(3000, TouchPhase::End, Some(0), 1, 10));
        dedup.clear();
        assert!(!dedup.is_duplicate_bubble(3000, TouchPhase::End, Some(0), 1, 0));
    }

    #[test]
    fn desktop_press_preserves_focus_keeps_composing_input_on_button_press() {
        use super::desktop_press_preserves_focus;

        // Clicking a normal pressable button (`focusable: None`) while composing
        // preserves the `<Input>` focus & preview so `onPress` can commit it.
        assert!(desktop_press_preserves_focus(
            true, true, false, false, None, false, true
        ));
        // Clicking empty space while composing still blurs and clears preview.
        assert!(!desktop_press_preserves_focus(
            true, true, false, false, None, false, false
        ));
        // Explicitly `focusable={true}` controls still blur a composing input.
        assert!(!desktop_press_preserves_focus(
            true,
            true,
            false,
            false,
            Some(true),
            true,
            true
        ));
        // Non-composing input still blurs on normal pressable items so list keys work.
        assert!(!desktop_press_preserves_focus(
            true, false, false, false, None, false, true
        ));
        // `focusable: Some(false)` and text selection always preserve input focus.
        assert!(desktop_press_preserves_focus(
            true,
            false,
            false,
            false,
            Some(false),
            false,
            true
        ));
        assert!(desktop_press_preserves_focus(
            true, false, true, false, None, false, false
        ));
        assert!(desktop_press_preserves_focus(
            true, false, false, true, None, false, false
        ));
        // Non-input focus preservation remains governed by focusable/pressable descendants.
        assert!(desktop_press_preserves_focus(
            false, false, false, false, None, true, false
        ));
        assert!(desktop_press_preserves_focus(
            false, false, false, false, None, false, true
        ));
        assert!(!desktop_press_preserves_focus(
            false, false, false, false, None, false, false
        ));
    }

    #[test]
    fn text_input_for_key_accepts_space_and_shifted_symbols_unlike_typing_text() {
        use super::{text_input_for_key, typing_text};
        use nsh_core::keymap::{Key, Modifiers};
        let none = Modifiers::default();
        let shift = Modifiers {
            shift: true,
            ..Default::default()
        };
        let ctrl = Modifiers {
            ctrl: true,
            ..Default::default()
        };
        assert_eq!(typing_text(Some(Key::Char(' ')), 0, none, None, None), None);
        assert_eq!(
            text_input_for_key(Some(Key::Char(' ')), 0, none, None, None).as_deref(),
            Some(" ")
        );
        assert_eq!(
            text_input_for_key(Some(Key::Char('a')), 0, none, None, None).as_deref(),
            Some("a")
        );
        assert_eq!(
            text_input_for_key(Some(Key::Char('a')), 0, shift, None, None).as_deref(),
            Some("A")
        );
        assert_eq!(
            text_input_for_key(Some(Key::Char('1')), 0, shift, None, None).as_deref(),
            Some("!")
        );
        assert_eq!(
            text_input_for_key(Some(Key::Char('a')), 0, ctrl, None, None),
            None
        );
        assert_eq!(
            text_input_for_key(Some(Key::Enter), 0, none, None, None),
            None
        );
    }

    #[test]
    fn same_mouse_press_time_matches_paired_mouse_and_touch_events() {
        use super::same_mouse_press_time;

        assert!(same_mouse_press_time(100_000_000, 100_000_000));
        assert!(same_mouse_press_time(100_000_000, 105_000_000));
        assert!(same_mouse_press_time(105_000_000, 100_000_000));
        assert!(!same_mouse_press_time(100_000_000, 105_000_001));
        assert!(!same_mouse_press_time(0, 100_000_000));
        assert!(!same_mouse_press_time(100_000_000, 0));
        assert!(!same_mouse_press_time(0, 0));
    }

    #[test]
    fn alt_graph_distinguishes_level3_typing_from_shortcuts() {
        use super::{resolve_alt_graph, switches_to_keyboard_modality, text_input_for_key};
        use nsh_core::keymap::{Key, Modifiers};

        let right_alt = Modifiers {
            alt: true,
            ..Default::default()
        };
        let ctrl_alt = Modifiers {
            ctrl: true,
            alt: true,
            ..Default::default()
        };
        let ctrl_only = Modifiers {
            ctrl: true,
            ..Default::default()
        };

        // German AltGr+Q -> '@' via Right Alt or Ctrl+Alt switches modality to keyboard.
        assert!(resolve_alt_graph(
            Some(Key::Char('q')),
            '@' as u32,
            Some("KEYCODE_Q"),
            right_alt,
            true
        ));
        assert!(resolve_alt_graph(
            Some(Key::Char('q')),
            0,
            Some("@"),
            right_alt,
            true
        ));
        assert!(resolve_alt_graph(
            Some(Key::Char('q')),
            '@' as u32,
            Some("KEYCODE_Q"),
            ctrl_alt,
            false
        ));
        // German AltGr+E -> '€', AltGr+7 -> '{', AltGr+Minus -> '\\', ISO key -> '|'.
        assert!(resolve_alt_graph(
            Some(Key::Char('e')),
            '€' as u32,
            None,
            right_alt,
            true
        ));
        assert!(resolve_alt_graph(
            Some(Key::Char('7')),
            '{' as u32,
            None,
            right_alt,
            true
        ));
        assert!(resolve_alt_graph(
            Some(Key::Char('-')),
            '\\' as u32,
            None,
            right_alt,
            true
        ));
        assert!(resolve_alt_graph(None, '|' as u32, None, right_alt, true));

        let altgr_mods = Modifiers {
            alt: true,
            alt_graph: true,
            ..Default::default()
        };
        assert!(!altgr_mods.holds_shortcut());
        assert!(switches_to_keyboard_modality(1, false, altgr_mods));
        assert_eq!(
            text_input_for_key(
                Some(Key::Char('q')),
                '@' as u32,
                altgr_mods,
                Some(false),
                Some("KEYCODE_Q")
            )
            .as_deref(),
            Some("@")
        );

        // Right Alt shortcuts on US layout (same letter or no printable output) stay shortcuts.
        assert!(!resolve_alt_graph(
            Some(Key::Char('k')),
            'K' as u32,
            Some("KEYCODE_K"),
            right_alt,
            true
        ));
        assert!(!resolve_alt_graph(
            Some(Key::Char('k')),
            0,
            Some("K"),
            right_alt,
            true
        ));
        assert!(!resolve_alt_graph(
            Some(Key::Char('k')),
            0,
            Some("KEYCODE_K"),
            right_alt,
            true
        ));
        assert!(!resolve_alt_graph(
            Some(Key::Left),
            0,
            Some("KEYCODE_DPAD_LEFT"),
            right_alt,
            true
        ));
        // US Shift+RightAlt+2 ('@' is the US shifted symbol of '2') stays a shortcut.
        assert!(!resolve_alt_graph(
            Some(Key::Char('2')),
            '@' as u32,
            None,
            Modifiers {
                alt: true,
                shift: true,
                ..Default::default()
            },
            true
        ));
        // German AltGr+2 -> '²' (unshifted) is AltGr.
        assert!(resolve_alt_graph(
            Some(Key::Char('2')),
            '²' as u32,
            None,
            right_alt,
            true
        ));

        // Left Alt alone, Ctrl alone, or Meta chords are never AltGr.
        assert!(!resolve_alt_graph(
            Some(Key::Char('q')),
            '@' as u32,
            None,
            right_alt,
            false
        ));
        assert!(!resolve_alt_graph(
            Some(Key::Char('c')),
            0x03,
            Some("KEYCODE_C"),
            ctrl_only,
            false
        ));
        assert!(!resolve_alt_graph(
            Some(Key::Char('q')),
            '@' as u32,
            None,
            Modifiers {
                alt: true,
                cmd: true,
                ..Default::default()
            },
            true
        ));

        // Genuine shortcuts preserve pointer modality; plain keys and Shift+arrows switch.
        assert!(!switches_to_keyboard_modality(1, false, ctrl_only));
        assert!(!switches_to_keyboard_modality(1, false, right_alt));
        assert!(!switches_to_keyboard_modality(
            1,
            true,
            Modifiers::default()
        ));
        assert!(!switches_to_keyboard_modality(
            2,
            false,
            Modifiers::default()
        ));
        assert!(switches_to_keyboard_modality(
            1,
            false,
            Modifiers::default()
        ));
        assert!(switches_to_keyboard_modality(
            1,
            false,
            Modifiers {
                shift: true,
                ..Default::default()
            }
        ));
    }

    #[test]
    fn match_typed_keymap_and_altgr_space() {
        use super::match_typed_keymap;
        use nsh_core::keymap::{
            Key, KeyBinding, KeyFocus, KeyMatch, Keymap, Keystroke, Modifiers, When,
        };

        let placeholder = Keystroke::parse_with("a", false).unwrap();
        let table = Keymap::new(vec![]).with_typed(vec![
            KeyBinding::new(10, placeholder, When::NotEditing, false),
            KeyBinding::new(20, placeholder, When::Always, true).in_window(7),
        ]);
        let idle = KeyFocus::default();
        let mut editing = KeyFocus::default();
        editing.editing = true;

        assert_eq!(
            match_typed_keymap(
                &table,
                KeyMatch::None,
                nsh_core::ROOT_ID,
                Some(Key::Char('k')),
                'K' as u32,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_K"),
                idle,
                false,
            ),
            Some((KeyMatch::Fire(10), "k".into()))
        );
        assert_eq!(
            match_typed_keymap(
                &table,
                KeyMatch::Notify(99),
                nsh_core::ROOT_ID,
                Some(Key::Char('k')),
                'K' as u32,
                Modifiers::default(),
                Some(false),
                Some("KEYCODE_K"),
                idle,
                false,
            ),
            None
        );
        assert_eq!(
            match_typed_keymap(
                &table,
                KeyMatch::None,
                7,
                Some(Key::Char('k')),
                'k' as u32,
                Modifiers::default(),
                Some(false),
                None,
                editing,
                true,
            ),
            Some((KeyMatch::Fire(20), "k".into()))
        );
        // Plain space is ignored, while AltGr+Space (NBSP U+00A0) produces typed text.
        assert_eq!(
            super::typing_text(
                Some(Key::Char(' ')),
                ' ' as u32,
                Modifiers::default(),
                Some(false),
                Some(" "),
            ),
            None
        );
        assert!(super::resolve_alt_graph(
            Some(Key::Char(' ')),
            0x00A0,
            Some("KEYCODE_SPACE"),
            Modifiers {
                alt: true,
                ..Default::default()
            },
            true,
        ));
        assert_eq!(
            super::typing_text(
                Some(Key::Char(' ')),
                0x00A0,
                Modifiers {
                    alt: true,
                    alt_graph: true,
                    ..Default::default()
                },
                Some(false),
                Some("KEYCODE_SPACE"),
            )
            .as_deref(),
            Some("\u{00a0}")
        );
    }
}
