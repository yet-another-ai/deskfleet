//! Shortcut chord serialization.

#[cfg(any(test, not(target_os = "android")))]
use deskfleet_input::InputEvent;

/// One shortcut chord: earlier codes are held while the last is pressed.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) fn chord_events(codes: &[impl AsRef<str>]) -> Vec<InputEvent> {
    let key = |code: &str, pressed| InputEvent::Key {
        code: code.into(),
        pressed,
        repeat: false,
    };
    let mut events = vec![InputEvent::ReleaseAll];
    events.extend(codes.iter().map(|code| key(code.as_ref(), true)));
    events.extend(codes.iter().rev().map(|code| key(code.as_ref(), false)));
    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_chords_release_in_reverse_order() {
        let events = chord_events(&["ControlLeft", "ShiftLeft", "Escape"]);
        let pressed = |code: &str, pressed| InputEvent::Key {
            code: code.into(),
            pressed,
            repeat: false,
        };
        assert_eq!(
            events,
            [
                InputEvent::ReleaseAll,
                pressed("ControlLeft", true),
                pressed("ShiftLeft", true),
                pressed("Escape", true),
                pressed("Escape", false),
                pressed("ShiftLeft", false),
                pressed("ControlLeft", false),
            ]
        );
    }
}
