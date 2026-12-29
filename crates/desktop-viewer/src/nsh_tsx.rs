//! TSX runtime bridge and native UI set (`deskfleet/viewer`) for NSH controls.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use deskfleet_viewer_controls::Action;
use deskfleet_viewer_controls::icons::ViewerIcon;
use nsh_core::JsonValue;
use nsh_core::element::{Instance, Registry, class};
use serde::{Deserialize, Deserializer};
use tokio::sync::{Mutex as AsyncMutex, watch};

use crate::nsh_controls::{ToolbarAction, ToolbarState};
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
use crate::rotation::VideoRotation;
use crate::stream_stats::{self, StreamStats};
use crate::zoom;

const CONTROLS_JS: &str = include_str!(concat!(env!("OUT_DIR"), "/controls.js"));
const DESKTOP_LOCALES_JSON: &str = include_str!(concat!(env!("OUT_DIR"), "/desktop_locales.json"));
const SLOT_PLACEHOLDER: &str = "__DESKFLEET_SLOT_ID__";

static NEXT_SLOT: AtomicU64 = AtomicU64::new(1);

struct RegisteredSlot {
    toolbar_tx: watch::Sender<ToolbarState>,
    on_toolbar: Arc<dyn Fn(ToolbarAction) + Send + Sync>,
    capturing: AtomicBool,
    rects: Mutex<Vec<[f32; 4]>>,
    on_region: Option<Arc<dyn Fn(bool) + Send + Sync>>,
    zoom_key: String,
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    rotation: Mutex<VideoRotation>,
    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    session_id: Option<String>,
}

struct Receivers {
    toolbar: watch::Receiver<ToolbarState>,
    stats: watch::Receiver<StreamStats>,
    zoom: watch::Receiver<f64>,
}

struct BridgeState {
    slot: Arc<RegisteredSlot>,
    rx: AsyncMutex<Receivers>,
}

fn slots() -> &'static Mutex<HashMap<String, Arc<RegisteredSlot>>> {
    static SLOTS: OnceLock<Mutex<HashMap<String, Arc<RegisteredSlot>>>> = OnceLock::new();
    SLOTS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Per-surface registration guard. Unregisters its slot when dropped.
pub(crate) struct ControlsSlot {
    id: String,
    slot: Arc<RegisteredSlot>,
}

impl ControlsSlot {
    #[cfg(test)]
    pub(crate) fn new(
        initial: ToolbarState,
        on_action: impl Fn(ToolbarAction) + Send + Sync + 'static,
    ) -> Self {
        Self::create(initial, on_action, None, None)
    }

    #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
    pub(crate) fn for_session(
        session_id: Option<String>,
        initial: ToolbarState,
        on_action: impl Fn(ToolbarAction) + Send + Sync + 'static,
    ) -> Self {
        Self::create(initial, on_action, None, session_id)
    }

    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    pub(crate) fn with_region_listener(
        initial: ToolbarState,
        on_action: impl Fn(ToolbarAction) + Send + Sync + 'static,
        on_region: impl Fn(bool) + Send + Sync + 'static,
    ) -> Self {
        Self::create(initial, on_action, Some(Arc::new(on_region)), None)
    }

    fn create(
        initial: ToolbarState,
        on_action: impl Fn(ToolbarAction) + Send + Sync + 'static,
        on_region: Option<Arc<dyn Fn(bool) + Send + Sync>>,
        session_id: Option<String>,
    ) -> Self {
        #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
        let _ = &session_id;
        let id = format!("slot-{}", NEXT_SLOT.fetch_add(1, Ordering::Relaxed));
        let capturing = initial.ui.status != crate::protocol::Status::Connected;
        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        let rotation = initial.rotation;
        let (toolbar_tx, _) = watch::channel(initial);
        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        let zoom_key = session_id.clone().unwrap_or_else(|| id.clone());
        #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
        let zoom_key = id.clone();
        zoom::bind(&zoom_key);
        let slot = Arc::new(RegisteredSlot {
            toolbar_tx,
            on_toolbar: Arc::new(on_action),
            capturing: AtomicBool::new(capturing),
            rects: Mutex::new(Vec::new()),
            on_region,
            zoom_key,
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
            rotation: Mutex::new(rotation),
            #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
            session_id,
        });
        if let Ok(mut map) = slots().lock() {
            map.insert(id.clone(), Arc::clone(&slot));
        }
        Self { id, slot }
    }

