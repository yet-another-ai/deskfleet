use super::*;
use serde_json::{Value, json};

fn window(mobile: bool) -> Value {
    json!({
        "mobile": mobile,
        "ui": { "status": "connected", "control": true, "inputReady": true, "secureAttention": false }
    })
}

/// Exercise the same synchronous interface as both mobile adapters, including
/// deserialization of the NSH action and the exact effect payload the hosts see.
fn effects(state: &Value, action: ToolbarAction) -> Value {
    let expected = serde_json::from_value::<ControlState>(state.clone())
        .unwrap()
        .effects(&action);
    let result =
        ViewerControls::effects(state.to_string(), serde_json::to_string(&action).unwrap())
            .unwrap();
    let result: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result, serde_json::to_value(expected).unwrap());
    result
}

#[test]
fn codec_changes_release_input_and_emit_the_selected_mode() {
    for (choice, wire) in [
        (CodecPreference::Auto, "auto"),
        (CodecPreference::Av1, "av1"),
        (CodecPreference::H265, "h265"),
        (CodecPreference::H264, "h264"),
        (CodecPreference::PyroWave, "pyrowave"),
    ] {
        assert_eq!(
            effects(&window(false), ToolbarAction::SelectCodec(choice)),
            json!([
                {"type":"release","value":false},
                {"type":"emit","value":{"type":"selectCodec","codec":wire}}
            ])
        );
    }
}

#[test]
fn pause_clears_held_input_and_resume_requires_a_ready_peer() {
    for mobile in [false, true] {
        let mut state = window(mobile);
        state["modifiers"] = json!([true, false, false, false]);
        assert_eq!(
            effects(&state, ToolbarAction::ToggleControl),
            json!([
                {"type":"release","value":false}, {"type":"paused","value":true},
                {"type":"keyboard","value":false}
            ])
        );
        state["paused"] = json!(true);
        assert_eq!(effects(&state, ToolbarAction::Key("Tab")), json!([]));
        assert_eq!(effects(&state, ToolbarAction::SyncClipboard), json!([]));
        assert_eq!(
            effects(&state, ToolbarAction::ToggleControl),
            json!([
                {"type":"release","value":false}, {"type":"paused","value":false}
            ])
        );
        state["ui"]["inputReady"] = json!(false);
        assert_eq!(effects(&state, ToolbarAction::ToggleControl), json!([]));
        assert_eq!(
            effects(
                &state,
                ToolbarAction::SessionChanged {
                    was_enabled: false,
                    display_changed: false
                }
            ),
            json!([{"type":"paused","value":false}])
        );
        assert_eq!(effects(&state, ToolbarAction::Key("Tab")), json!([]));
    }
}

#[test]
fn drag_lock_and_display_changes_release_before_addressing_the_next_display() {
    let mut state = window(true);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrag),
        json!([
            {"type":"release","value":false},
            {"type":"relativeMouseBeforeDrag","value":false},
            {"type":"relativeMouse","value":true},
            {"type":"dragButton","value":true}
        ])
    );
    state["dragging"] = json!(true);
    state["relativeMouse"] = json!(true);
    state["relativeMouseBeforeDrag"] = json!(false);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrag),
        json!([
            {"type":"dragButton","value":false},
            {"type":"relativeMouse","value":false},
            {"type":"relativeMouseBeforeDrag","value":null}
        ])
    );
    state["dragging"] = json!(false);
    state["relativeMouse"] = json!(true);
    state["relativeMouseBeforeDrag"] = json!(null);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrag),
        json!([
            {"type":"release","value":false},
            {"type":"dragButton","value":true}
        ])
    );
    state["dragging"] = json!(true);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrag),
        json!([{"type":"dragButton","value":false}])
    );
    // Stale restore from a cancelled prior drag must not flip relative off on exit.
    state["dragging"] = json!(false);
    state["relativeMouse"] = json!(true);
    state["relativeMouseBeforeDrag"] = json!(false);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrag),
        json!([
            {"type":"release","value":false},
            {"type":"relativeMouseBeforeDrag","value":null},
            {"type":"dragButton","value":true}
        ])
    );
    state["dragging"] = json!(false);
    state["relativeMouse"] = json!(false);
    assert_eq!(
        effects(&state, ToolbarAction::SelectDisplay(3)),
        json!([
            {"type":"release","value":false}, {"type":"emit","value":{"type":"selectDisplay","displayId":3}}
        ])
    );
    assert_eq!(
        effects(
            &state,
            ToolbarAction::SessionChanged {
                was_enabled: true,
                display_changed: true
            }
        ),
        json!([{"type":"release","value":false}, {"type":"keyboard","value":false},
               {"type":"resetPointer"}])
    );
}

