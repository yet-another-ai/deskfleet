use std::cell::{Cell, RefCell};
use std::rc::Rc;

use super::*;
use crate::InputError;

#[derive(Clone, Default)]
struct Fake {
    events: Rc<RefCell<Vec<String>>>,
    fail_release: Rc<RefCell<bool>>,
    fail_button_release: Rc<Cell<bool>>,
    key_error: Rc<RefCell<Option<InputError>>>,
    desktop_changed: Rc<Cell<bool>>,
    fail_prepare: Rc<Cell<bool>>,
    clipboard: Rc<RefCell<Option<String>>>,
    clipboard_unsupported: Rc<Cell<bool>>,
    clipboard_busy: Rc<Cell<bool>>,
    clipboard_changed: Rc<Cell<bool>>,
    text_input_focus: Rc<Cell<Option<TextInputFocus>>>,
    pointer_in_focused: Rc<Cell<Option<bool>>>,
}

impl Backend for Fake {
    fn prepare(&mut self) -> Result<bool> {
        if self.fail_prepare.get() {
            return Err(InputError::Platform("bind input desktop failed".into()));
        }
        Ok(self.desktop_changed.replace(false))
    }
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<()> {
        self.events.borrow_mut().push(format!("move {x} {y}"));
        Ok(())
    }
    fn button(&mut self, button: u8, pressed: bool) -> Result<()> {
        self.events
            .borrow_mut()
            .push(format!("button {button} {pressed}"));
        if !pressed && self.fail_button_release.get() {
            return Err(InputError::Platform("button release failed".into()));
        }
        Ok(())
    }
    fn wheel(&mut self, dx: f64, dy: f64) -> Result<()> {
        self.events.borrow_mut().push(format!("wheel {dx} {dy}"));
        Ok(())
    }
    fn key(&mut self, code: &str, pressed: bool, repeat: bool) -> Result<()> {
        if matches!(code, "AudioVolumeUp" | "MediaPlayPause") {
            return Err(InputError::UnsupportedKey);
        }
        if let Some(error) = self.key_error.borrow_mut().take() {
            return Err(error);
        }
        self.events
            .borrow_mut()
            .push(format!("key {code} {pressed} {repeat}"));
        if !pressed && *self.fail_release.borrow() {
            return Err(InputError::Platform("release failed".into()));
        }
        Ok(())
    }
    fn text(&mut self, text: &str) -> Result<()> {
        self.events.borrow_mut().push(format!("text {text}"));
        Ok(())
    }
    fn set_clipboard(&mut self, text: &str) -> Result<()> {
        if self.clipboard_unsupported.get() {
            return Err(InputError::Unsupported("clipboard sharing"));
        }
        if self.clipboard_busy.get() {
            return Err(InputError::Platform("open clipboard failed".into()));
        }
        self.events.borrow_mut().push(format!("clipboard {text}"));
        *self.clipboard.borrow_mut() = Some(text.to_owned());
        Ok(())
    }
    fn poll_clipboard(&mut self) -> Result<Option<String>> {
        Ok(self.clipboard.borrow().clone())
    }
    fn clipboard_unchanged(&self) -> bool {
        !self.clipboard_changed.get()
    }
    fn poll_text_input_focus(&mut self) -> Option<TextInputFocus> {
        self.text_input_focus.get()
    }
    fn pointer_in_focused_text_input(&mut self) -> Option<bool> {
        self.pointer_in_focused.get()
    }
}

#[test]
fn desktop_change_releases_old_controls_before_new_input_and_ignores_stale_repeat() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ShiftLeft", true, false)).unwrap();
    controller
        .handle(InputEvent::PointerButton {
            button: 0,
            pressed: true,
            x: 0.5,
            y: 0.5,
        })
        .unwrap();
    fake.desktop_changed.set(true);
    controller.refresh_desktop().unwrap();
    controller.handle(key("ShiftLeft", true, true)).unwrap();
    controller.handle(key("KeyA", true, false)).unwrap();
    assert_eq!(
        *fake.events.borrow(),
        [
            "key ShiftLeft true false",
            "move 0.5 0.5",
            "button 0 true",
            "key ShiftLeft false false",
            "button 0 false",
            "key KeyA true false",
        ]
    );
    assert_eq!(controller.keys, ["KeyA"]);
    assert!(controller.buttons.is_empty());
}

