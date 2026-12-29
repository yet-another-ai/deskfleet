use std::collections::HashMap;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use nsh_core::{
    ApproxTextEngine, Bounds, EventKind, EventPayload, InputConfig, MountBatch, MountItem, NodeId,
    PasteBehavior, PasteEvent, PayloadValue, Points, PressEvent, Size, SubmitBehavior,
};
use nsh_engine::{Engine, EngineConfig, MountSink};

use super::*;
use crate::nsh_tsx::{ControlsSlot, ui_sets};
use crate::protocol::{Codec, CodecPreference, Status, UiState};
use crate::rotation::VideoRotation;

fn connected(mobile: bool) -> ToolbarState {
    ToolbarState {
        mobile,
        ui: UiState {
            status: Status::Connected,
            control: true,
            input_ready: true,
            ..UiState::default()
        },
        ..ToolbarState::default()
    }
}

#[derive(Default)]
struct MountedTree {
    labels: HashMap<NodeId, String>,
    texts: HashMap<NodeId, String>,
    inputs: HashMap<NodeId, InputConfig>,
    frames: HashMap<NodeId, Bounds<Points>>,
    errors: Vec<String>,
}

impl MountedTree {
    fn apply(&mut self, batch: MountBatch) {
        for item in batch.items {
            match item {
                MountItem::Delete { id } => {
                    self.labels.remove(&id);
                    self.texts.remove(&id);
                    self.inputs.remove(&id);
                    self.frames.remove(&id);
                }
                MountItem::AccessibilityLabel { id, label } => match label {
                    Some(text) => {
                        self.labels.insert(id, text.to_string());
                    }
                    None => {
                        self.labels.remove(&id);
                    }
                },
                MountItem::ViewProps { id, props } => match props.accessibility.label {
                    Some(text) => {
                        self.labels.insert(id, text.to_string());
                    }
                    None => {
                        self.labels.remove(&id);
                    }
                },
                MountItem::Text { id, text, .. } => {
                    self.texts.insert(id, text.text.to_string());
                }
                MountItem::Input { id, config } => {
                    self.inputs.insert(id, *config);
                }
                MountItem::Frame { id, frame } => {
                    self.frames.insert(id, frame);
                }
                _ => {}
            }
        }
    }
}

#[derive(Clone)]
struct TestSink {
    tree: Arc<Mutex<MountedTree>>,
}

impl MountSink for TestSink {
    fn submit(&self, batch: MountBatch) {
        self.tree.lock().expect("test tree lock").apply(batch);
    }

    fn report_error(&self, message: &str) {
        self.tree
            .lock()
            .expect("test tree lock")
            .errors
            .push(message.to_owned());
    }
}

struct TsxHarness {
    slot: ControlsSlot,
    current: Mutex<ToolbarState>,
    engine: Engine,
    tree: Arc<Mutex<MountedTree>>,
}

impl TsxHarness {
    fn start(slot: ControlsSlot, initial: ToolbarState, width: f32, height: f32) -> Self {
        let tree = Arc::new(Mutex::new(MountedTree::default()));
        let mut config = EngineConfig::new(slot.bundle());
        config.viewport = Size::new(Points(width), Points(height));
        config.environment.window = config.viewport;
        config.ui_sets = ui_sets();
        let sink = TestSink {
            tree: Arc::clone(&tree),
        };
        let engine = Engine::start(config, || ApproxTextEngine, sink).expect("TSX engine starts");
        let harness = Self {
            slot,
            current: Mutex::new(initial),
            engine,
            tree,
        };
        harness.settle();
        harness
    }

    fn update(&self, mutate: impl FnOnce(&mut ToolbarState)) {
        let next = {
            let mut guard = self.current.lock().expect("state lock");
            mutate(&mut guard);
            guard.clone()
        };
        self.slot.update(next);
        self.settle();
    }

