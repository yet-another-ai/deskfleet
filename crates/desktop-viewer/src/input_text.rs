//! Committed mobile IME text uses the existing bounded clipboard contract,
//! except secure password fields which inject layout-independent Unicode text
//! directly and never write to the remote clipboard.

use deskfleet_input::{InputEvent, MAX_TEXT_BYTES};
use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize)]
pub(crate) enum PasteCode {
    ControlLeft,
    MetaLeft,
}

fn key(code: &str, pressed: bool) -> InputEvent {
    InputEvent::Key {
        code: code.into(),
        pressed,
        repeat: false,
    }
}

/// Mobile IMEs clear their local held-input state when submitting a text commit.
/// Keep the matching remote release in the input queue even if the text is rejected.
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
pub(crate) fn mobile_commit_events(
    text: String,
    code: PasteCode,
    shift: bool,
    secure: bool,
) -> Vec<InputEvent> {
    commit_events(text, code, shift, secure).unwrap_or_else(|| vec![InputEvent::ReleaseAll])
}

/// Translate committed text into either layout-independent direct text
/// injection (for secure password inputs) or an ordered clipboard + paste batch.
pub(crate) fn commit_events(
    text: String,
    code: PasteCode,
    shift: bool,
    secure: bool,
) -> Option<Vec<InputEvent>> {
    if secure {
        secure_text_events(&text)
    } else {
        paste_events(text, code, shift)
    }
}

/// Map a printable ASCII character (plus Tab/Enter) to its US-layout physical
/// DOM key code and whether `ShiftLeft` must be held.
fn ascii_physical_key(ch: char) -> Option<(&'static str, bool)> {
    let pair = match ch {
        'a' => ("KeyA", false),
        'b' => ("KeyB", false),
        'c' => ("KeyC", false),
        'd' => ("KeyD", false),
        'e' => ("KeyE", false),
        'f' => ("KeyF", false),
        'g' => ("KeyG", false),
        'h' => ("KeyH", false),
        'i' => ("KeyI", false),
        'j' => ("KeyJ", false),
        'k' => ("KeyK", false),
        'l' => ("KeyL", false),
        'm' => ("KeyM", false),
        'n' => ("KeyN", false),
        'o' => ("KeyO", false),
        'p' => ("KeyP", false),
        'q' => ("KeyQ", false),
        'r' => ("KeyR", false),
        's' => ("KeyS", false),
        't' => ("KeyT", false),
        'u' => ("KeyU", false),
        'v' => ("KeyV", false),
        'w' => ("KeyW", false),
        'x' => ("KeyX", false),
        'y' => ("KeyY", false),
        'z' => ("KeyZ", false),
        'A' => ("KeyA", true),
        'B' => ("KeyB", true),
        'C' => ("KeyC", true),
        'D' => ("KeyD", true),
        'E' => ("KeyE", true),
        'F' => ("KeyF", true),
        'G' => ("KeyG", true),
        'H' => ("KeyH", true),
        'I' => ("KeyI", true),
        'J' => ("KeyJ", true),
        'K' => ("KeyK", true),
        'L' => ("KeyL", true),
        'M' => ("KeyM", true),
        'N' => ("KeyN", true),
        'O' => ("KeyO", true),
        'P' => ("KeyP", true),
        'Q' => ("KeyQ", true),
        'R' => ("KeyR", true),
        'S' => ("KeyS", true),
        'T' => ("KeyT", true),
        'U' => ("KeyU", true),
        'V' => ("KeyV", true),
        'W' => ("KeyW", true),
        'X' => ("KeyX", true),
        'Y' => ("KeyY", true),
        'Z' => ("KeyZ", true),
        '0' => ("Digit0", false),
        '1' => ("Digit1", false),
        '2' => ("Digit2", false),
        '3' => ("Digit3", false),
        '4' => ("Digit4", false),
        '5' => ("Digit5", false),
        '6' => ("Digit6", false),
        '7' => ("Digit7", false),
        '8' => ("Digit8", false),
        '9' => ("Digit9", false),
        '!' => ("Digit1", true),
        '@' => ("Digit2", true),
        '#' => ("Digit3", true),
        '$' => ("Digit4", true),
        '%' => ("Digit5", true),
        '^' => ("Digit6", true),
        '&' => ("Digit7", true),
        '*' => ("Digit8", true),
        '(' => ("Digit9", true),
        ')' => ("Digit0", true),
        ' ' => ("Space", false),
        '-' => ("Minus", false),
        '_' => ("Minus", true),
        '=' => ("Equal", false),
        '+' => ("Equal", true),
        '[' => ("BracketLeft", false),
        '{' => ("BracketLeft", true),
        ']' => ("BracketRight", false),
        '}' => ("BracketRight", true),
        '\\' => ("Backslash", false),
        '|' => ("Backslash", true),
        ';' => ("Semicolon", false),
        ':' => ("Semicolon", true),
        '\'' => ("Quote", false),
        '"' => ("Quote", true),
        '`' => ("Backquote", false),
        '~' => ("Backquote", true),
        ',' => ("Comma", false),
        '<' => ("Comma", true),
        '.' => ("Period", false),
        '>' => ("Period", true),
        '/' => ("Slash", false),
        '?' => ("Slash", true),
        '\t' => ("Tab", false),
        '\n' | '\r' => ("Enter", false),
        _ => return None,
    };
    Some(pair)
}