#[test]
fn desktop_change_retries_failed_release_before_accepting_new_input() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ControlLeft", true, false)).unwrap();
    fake.desktop_changed.set(true);
    *fake.fail_release.borrow_mut() = true;
    assert!(controller.refresh_desktop().is_err());
    assert!(controller.desktop_reset_pending);
    *fake.fail_release.borrow_mut() = false;
    controller.handle(key("KeyA", true, false)).unwrap();
    assert_eq!(
        *fake.events.borrow(),
        [
            "key ControlLeft true false",
            "key ControlLeft false false",
            "key ControlLeft false false",
            "key KeyA true false",
        ]
    );
    assert!(!controller.desktop_reset_pending);
}

#[test]
fn secure_attention_releases_controls_and_reports_unsupported_backends() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ControlLeft", true, false)).unwrap();
    assert!(matches!(
        controller.handle(InputEvent::SecureAttention),
        Err(InputError::Unsupported(_))
    ));
    assert_eq!(
        *fake.events.borrow(),
        ["key ControlLeft true false", "key ControlLeft false false"]
    );
    assert_eq!(
        serde_json::to_string(&InputEvent::SecureAttention).unwrap(),
        r#"{"type":"secureAttention"}"#
    );
}

fn key(code: &str, pressed: bool, repeat: bool) -> InputEvent {
    InputEvent::Key {
        code: code.into(),
        pressed,
        repeat,
    }
}

#[test]
fn blur_releases_only_remote_inputs_and_ignores_late_repeats() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ShiftLeft", false, false)).unwrap();
    controller.handle(key("ControlLeft", true, false)).unwrap();
    controller.handle(key("KeyA", true, false)).unwrap();
    controller.handle(key("KeyA", true, false)).unwrap();
    controller.handle(key("KeyA", true, true)).unwrap();
    controller.handle(InputEvent::ReleaseAll).unwrap();
    controller.handle(key("KeyA", true, true)).unwrap();
    controller.handle(key("KeyA", false, false)).unwrap();
    controller.release_all().unwrap();
    assert_eq!(
        *fake.events.borrow(),
        [
            "key ControlLeft true false",
            "key KeyA true false",
            "key KeyA true true",
            "key KeyA false false",
            "key ControlLeft false false",
        ]
    );
}

#[test]
fn unmapped_keys_preserve_held_inputs_and_allow_subsequent_input() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ControlLeft", true, false)).unwrap();
    controller.handle(key("KeyA", true, false)).unwrap();
    controller
        .handle(InputEvent::PointerButton {
            button: 0,
            pressed: true,
            x: 0.5,
            y: 0.5,
        })
        .unwrap();

    for code in ["AudioVolumeUp", "MediaPlayPause"] {
        controller.handle(key(code, true, false)).unwrap();
        controller.handle(key(code, true, true)).unwrap();
        controller.handle(key(code, false, false)).unwrap();
        assert_eq!(controller.keys, ["ControlLeft", "KeyA"]);
        assert_eq!(controller.buttons, [0]);
    }

    controller.handle(key("KeyA", true, true)).unwrap();
    controller.handle(key("KeyA", false, false)).unwrap();
    controller.handle(key("KeyB", true, false)).unwrap();
    controller.handle(key("KeyB", false, false)).unwrap();
    controller.release_all().unwrap();
    assert_eq!(
        *fake.events.borrow(),
        [
            "key ControlLeft true false",
            "key KeyA true false",
            "move 0.5 0.5",
            "button 0 true",
            "key KeyA true true",
            "key KeyA false false",
            "key KeyB true false",
            "key KeyB false false",
            "key ControlLeft false false",
            "button 0 false",
        ]
    );
}