    fn settle(&self) {
        for _ in 0..3 {
            let (tx, rx) = mpsc::channel();
            self.engine.control().flush(move |_| {
                let _ = tx.send(());
            });
            rx.recv_timeout(Duration::from_secs(5))
                .expect("TSX engine flush completes");
            std::thread::sleep(Duration::from_millis(8));
        }
        let errors = self.tree.lock().expect("test tree lock").errors.clone();
        assert!(
            errors.is_empty(),
            "unexpected TSX runtime errors: {errors:?}"
        );
    }

    fn labels(&self) -> Vec<String> {
        self.tree
            .lock()
            .expect("test tree lock")
            .labels
            .values()
            .cloned()
            .collect()
    }

    fn find(&self, wanted: &str) -> Option<NodeId> {
        self.tree
            .lock()
            .expect("test tree lock")
            .labels
            .iter()
            .find_map(|(&id, label)| (label == wanted).then_some(id))
    }

    fn find_input(&self, wanted: &str) -> Option<NodeId> {
        let tree = self.tree.lock().expect("test tree lock");
        tree.inputs
            .keys()
            .copied()
            .find(|id| tree.labels.get(id).map(String::as_str) == Some(wanted))
    }

    fn press(&self, wanted: &str) {
        let id = self
            .find(wanted)
            .unwrap_or_else(|| panic!("{wanted} is rendered in {:?}", self.labels()));
        self.engine.control().dispatch_event(
            id,
            EventKind::Press,
            EventPayload::Press(PressEvent::default()),
        );
        self.settle();
    }

    fn has_text(&self, wanted: &str) -> bool {
        self.tree
            .lock()
            .expect("test tree lock")
            .texts
            .values()
            .any(|t| t == wanted)
    }
}

fn mount(state: ToolbarState) -> (TsxHarness, Arc<Mutex<Vec<ToolbarAction>>>) {
    mount_at(state, 390., 720.)
}

fn mount_at(
    state: ToolbarState,
    width: f32,
    height: f32,
) -> (TsxHarness, Arc<Mutex<Vec<ToolbarAction>>>) {
    let actions = Arc::new(Mutex::new(Vec::new()));
    let out = Arc::clone(&actions);
    let slot = ControlsSlot::new(state.clone(), move |action| {
        if action != ToolbarAction::ReleaseInput {
            out.lock().unwrap().push(action);
        }
    });
    (TsxHarness::start(slot, state, width, height), actions)
}

#[test]
fn native_snapshots_and_actions_use_the_same_json_contract() {
    let state: ToolbarState = serde_json::from_value(serde_json::json!({
        "mobile": true, "relativeMouse": true,
        "modifiers": [true, false, true, false], "insets": [10, 20, 10, 34]
    }))
    .unwrap();
    assert!(state.mobile && state.relative_mouse);
    assert!(!state.controls_enabled());
    assert_eq!(state.modifiers, [true, false, true, false]);
    assert_eq!(state.insets, [10., 20., 10., 34.]);
    assert_eq!(
        serde_json::to_value(ToolbarAction::Key("Tab")).unwrap(),
        serde_json::json!({"type":"key","value":"Tab"})
    );
    assert_eq!(
        serde_json::to_value(ToolbarAction::ReleaseInput).unwrap(),
        serde_json::json!({"type":"releaseInput"})
    );
}

#[test]
fn explicit_theme_overrides_each_native_hosts_system_appearance() {
    let mut state = connected(true);
    state.dark = true;
    assert!(state.dark());
    state.ui.theme = Some("light".into());
    assert!(!state.dark());
    state.dark = false;
    state.ui.theme = Some("dark".into());
    assert!(state.dark());
}

#[test]
fn controls_require_connected_acknowledged_unpaused_control() {
    let mut state = connected(true);
    assert!(state.controls_enabled());
    state.paused = true;
    assert!(!state.controls_enabled());
    state.paused = false;
    state.ui.input_ready = false;
    assert!(!state.controls_enabled());
    state.ui.input_ready = true;
    state.ui.control = false;
    assert!(!state.controls_enabled());
    state.ui.control = true;
    state.ui.status = Status::Disconnected;
    assert!(!state.controls_enabled());
}