/// Convert secure password text into bounded, layout-independent direct text
/// events without touching the remote clipboard. Preserves all non-ASCII
/// characters and non-US keyboard layout symbols.
pub(crate) fn secure_text_events(text: &str) -> Option<Vec<InputEvent>> {
    let text = crate::clipboard::sanitize(text)?;
    let mut events = vec![InputEvent::ReleaseAll];
    let mut chunk_start = 0;
    for (idx, ch) in text.char_indices() {
        let next_end = idx + ch.len_utf8();
        if next_end - chunk_start > MAX_TEXT_BYTES && idx > chunk_start {
            events.push(InputEvent::Text {
                text: text[chunk_start..idx].to_owned(),
            });
            chunk_start = idx;
        }
    }
    if chunk_start < text.len() {
        events.push(InputEvent::Text {
            text: text[chunk_start..].to_owned(),
        });
    }
    (events.len() > 1).then_some(events)
}

/// Fallback for legacy 0.33/0.34 JSON hosts that lack `InputEvent::Text`:
/// convert printable ASCII characters into physical keystroke events without
/// touching the remote clipboard.
pub(crate) fn legacy_secure_key_events(text: &str) -> Vec<InputEvent> {
    let Some(text) = crate::clipboard::sanitize(text) else {
        return Vec::new();
    };
    let mut events = Vec::new();
    let mut shift_down = false;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' && chars.peek() == Some(&'\n') {
            continue;
        }
        let Some((code, shifted)) = ascii_physical_key(ch) else {
            continue;
        };
        if shifted != shift_down {
            events.push(key("ShiftLeft", shifted));
            shift_down = shifted;
        }
        events.push(key(code, true));
        events.push(key(code, false));
    }
    if shift_down {
        events.push(key("ShiftLeft", false));
    }
    events
}

/// The paste chord waits for its clipboard sequence across the two channels.
/// A sticky Hacker Keyboard modifier must not modify the paste.
pub(crate) fn paste_events(text: String, code: PasteCode, shift: bool) -> Option<Vec<InputEvent>> {
    let text = crate::clipboard::sanitize(&text)?;
    let code = match code {
        PasteCode::ControlLeft => "ControlLeft",
        PasteCode::MetaLeft => "MetaLeft",
    };
    let mut events = vec![
        InputEvent::ReleaseAll,
        InputEvent::Clipboard { text },
        key(code, true),
    ];
    if shift {
        events.push(key("ShiftLeft", true));
    }
    events.extend([key("KeyV", true), key("KeyV", false)]);
    if shift {
        events.push(key("ShiftLeft", false));
    }
    events.push(key(code, false));
    Some(events)
}

#[cfg(test)]
mod tests {
    use super::*;
    use deskfleet_input::MAX_CLIPBOARD_BYTES;

    #[test]
    fn composed_unicode_is_pasted_after_releasing_sticky_modifiers() {
        let events = mobile_commit_events("你好👋\0".into(), PasteCode::MetaLeft, false, false);
        assert_eq!(events[0], InputEvent::ReleaseAll);
        assert_eq!(
            events[1],
            InputEvent::Clipboard {
                text: "你好👋".into()
            }
        );
        for (event, (code, pressed)) in events[2..].iter().zip([
            ("MetaLeft", true),
            ("KeyV", true),
            ("KeyV", false),
            ("MetaLeft", false),
        ]) {
            assert_eq!(
                event,
                &InputEvent::Key {
                    code: code.into(),
                    pressed,
                    repeat: false
                }
            );
        }
    }