#[test]
fn click_carries_its_position_and_drop_ends_drag() {
    let fake = Fake::default();
    {
        let mut controller = Controller::new(fake.clone());
        controller
            .handle(InputEvent::PointerButton {
                button: 0,
                pressed: true,
                x: 0.25,
                y: 0.75,
            })
            .unwrap();
        controller
            .handle(InputEvent::PointerMove { x: 0.5, y: 0.5 })
            .unwrap();
    }
    assert_eq!(
        *fake.events.borrow(),
        [
            "move 0.25 0.75",
            "button 0 true",
            "move 0.5 0.5",
            "button 0 false",
        ]
    );
}

#[test]
fn malformed_input_releases_pressed_keys_without_injecting_coordinates() {
    for event in [
        InputEvent::PointerMove {
            x: f64::NAN,
            y: 0.5,
        },
        InputEvent::PointerMove { x: 0.5, y: -0.01 },
        InputEvent::Wheel {
            delta_x: 0.0,
            delta_y: f64::INFINITY,
        },
        InputEvent::Wheel {
            delta_x: 10_001.0,
            delta_y: 0.0,
        },
        InputEvent::PointerButton {
            button: 5,
            pressed: true,
            x: 0.5,
            y: 0.5,
        },
        key("", true, false),
        key(&"A".repeat(33), true, false),
        InputEvent::Clipboard {
            text: String::new(),
        },
        InputEvent::Clipboard {
            text: "x".repeat(crate::MAX_CLIPBOARD_BYTES + 1),
        },
    ] {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone());
        controller.handle(key("AltLeft", true, false)).unwrap();
        assert!(controller.handle(event).is_err());
        assert_eq!(
            *fake.events.borrow(),
            ["key AltLeft true false", "key AltLeft false false"]
        );
    }
}

#[test]
fn platform_key_errors_still_fail_and_release_held_inputs() {
    for error in [
        InputError::Unsupported("this operating system"),
        InputError::PermissionDenied,
        InputError::Platform("injection failed".into()),
    ] {
        let expected = error.to_string();
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone());
        controller.handle(key("ControlLeft", true, false)).unwrap();
        *fake.key_error.borrow_mut() = Some(error);
        assert_eq!(
            controller
                .handle(key("KeyA", true, false))
                .unwrap_err()
                .to_string(),
            expected
        );
        assert!(controller.keys.is_empty());
        assert_eq!(
            *fake.events.borrow(),
            ["key ControlLeft true false", "key ControlLeft false false"]
        );
    }
}

#[test]
fn cleanup_attempts_all_keys_and_buttons_and_retries_failed_releases() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ControlLeft", true, false)).unwrap();
    controller.handle(key("KeyC", true, false)).unwrap();
    controller
        .handle(InputEvent::PointerButton {
            button: 2,
            pressed: true,
            x: 0.0,
            y: 1.0,
        })
        .unwrap();
    *fake.fail_release.borrow_mut() = true;
    assert!(controller.release_all().is_err());
    assert_eq!(controller.keys, ["ControlLeft", "KeyC"]);
    assert!(controller.buttons.is_empty());
    *fake.fail_release.borrow_mut() = false;
    controller.release_all().unwrap();
    assert!(controller.keys.is_empty());
    assert_eq!(
        &fake.events.borrow()[4..],
        [
            "key KeyC false false",
            "key ControlLeft false false",
            "button 2 false",
            "key KeyC false false",
            "key ControlLeft false false",
        ]
    );
}