#[test]
fn input_warning_is_visible_and_opens_control_popover_locally_in_tsx() {
    let mut state = connected(false);
    state.ui.input_error = Some("unsupported input".into());
    assert!(state.controls_enabled());
    let (harness, actions) = mount(state);
    assert!(!harness.slot.capturing());
    harness.press("Control · unsupported input");
    assert!(harness.slot.capturing());
    assert!(harness.find("Send input").is_some());
    assert!(actions.lock().unwrap().is_empty());
}

#[test]
fn mobile_and_desktop_roots_open_hacker_keyboard_locally_and_auto_close_on_pause() {
    for mobile in [false, true] {
        let (harness, actions) = mount(connected(mobile));
        harness.press("Control");
        assert_eq!(harness.find("System keyboard").is_some(), mobile);
        harness.press("Hacker Keyboard");
        assert!(harness.slot.capturing());
        harness.press("Tab");
        assert!(actions.lock().unwrap().contains(&ToolbarAction::Key("Tab")));

        harness.update(|s| s.paused = true);
        assert!(harness.find("Tab").is_none());
        assert!(!harness.slot.capturing());
        assert!(harness.labels().contains(&"Control · Paused".to_string()));
    }
}

#[test]
fn mobile_collapse_and_popover_lifecycle_stay_entirely_in_tsx() {
    let (harness, actions) = mount(connected(true));
    assert!(!harness.slot.capturing());
    harness.press("Config");
    assert!(harness.slot.capturing());
    assert!(harness.find("Disconnect").is_some());

    // Collapsing the mobile bar closes the open popover without host round-trips.
    harness.press("Collapse controls");
    assert!(!harness.slot.capturing());
    assert!(harness.find("Config").is_none());
    assert!(harness.find("Expand controls").is_some());

    harness.press("Expand controls");
    assert!(harness.find("Config").is_some());
    assert!(actions.lock().unwrap().is_empty());
}

#[test]
fn the_bar_holds_only_the_three_panel_triggers() {
    let (harness, _actions) = mount(connected(false));
    let shown = harness.labels();
    for wanted in [
        "Control",
        "Config",
        "Monitor · Waiting for video · —",
        "Full screen",
    ] {
        assert!(shown.contains(&wanted.to_string()), "{wanted} in {shown:?}");
    }
    for hidden in [
        "Disconnect",
        "Hacker Keyboard",
        "Mouse and keyboard control",
    ] {
        assert!(harness.find(hidden).is_none(), "{hidden} stays in a panel");
    }
}

#[test]
fn each_popover_panel_owns_its_features_and_closes_on_disconnect() {
    let (harness, _actions) = mount(connected(true));
    harness.press("Control");
    let shown = harness.labels();
    for wanted in [
        "Send input",
        "Direct",
        "Trackpad",
        "Pinch to zoom",
        "System keyboard",
        "Hacker Keyboard",
        "Clipboard sharing",
    ] {
        assert!(shown.contains(&wanted.to_string()), "{wanted} in {shown:?}");
    }

    harness.press("Config");
    let shown = harness.labels();
    for wanted in [
        "Mouse and keyboard control",
        "Reconnect",
        "Disconnect",
        "Close viewer",
    ] {
        assert!(shown.contains(&wanted.to_string()), "{wanted} in {shown:?}");
    }
    assert!(!shown.contains(&"Send input".to_string()));

    harness.press("Monitor · Waiting for video · —");
    assert!(harness.has_text("Bitrate"));

    harness.update(|s| s.ui.status = Status::Disconnected);
    assert!(harness.find("Close panel").is_none());
    assert!(harness.slot.capturing());
}

#[test]
fn config_offers_shared_codecs_and_failed_forced_streams_can_return_to_auto() {
    for (mobile, failed) in [(false, false), (true, true)] {
        let mut state = connected(mobile);
        state.ui.available_codecs = Box::new([Codec::H265, Codec::PyroWave]);
        state.ui.codec = Some(Codec::H265);
        if failed {
            state.ui.status = Status::Error;
            state.ui.codec_preference = CodecPreference::PyroWave;
        }
        let (harness, actions) = mount(state);
        if !failed {
            harness.press("Config");
        }
        harness.press("Codec");
        let shown = harness.labels();
        for title in ["Auto", "HEVC", "PyroWave"] {
            assert!(shown.iter().any(|s| s == title), "{title} in {shown:?}");
        }
        assert!(!shown.iter().any(|s| s == "AV1" || s == "H.264"));
        let (title, choice) = if failed {
            ("Auto", CodecPreference::Auto)
        } else {
            ("PyroWave", CodecPreference::PyroWave)
        };
        harness.press(title);
        assert!(
            actions
                .lock()
                .unwrap()
                .contains(&ToolbarAction::SelectCodec(choice))
        );
    }
}