    pub(crate) fn update(&self, next: ToolbarState) {
        #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
        let next = {
            let mut next = next;
            if let Ok(rotation) = self.slot.rotation.lock() {
                next.rotation = *rotation;
            }
            next
        };
        self.slot.toolbar_tx.send_if_modified(|current| {
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
    }

    pub(crate) fn capturing(&self) -> bool {
        self.slot.capturing.load(Ordering::Acquire)
    }

    #[cfg_attr(any(target_os = "ios", test), allow(dead_code))]
    pub(crate) fn hits(&self, x: f32, y: f32) -> bool {
        self.capturing()
            || self.slot.rects.lock().is_ok_and(|rects| {
                rects
                    .iter()
                    .any(|&[rx, ry, rw, rh]| x >= rx && x < rx + rw && y >= ry && y < ry + rh)
            })
    }

    pub(crate) fn source(&self) -> String {
        CONTROLS_JS.replacen(SLOT_PLACEHOLDER, &self.id, 1)
    }

    #[cfg_attr(any(target_os = "android", target_env = "ohos"), allow(dead_code))]
    pub(crate) fn bundle(&self) -> nsh_engine::Bundle {
        nsh_engine::Bundle::source(self.source())
    }
}

impl Drop for ControlsSlot {
    fn drop(&mut self) {
        if let Ok(mut map) = slots().lock() {
            map.remove(&self.id);
        }
        // Session-scoped zoom is owned by the viewer for the session lifetime.
        // Only release slot-local keys (zoom_key == slot id).
        if self.slot.zoom_key == self.id {
            zoom::release(&self.slot.zoom_key);
        }
    }
}

fn locales_json() -> JsonValue {
    static LOCALES: OnceLock<JsonValue> = OnceLock::new();
    LOCALES
        .get_or_init(|| serde_json::from_str(DESKTOP_LOCALES_JSON).expect("valid desktop locales"))
        .clone()
}

fn serialize_stats(stats: &StreamStats) -> JsonValue {
    let mut value = serde_json::to_value(stats).unwrap_or(JsonValue::Null);
    if let JsonValue::Object(ref mut map) = value {
        map.insert(
            "quality".into(),
            serde_json::to_value(stats.quality()).unwrap_or(JsonValue::Null),
        );
    }
    value
}

#[derive(Clone, Copy)]
struct StaticKey(&'static str);

impl<'de> Deserialize<'de> for StaticKey {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        const KEYS: &[&str] = &[
            "ControlLeft",
            "AltLeft",
            "ShiftLeft",
            "MetaLeft",
            "Escape",
            "Tab",
            "Backspace",
            "Enter",
            "Insert",
            "Delete",
            "ArrowLeft",
            "ArrowDown",
            "ArrowUp",
            "ArrowRight",
            "Home",
            "End",
            "F1",
            "F2",
            "F3",
            "F4",
            "F5",
            "F6",
            "F7",
            "F8",
            "F9",
            "F10",
            "F11",
            "F12",
            "KeyA",
            "KeyC",
            "KeyV",
            "KeyX",
            "KeyZ",
            "Space",
            "PageUp",
            "PageDown",
        ];
        let code = String::deserialize(deserializer)?;
        KEYS.iter()
            .copied()
            .find(|&k| k == code)
            .map(Self)
            .ok_or_else(|| serde::de::Error::custom("unknown static key"))
    }
}

#[derive(Clone, Copy)]
struct StaticChord(&'static [&'static str]);

impl<'de> Deserialize<'de> for StaticChord {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        const CHORDS: &[&[&str]] = &[
            &["MetaLeft", "Tab"],
            &["MetaLeft", "Space"],
            &["ControlLeft", "ArrowUp"],
            &["MetaLeft", "KeyQ"],
            &["AltLeft", "Tab"],
            &["MetaLeft"],
            &["MetaLeft", "KeyD"],
            &["ControlLeft", "ShiftLeft", "Escape"],
            &["AltLeft", "F4"],
        ];
        let codes = Vec::<String>::deserialize(deserializer)?;
        CHORDS
            .iter()
            .copied()
            .find(|c| c.len() == codes.len() && c.iter().zip(&codes).all(|(a, b)| *a == b))
            .map(Self)
            .ok_or_else(|| serde::de::Error::custom("unknown static chord"))
    }
}