#[test]
fn rejected_input_retries_failed_cleanup_before_new_input_or_during_idle_refresh() {
    for idle_refresh in [false, true] {
        let fake = Fake::default();
        let mut controller = Controller::new(fake.clone());
        controller.handle(key("ShiftLeft", true, false)).unwrap();
        controller
            .handle(InputEvent::PointerButton {
                button: 2,
                pressed: true,
                x: 0.5,
                y: 0.5,
            })
            .unwrap();
        fake.events.borrow_mut().clear();
        *fake.fail_release.borrow_mut() = true;
        fake.fail_button_release.set(true);
        *fake.key_error.borrow_mut() = Some(InputError::Unsupported("key injection"));
        assert!(matches!(
            controller.handle(key("KeyA", true, false)),
            Err(InputError::Unsupported("key injection"))
        ));
        assert_eq!(controller.keys, ["ShiftLeft"]);
        assert_eq!(controller.buttons, [2]);
        let movement = InputEvent::PointerMove { x: 0.25, y: 0.75 };
        assert!(controller.handle(movement.clone()).is_err());
        assert!(
            fake.events
                .borrow()
                .iter()
                .all(|event| !event.starts_with("move "))
        );

        *fake.fail_release.borrow_mut() = false;
        fake.fail_button_release.set(false);
        fake.events.borrow_mut().clear();
        if idle_refresh {
            controller.refresh_desktop().unwrap();
            assert!(controller.keys.is_empty());
            assert!(controller.buttons.is_empty());
        }
        controller.handle(movement).unwrap();
        assert!(controller.keys.is_empty());
        assert!(controller.buttons.is_empty());
        assert_eq!(
            *fake.events.borrow(),
            [
                "key ShiftLeft false false",
                "button 2 false",
                "move 0.25 0.75",
            ]
        );
    }
}

fn held_inputs(fake: &Fake) -> Controller<Fake> {
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ControlLeft", true, false)).unwrap();
    controller.handle(key("KeyC", true, false)).unwrap();
    controller
        .handle(InputEvent::PointerButton {
            button: 2,
            pressed: true,
            x: 0.0,
            y: 1.0,
        })
        .unwrap();
    fake.events.borrow_mut().clear();
    controller
}

#[test]
fn explicit_cleanup_and_drop_release_held_inputs_when_desktop_binding_fails() {
    for dropping in [false, true] {
        let fake = Fake::default();
        let mut controller = held_inputs(&fake);
        fake.fail_prepare.set(true);
        if dropping {
            drop(controller);
        } else {
            assert_eq!(
                controller.release_all().unwrap_err().to_string(),
                "desktop input failed: bind input desktop failed"
            );
            assert!(controller.keys.is_empty());
            assert!(controller.buttons.is_empty());
        }
        assert_eq!(
            *fake.events.borrow(),
            [
                "key KeyC false false",
                "key ControlLeft false false",
                "button 2 false",
            ]
        );
    }
}

#[test]
fn desktop_binding_failure_rejects_new_input_but_releases_held_inputs() {
    let fake = Fake::default();
    let mut controller = held_inputs(&fake);
    fake.fail_prepare.set(true);
    assert_eq!(
        controller
            .handle(key("KeyA", true, false))
            .unwrap_err()
            .to_string(),
        "desktop input failed: bind input desktop failed"
    );
    assert!(controller.keys.is_empty());
    assert!(controller.buttons.is_empty());
    assert_eq!(
        *fake.events.borrow(),
        [
            "key KeyC false false",
            "key ControlLeft false false",
            "button 2 false",
        ]
    );
}

#[test]
fn desktop_binding_failure_preserves_failed_releases_for_retry() {
    let fake = Fake::default();
    let mut controller = held_inputs(&fake);
    controller.desktop_reset_pending = true;
    fake.fail_prepare.set(true);
    *fake.fail_release.borrow_mut() = true;
    assert!(controller.release_all().is_err());
    assert_eq!(controller.keys, ["ControlLeft", "KeyC"]);
    assert!(controller.buttons.is_empty());
    assert!(controller.desktop_reset_pending);
    *fake.fail_release.borrow_mut() = false;
    assert!(controller.release_all().is_err());
    assert!(controller.keys.is_empty());
    assert!(!controller.desktop_reset_pending);
    assert_eq!(
        *fake.events.borrow(),
        [
            "key KeyC false false",
            "key ControlLeft false false",
            "button 2 false",
            "key KeyC false false",
            "key ControlLeft false false",
        ]
    );
}