#[test]
fn view_only_sessions_offer_to_allow_control() {
    let mut state = connected(false);
    state.ui.control = false;
    let (harness, actions) = mount(state);
    assert!(
        harness
            .labels()
            .contains(&"Control · View only".to_string())
    );
    harness.press("Control · View only");
    assert!(harness.find("Send input").is_none());
    harness.press("Allow control");
    assert_eq!(*actions.lock().unwrap(), [ToolbarAction::SetControl(true)]);
}

#[test]
fn shortcut_chips_follow_the_remote_platform_and_display_labels_hide_handles() {
    let mut state = connected(false);
    state.ui.platform = Some("win32".into());
    state.ui.secure_attention = true;
    state.ui.displays = vec![
        serde_json::from_str(
            r#"{"id":65537,"displayNumber":2,"name":"Dell U2723QE (DP-1)","width":3840,"height":2160}"#,
        )
        .unwrap(),
    ];
    state.ui.display_id = 65537;
    let (harness, actions) = mount(state);
    harness.press("Control");
    harness.press("Ctrl Shift Esc");
    harness.press("Control");
    harness.press("Send Ctrl+Alt+Del");
    harness.press("Control");
    harness.press("Reverse mouse scrolling");
    assert_eq!(
        *actions.lock().unwrap(),
        [
            ToolbarAction::Shortcut(&["ControlLeft", "ShiftLeft", "Escape"]),
            ToolbarAction::SecureAttention,
            ToolbarAction::SetReverseScroll(true),
        ]
    );

    harness.press("Config");
    assert!(harness.has_text("Display 2 · Dell U2723QE (DP-1) · 3840 × 2160"));
}

#[test]
fn rotation_controls_dispatch_and_serialize_cleanly() {
    assert_eq!(
        serde_json::to_value(ToolbarAction::Shortcut(&["AltLeft", "Tab"])).unwrap(),
        serde_json::json!({"type":"shortcut","value":["AltLeft","Tab"]})
    );
    let parsed: ToolbarState =
        serde_json::from_value(serde_json::json!({"pinchZoom":false,"rotation":"270"})).unwrap();
    assert!(!parsed.pinch_zoom);
    assert_eq!(parsed.rotation, VideoRotation::Deg270);
    assert_eq!(ToolbarState::default().rotation, VideoRotation::Deg0);
    assert!(ToolbarState::default().pinch_zoom);

    let mut state = connected(false);
    state.rotation = VideoRotation::Deg90;
    let (harness, actions) = mount(state);
    harness.press("Config");
    harness.press("90°");
    harness.press("270°");
    harness.press("Config");
    harness.press("180°");
    harness.press("Config");
    harness.press("0°");
    assert_eq!(
        *actions.lock().unwrap(),
        [
            ToolbarAction::SetRotation(VideoRotation::Deg270),
            ToolbarAction::SetRotation(VideoRotation::Deg180),
            ToolbarAction::SetRotation(VideoRotation::Deg0),
        ]
    );
}