#[test]
fn ime_keeps_selected_modifiers_and_the_next_toolbar_key_consumes_them_in_order() {
    let mut state = window(true);
    for code in ["MetaLeft", "ControlLeft", "AltLeft"] {
        let result = effects(&state, ToolbarAction::ToggleModifier(code));
        assert_eq!(result[0]["type"], "modifiers");
        state["modifiers"] = result[0]["value"].clone();
    }
    assert_eq!(
        effects(&state, ToolbarAction::ToggleKeyboard),
        json!([
            {"type":"release","value":true}, {"type":"keyboard","value":true}
        ])
    );
    let result = effects(&state, ToolbarAction::Key("Delete"));
    assert_eq!(
        result,
        json!([{"type":"modifiers","value":[false,false,false,false]},
        {"type":"chord","value":["ControlLeft","AltLeft","MetaLeft","Delete"]}])
    );
    state["modifiers"] = result[0]["value"].clone();
    assert_eq!(
        effects(&state, ToolbarAction::Key("Tab"))[1]["value"],
        json!(["Tab"])
    );
}

#[test]
fn queued_actions_use_the_current_capabilities_and_local_zoom_still_works_view_only() {
    let mut state = window(true);
    assert_eq!(effects(&state, ToolbarAction::SecureAttention), json!([]));
    state["ui"]["secureAttention"] = json!(true);
    assert_eq!(
        effects(&state, ToolbarAction::SecureAttention),
        json!([{"type":"secureAttention"}])
    );
    state["ui"]["control"] = json!(false);
    for action in [
        ToolbarAction::SecureAttention,
        ToolbarAction::ToggleDrag,
        ToolbarAction::Shortcut(&["AltLeft", "Tab"]),
        ToolbarAction::ToggleModifier("ShiftLeft"),
    ] {
        assert_eq!(effects(&state, action), json!([]));
    }
    assert_eq!(
        effects(&state, ToolbarAction::SetPinchZoom(false)),
        json!([
            {"type":"pinchZoom","value":false},{"type":"resetZoom"}
        ])
    );
    assert_eq!(
        effects(&state, ToolbarAction::SetAutoKeyboard(false)),
        json!([{"type":"autoKeyboard","value":false}])
    );
    assert_eq!(
        effects(&window(false), ToolbarAction::SetAutoKeyboard(false)),
        json!([])
    );
    assert_eq!(
        effects(&state, ToolbarAction::SetControl(true))[1],
        json!({"type":"emit","value":{"type":"setControl","control":true}})
    );
}

#[test]
fn rotation_works_view_only_and_resets_mobile_zoom() {
    for mobile in [false, true] {
        let mut state = window(mobile);
        state["ui"]["control"] = json!(false);
        let mut expected = vec![
            json!({"type":"release","value":false}),
            json!({"type":"rotation","value":"90"}),
        ];
        if mobile {
            expected.push(json!({"type":"resetZoom"}));
        }
        assert_eq!(
            effects(&state, ToolbarAction::SetRotation(VideoRotation::Deg90)),
            json!(expected)
        );
    }
}

#[test]
fn nshm_registers_the_viewer_module() {
    assert!(
        registry()
            .module_specs()
            .iter()
            .any(|module| module.name == "ViewerControls")
    );
    assert!(ViewerControls::effects("{}".into(), "{}".into()).is_err());
}