#[test]
fn wire_contract_rejects_extra_fields_and_uses_physical_keys() {
    assert_eq!(
        serde_json::from_str::<InputEvent>(r#"{"type":"key","code":"KeyZ","pressed":true}"#)
            .unwrap(),
        key("KeyZ", true, false)
    );
    assert_eq!(
        serde_json::from_str::<InputEvent>(r#"{"type":"wheel","deltaX":2.5,"deltaY":-4}"#).unwrap(),
        InputEvent::Wheel {
            delta_x: 2.5,
            delta_y: -4.0
        }
    );
    assert!(
        serde_json::from_str::<InputEvent>(
            r#"{"type":"key","code":"KeyA","pressed":true,"displayId":99}"#
        )
        .is_err()
    );
    assert!(
        serde_json::from_str::<InputEvent>(
            r#"{"type":"pointerButton","button":-1,"pressed":true,"x":0,"y":0}"#
        )
        .is_err()
    );
}

#[test]
fn exclusive_lease_is_reusable_after_drop() {
    let lease = crate::ControlLease::acquire().unwrap();
    assert!(matches!(
        crate::ControlLease::acquire(),
        Err(InputError::Busy)
    ));
    drop(lease);
    assert!(crate::ControlLease::acquire().is_ok());
}

#[test]
fn cleanup_on_a_new_desktop_forgets_the_previous_clipboard() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    let copy = InputEvent::Clipboard {
        text: "same text".into(),
    };
    controller.handle(copy.clone()).unwrap();
    fake.desktop_changed.set(true);
    *fake.clipboard.borrow_mut() = None;
    controller.release_all().unwrap();
    controller.handle(copy).unwrap();
    assert_eq!(fake.clipboard.borrow().as_deref(), Some("same text"));
}

#[test]
fn repeated_paste_replaces_an_unreported_host_copy() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    let copy = InputEvent::Clipboard {
        text: "remote".into(),
    };
    controller.handle(copy.clone()).unwrap();
    *fake.clipboard.borrow_mut() = Some("local".into());
    fake.clipboard_changed.set(true);
    controller.handle(copy).unwrap();
    assert_eq!(fake.clipboard.borrow().as_deref(), Some("remote"));
    assert_eq!(controller.poll_clipboard().unwrap(), None);
}

#[test]
fn clipboard_deduplicates_echoes_and_ignores_unsupported_backends_without_releasing_keys() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());
    controller.handle(key("ControlLeft", true, false)).unwrap();
    controller
        .handle(InputEvent::Clipboard {
            text: "copied text".into(),
        })
        .unwrap();
    controller
        .handle(InputEvent::Clipboard {
            text: "copied text".into(),
        })
        .unwrap();
    // Echo of the text we just injected must not be emitted back to the viewer.
    assert_eq!(controller.poll_clipboard().unwrap(), None);

    // A new local host clipboard change is returned once.
    *fake.clipboard.borrow_mut() = Some("host text".into());
    assert_eq!(
        controller.poll_clipboard().unwrap().as_deref(),
        Some("host text")
    );
    assert_eq!(controller.poll_clipboard().unwrap(), None);

    // Contended clipboard writes preserve held keys and allow a retry.
    fake.clipboard_busy.set(true);
    controller
        .handle(InputEvent::Clipboard {
            text: "retry after contention".into(),
        })
        .unwrap();
    assert_eq!(controller.keys, ["ControlLeft"]);
    fake.clipboard_busy.set(false);
    controller
        .handle(InputEvent::Clipboard {
            text: "retry after contention".into(),
        })
        .unwrap();

    // Unsupported clipboard backends preserve held keys.
    fake.clipboard_unsupported.set(true);
    controller
        .handle(InputEvent::Clipboard {
            text: "ignored".into(),
        })
        .unwrap();
    assert_eq!(controller.keys, ["ControlLeft"]);
    assert_eq!(
        *fake.events.borrow(),
        [
            "key ControlLeft true false",
            "clipboard copied text",
            "clipboard retry after contention",
        ]
    );
}