#[class]
pub(crate) struct ViewerBridge {
    state: Option<Arc<BridgeState>>,
}

#[class]
impl ViewerBridge {
    pub fn new(slot_id: String) -> Self {
        let state = slots()
            .lock()
            .ok()
            .and_then(|map| map.get(&slot_id).cloned())
            .map(|slot| {
                let rx = AsyncMutex::new(Receivers {
                    toolbar: slot.toolbar_tx.subscribe(),
                    stats: stream_stats::subscribe(),
                    zoom: zoom::subscribe(&slot.zoom_key),
                });
                Arc::new(BridgeState { slot, rx })
            });
        Self { state }
    }

    pub fn initial_snapshot(&self) -> JsonValue {
        let (toolbar, stats, zoom) = self
            .state
            .as_ref()
            .and_then(|s| {
                s.rx.try_lock().ok().map(|mut rx| {
                    let toolbar = rx.toolbar.borrow_and_update().clone();
                    let stats = rx.stats.borrow_and_update().clone();
                    let zoom = *rx.zoom.borrow_and_update();
                    (toolbar, stats, zoom)
                })
            })
            .unwrap_or((ToolbarState::default(), StreamStats::default(), 1.0));
        serde_json::json!({
            "toolbar": toolbar,
            "stats": serialize_stats(&stats),
            "zoom": zoom,
            "locales": locales_json(),
        })
    }

    pub async fn next_patch(this: Instance<Self>) -> Option<JsonValue> {
        if this.is_disposed() {
            return None;
        }
        let state = this.with(|b| b.state.clone())?;
        let mut rx = state.rx.lock().await;
        let Receivers {
            toolbar,
            stats,
            zoom,
        } = &mut *rx;
        tokio::select! {
            res = toolbar.changed() => {
                res.ok()?;
                Some(serde_json::json!({ "toolbar": toolbar.borrow_and_update().clone() }))
            }
            res = stats.changed() => {
                res.ok()?;
                Some(serde_json::json!({ "stats": serialize_stats(&stats.borrow_and_update().clone()) }))
            }
            res = zoom.changed() => {
                res.ok()?;
                Some(serde_json::json!({ "zoom": *zoom.borrow_and_update() }))
            }
        }
    }

    pub fn set_ui_region(&self, capturing: bool, rects: JsonValue) {
        let Some(state) = &self.state else {
            return;
        };
        if let Ok(parsed) = serde_json::from_value::<Vec<[f32; 4]>>(rects)
            && let Ok(mut guard) = state.slot.rects.lock()
        {
            *guard = parsed;
        }
        state.slot.capturing.store(capturing, Ordering::Release);
        if let Some(notify) = &state.slot.on_region {
            notify(capturing);
        }
    }

    pub fn dispatch(&self, action: JsonValue) {
        let Some(state) = &self.state else {
            return;
        };
        match serde_json::from_value::<Action<StaticKey, StaticChord>>(action) {
            Ok(parsed) => {
                let mapped = parsed.map(|StaticKey(k)| k, |StaticChord(c)| c);
                #[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos"))]
                if let Action::SetRotation(rotation) = mapped {
                    if let Ok(mut guard) = state.slot.rotation.lock() {
                        *guard = rotation;
                    }
                    let target = state
                        .slot
                        .session_id
                        .as_deref()
                        .unwrap_or(crate::android::DEFAULT_SESSION_ID);
                    crate::android::set_rotation(target, rotation);
                    state.slot.toolbar_tx.send_modify(|s| s.rotation = rotation);
                }
                (state.slot.on_toolbar)(mapped);
            }
            Err(error) => tracing::warn!(%error, "invalid TSX viewer action"),
        }
    }
}

pub(crate) fn viewer_registry() -> Registry {
    let mut registry = Registry::ui_set("deskfleet/viewer");
    registry.class::<ViewerBridge>().register::<ViewerIcon>();
    registry
}

#[cfg_attr(target_env = "ohos", allow(dead_code))]
pub(crate) fn ui_sets() -> Vec<Registry> {
    vec![nsh_base::registry(), viewer_registry()]
}