    #[test]
    fn text_is_bounded_in_utf8_bytes_and_empty_commits_do_nothing() {
        assert!(paste_events("\0".into(), PasteCode::ControlLeft, false).is_none());
        assert!(
            paste_events(
                "a".repeat(MAX_CLIPBOARD_BYTES),
                PasteCode::ControlLeft,
                false
            )
            .is_some()
        );
        assert!(
            paste_events(
                "你".repeat(MAX_CLIPBOARD_BYTES / 3 + 1),
                PasteCode::ControlLeft,
                false
            )
            .is_none()
        );
    }

    #[test]
    fn rejected_mobile_commits_only_release_held_input() {
        for rejected in [String::from("\0"), "你".repeat(MAX_CLIPBOARD_BYTES / 3 + 1)] {
            assert_eq!(
                mobile_commit_events(rejected, PasteCode::ControlLeft, true, false),
                [InputEvent::ReleaseAll]
            );
        }
    }

    #[test]
    fn terminal_paste_releases_shift_and_control_after_pasting() {
        let events = paste_events("ls".into(), PasteCode::ControlLeft, true).unwrap();
        let keys: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                InputEvent::Key { code, pressed, .. } => Some((code.as_str(), *pressed)),
                _ => None,
            })
            .collect();
        assert_eq!(
            keys,
            [
                ("ControlLeft", true),
                ("ShiftLeft", true),
                ("KeyV", true),
                ("KeyV", false),
                ("ShiftLeft", false),
                ("ControlLeft", false)
            ]
        );
    }

    #[test]
    fn secure_commits_emit_direct_text_without_touching_clipboard() {
        let events = mobile_commit_events("aBC1!~".into(), PasteCode::MetaLeft, false, true);
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, InputEvent::Clipboard { .. }))
        );
        assert_eq!(
            events,
            [
                InputEvent::ReleaseAll,
                InputEvent::Text {
                    text: "aBC1!~".into()
                },
            ]
        );
    }

    #[test]
    fn legacy_secure_fallback_covers_every_printable_ascii_char_and_never_pastes_non_ascii() {
        for byte in 0x20u8..=0x7eu8 {
            let ch = char::from(byte);
            assert!(
                ascii_physical_key(ch).is_some(),
                "missing physical key mapping for ASCII {ch:?} (0x{byte:02x})"
            );
        }
        assert!(legacy_secure_key_events("密码").is_empty());
        // CRLF produces a single Enter press.
        assert_eq!(
            legacy_secure_key_events("x\r\n"),
            [
                key("KeyX", true),
                key("KeyX", false),
                key("Enter", true),
                key("Enter", false),
            ]
        );
        let keys: Vec<_> = legacy_secure_key_events("aBC1!~")
            .into_iter()
            .map(|event| match event {
                InputEvent::Key { code, pressed, .. } => (code, pressed),
                other => panic!("unexpected non-key event: {other:?}"),
            })
            .collect();
        assert_eq!(
            keys,
            [
                ("KeyA".into(), true),
                ("KeyA".into(), false),
                ("ShiftLeft".into(), true),
                ("KeyB".into(), true),
                ("KeyB".into(), false),
                ("KeyC".into(), true),
                ("KeyC".into(), false),
                ("ShiftLeft".into(), false),
                ("Digit1".into(), true),
                ("Digit1".into(), false),
                ("ShiftLeft".into(), true),
                ("Digit1".into(), true),
                ("Digit1".into(), false),
                ("Backquote".into(), true),
                ("Backquote".into(), false),
                ("ShiftLeft".into(), false),
            ]
        );
    }

    #[test]
    fn repro_secure_commit_preserves_non_ascii_and_avoids_hardcoded_us_qwerty_symbols() {
        let events = mobile_commit_events("密码é@-/zy".into(), PasteCode::MetaLeft, false, true);
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, InputEvent::Clipboard { .. })),
            "secure password commit must never touch clipboard"
        );
        assert_eq!(
            events,
            [
                InputEvent::ReleaseAll,
                InputEvent::Text {
                    text: "密码é@-/zy".into()
                },
            ]
        );

        // Long Unicode password splits cleanly on UTF-8 char boundaries <= MAX_TEXT_BYTES.
        let long = "密".repeat(400); // 1200 UTF-8 bytes
        let chunked = secure_text_events(&long).unwrap();
        assert_eq!(chunked[0], InputEvent::ReleaseAll);
        let mut reassembled = String::new();
        for event in &chunked[1..] {
            match event {
                InputEvent::Text { text } => {
                    assert!(text.len() <= MAX_TEXT_BYTES);
                    reassembled.push_str(text);
                }
                other => panic!("unexpected event: {other:?}"),
            }
        }
        assert_eq!(reassembled, long);
    }
}