#[test]
fn text_input_focus_emits_only_transitions_and_resets_on_desktop_switch() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());

    // Initial unfocused state establishes baseline without emitting.
    fake.text_input_focus.set(Some(TextInputFocus::default()));
    assert_eq!(controller.poll_text_input_focus(), None);

    // Focusing an input emits once and suppresses repeated identical polls.
    let plain = TextInputFocus {
        focused: true,
        secure: false,
        activated: false,
    };
    fake.text_input_focus.set(Some(plain));
    assert_eq!(controller.poll_text_input_focus(), Some(plain));
    assert_eq!(controller.poll_text_input_focus(), None);

    // Clicking inside an already-focused text input re-emits with `activated: true`,
    // whereas clicking outside its bounds stays silent.
    let click = |controller: &mut Controller<Fake>, x: f64, y: f64| {
        for pressed in [true, false] {
            controller
                .handle(InputEvent::PointerButton {
                    button: 0,
                    pressed,
                    x,
                    y,
                })
                .unwrap();
        }
    };
    fake.pointer_in_focused.set(Some(false));
    click(&mut controller, 0.1, 0.1);
    assert_eq!(controller.poll_text_input_focus(), None);

    fake.pointer_in_focused.set(Some(true));
    click(&mut controller, 0.5, 0.5);
    // The pre-click sample was discarded. Only the completed post-click
    // observation should consume the activation.
    fake.text_input_focus.set(None);
    assert_eq!(controller.poll_text_input_focus(), None);
    fake.text_input_focus.set(Some(plain));
    assert_eq!(
        controller.poll_text_input_focus(),
        Some(TextInputFocus {
            focused: true,
            secure: false,
            activated: true,
        })
    );
    assert_eq!(controller.poll_text_input_focus(), None);

    // A release while the observation is outstanding cancels reactivation.
    click(&mut controller, 0.5, 0.5);
    fake.text_input_focus.set(None);
    assert_eq!(controller.poll_text_input_focus(), None);
    controller.handle(InputEvent::ReleaseAll).unwrap();
    fake.text_input_focus.set(Some(plain));
    assert_eq!(controller.poll_text_input_focus(), None);

    // Switching to a password field emits the updated secure flag.
    let secure = TextInputFocus {
        focused: true,
        secure: true,
        activated: false,
    };
    fake.text_input_focus.set(Some(secure));
    assert_eq!(controller.poll_text_input_focus(), Some(secure));

    // Transiently unavailable polls do not clear the tracked focus state.
    fake.text_input_focus.set(None);
    assert_eq!(controller.poll_text_input_focus(), None);
    fake.text_input_focus.set(Some(secure));
    assert_eq!(controller.poll_text_input_focus(), None);

    // Desktop switch resets baseline so an already-focused field on the new desktop re-emits.
    fake.desktop_changed.set(true);
    controller.refresh_desktop().unwrap();
    assert_eq!(controller.poll_text_input_focus(), Some(secure));

    // Unlocking from a focused secure desktop to an unfocused desktop must still
    // emit blur so mobile keyboards auto-close and clear password mode.
    fake.desktop_changed.set(true);
    controller.refresh_desktop().unwrap();
    fake.text_input_focus.set(Some(TextInputFocus::default()));
    assert_eq!(
        controller.poll_text_input_focus(),
        Some(TextInputFocus::default())
    );
    assert_eq!(controller.poll_text_input_focus(), None);

    // Switching desktops while already unfocused stays silent.
    fake.desktop_changed.set(true);
    controller.refresh_desktop().unwrap();
    assert_eq!(controller.poll_text_input_focus(), None);
}

#[test]
fn direct_text_validates_utf8_bounds_and_delivers_without_touching_clipboard() {
    let fake = Fake::default();
    let mut controller = Controller::new(fake.clone());

    assert!(
        controller
            .handle(InputEvent::Text {
                text: String::new()
            })
            .is_err()
    );
    assert!(
        controller
            .handle(InputEvent::Text {
                text: "a\0b".into()
            })
            .is_err()
    );
    assert!(
        controller
            .handle(InputEvent::Text {
                text: "a".repeat(crate::MAX_TEXT_BYTES + 1),
            })
            .is_err()
    );

    controller
        .handle(InputEvent::Text {
            text: "p@ss-密码é".into(),
        })
        .unwrap();
    assert_eq!(*fake.events.borrow(), ["text p@ss-密码é"]);
    assert_eq!(*fake.clipboard.borrow(), None);
}