#[test]
fn mobile_input_bar_mounts_native_nsh_input_with_paste_typing_and_secure_mode() {
    let mut state = connected(true);
    state.keyboard_open = true;
    let (harness, actions) = mount_at(state, 390., 400.);
    let input_id = harness
        .find_input("System keyboard")
        .expect("mobile input bar mounts native NSH Input");
    let config = harness
        .tree
        .lock()
        .unwrap()
        .inputs
        .get(&input_id)
        .cloned()
        .expect("mounted Input has InputConfig");
    let frame = harness
        .tree
        .lock()
        .unwrap()
        .frames
        .get(&input_id)
        .copied()
        .expect("mounted Input has frame");
    assert!(
        frame.size.width.0 > 100. && frame.size.height.0 >= 40.,
        "input bounds: {frame:?}"
    );
    assert_eq!(config.placeholder, "Type to send to remote desktop…");
    assert!(!config.secure);
    assert!(config.auto_focus);
    assert_eq!(config.paste_behavior, PasteBehavior::Report);
    assert_eq!(config.submit(), SubmitBehavior::Submit);

    // Backspace on empty input forwards Backspace.
    harness.engine.control().dispatch_event(
        input_id,
        EventKind::KeyPress,
        EventPayload::Map(vec![("key", PayloadValue::Str("Backspace".into()))]),
    );
    // Native paste menu delivers text directly with newlines intact.
    let mut paste = PasteEvent::default();
    paste.text = "hello\nworld".into();
    harness.engine.control().dispatch_event(
        input_id,
        EventKind::Paste,
        EventPayload::Paste(Box::new(paste)),
    );
    // Typing and backspacing through the native input emits incremental commits.
    harness.engine.control().dispatch_event(
        input_id,
        EventKind::ChangeText,
        EventPayload::Text {
            text: "ab".into(),
            count: 1,
        },
    );
    harness.engine.control().dispatch_event(
        input_id,
        EventKind::ChangeText,
        EventPayload::Text {
            text: "a".into(),
            count: 2,
        },
    );
    // Return submits Enter without blurring.
    harness.engine.control().dispatch_event(
        input_id,
        EventKind::SubmitEditing,
        EventPayload::Text {
            text: "a".into(),
            count: 2,
        },
    );
    harness.settle();

    assert_eq!(
        *actions.lock().unwrap(),
        [
            ToolbarAction::Key("Backspace"),
            ToolbarAction::Text("hello\nworld".into()),
            ToolbarAction::Text("ab".into()),
            ToolbarAction::Key("Backspace"),
            ToolbarAction::Key("Enter"),
        ]
    );

    // Switching to secure mode updates native masked state and placeholder.
    harness.update(|s| s.input_secure = true);
    let secure_cfg = harness
        .tree
        .lock()
        .unwrap()
        .inputs
        .get(&input_id)
        .cloned()
        .expect("secure Input config");
    assert!(secure_cfg.secure);
    assert_eq!(secure_cfg.placeholder, "Password input…");

    // Transient blur (e.g. closing an overlay popover or tapping a modifier key)
    // does not dismiss the input bar; explicit close emits ToggleKeyboard.
    actions.lock().unwrap().clear();
    harness
        .engine
        .control()
        .dispatch_event(input_id, EventKind::Blur, EventPayload::None);
    harness.settle();
    assert!(actions.lock().unwrap().is_empty());

    harness.press("Hide keyboard");
    assert_eq!(*actions.lock().unwrap(), [ToolbarAction::ToggleKeyboard]);
}

#[test]
fn drawer_button_requires_mobile_capability_and_toggles_between_drawer_and_fullscreen() {
    let (desktop, _) = mount(connected(false));
    assert!(desktop.find("Collapse to drawer").is_none());

    let (mobile_no_drawer, _) = mount(connected(true));
    assert!(mobile_no_drawer.find("Collapse to drawer").is_none());

    let mut state = connected(true);
    state.can_drawer = true;
    let (harness, actions) = mount(state);
    assert!(harness.find("Collapse to drawer").is_some());
    harness.press("Collapse to drawer");
    assert_eq!(*actions.lock().unwrap(), [ToolbarAction::ToggleDrawer]);

    harness.update(|s| s.drawer = true);
    assert!(harness.find("Collapse to drawer").is_none());
    assert!(harness.find("Expand to full screen").is_some());
    harness.press("Config");
    assert!(harness.has_text("Expand to full screen"));
    harness.press("Expand to full screen");
    assert_eq!(
        *actions.lock().unwrap(),
        [ToolbarAction::ToggleDrawer, ToolbarAction::ToggleDrawer]
    );
}