#[test]
fn remote_text_input_focus_auto_opens_respects_dismissal_and_auto_closes() {
    let mut state = window(true);
    let focus =
        |focused, secure, activated, hardware_keyboard| ToolbarAction::RemoteTextInputFocus {
            focused,
            secure,
            activated,
            hardware_keyboard,
        };

    // Opens on remote focus with secure flag and marks autoOpened.
    assert_eq!(
        effects(&state, focus(true, false, false, false)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":true,"secure":false,"autoOpened":true,"dismissed":false}},
            {"type":"keyboardSecure","value":false},
            {"type":"keyboard","value":true}
        ])
    );

    // Updating to a password field updates keyboardSecure without re-opening.
    state["keyboardOpen"] = json!(true);
    state["textFocus"] =
        json!({"remoteFocused":true,"secure":false,"autoOpened":true,"dismissed":false});
    assert_eq!(
        effects(&state, focus(true, true, false, false)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":true,"secure":true,"autoOpened":true,"dismissed":false}},
            {"type":"keyboardSecure","value":true}
        ])
    );

    // Remote blur auto-closes an auto-opened keyboard and clears secure state.
    state["textFocus"] =
        json!({"remoteFocused":true,"secure":true,"autoOpened":true,"dismissed":false});
    assert_eq!(
        effects(&state, focus(false, false, false, false)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":false,"secure":false,"autoOpened":false,"dismissed":false}},
            {"type":"keyboardSecure","value":false},
            {"type":"keyboard","value":false}
        ])
    );

    // Manual hide sets dismissed=true, closes the keyboard, and prevents passive re-opening, while an explicit click (activated=true) re-opens.
    assert_eq!(
        effects(&state, ToolbarAction::KeyboardHidden),
        json!([
            {"type":"textFocus","value":{"remoteFocused":true,"secure":true,"autoOpened":false,"dismissed":true}},
            {"type":"keyboard","value":false}
        ])
    );
    state["keyboardOpen"] = json!(false);
    state["textFocus"] =
        json!({"remoteFocused":true,"secure":true,"autoOpened":false,"dismissed":true});
    assert_eq!(effects(&state, focus(true, true, false, false)), json!([]));
    assert_eq!(
        effects(&state, focus(true, true, true, false)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":true,"secure":true,"autoOpened":true,"dismissed":false}},
            {"type":"keyboardSecure","value":true},
            {"type":"keyboard","value":true}
        ])
    );

    // Hardware keyboard or autoKeyboard=false skips auto-opening.
    let mut disabled = window(true);
    disabled["autoKeyboard"] = json!(false);
    assert_eq!(
        effects(&disabled, focus(true, false, false, false)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":true,"secure":false,"autoOpened":false,"dismissed":false}}
        ])
    );
    assert_eq!(
        effects(&window(true), focus(true, false, false, true)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":true,"secure":false,"autoOpened":false,"dismissed":false}}
        ])
    );

    // Manually opened keyboard does not auto-close on remote blur.
    let mut manual = window(true);
    manual["keyboardOpen"] = json!(true);
    manual["textFocus"] =
        json!({"remoteFocused":true,"secure":false,"autoOpened":false,"dismissed":false});
    assert_eq!(
        effects(&manual, focus(false, false, false, false)),
        json!([
            {"type":"textFocus","value":{"remoteFocused":false,"secure":false,"autoOpened":false,"dismissed":false}}
        ])
    );

    // Mobile text commits forward only when mobile and input is enabled.
    assert_eq!(
        effects(&window(true), ToolbarAction::Text("你好".into())),
        json!([{"type":"text","value":"你好"}])
    );
    assert_eq!(
        effects(&window(true), ToolbarAction::Text(String::new())),
        json!([])
    );
    assert_eq!(
        effects(&window(false), ToolbarAction::Text("你好".into())),
        json!([])
    );
}

#[test]
fn drawer_toggle_requires_mobile_capability_and_releases_input_and_keyboard() {
    assert_eq!(
        effects(&window(false), ToolbarAction::ToggleDrawer),
        json!([])
    );
    assert_eq!(
        effects(&window(true), ToolbarAction::ToggleDrawer),
        json!([])
    );

    let mut state = window(true);
    state["canDrawer"] = json!(true);
    state["keyboardOpen"] = json!(true);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrawer),
        json!([
            {"type":"release","value":false},
            {"type":"keyboard","value":false},
            {"type":"drawer","value":true}
        ])
    );

    state["drawer"] = json!(true);
    state["keyboardOpen"] = json!(false);
    assert_eq!(
        effects(&state, ToolbarAction::ToggleDrawer),
        json!([
            {"type":"release","value":false},
            {"type":"drawer","value":false}
        ])
    );
}
