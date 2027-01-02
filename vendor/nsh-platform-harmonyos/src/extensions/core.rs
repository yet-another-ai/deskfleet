//! Public extension points for HarmonyOS `nshm` crates and app Rust code.
//!
//! Mirrors the generic hooks `nsh-platform-ios` (`presenting_controller`,
//! `on_application_event`, `prepare_image`) and `nsh-platform-android`
//! (`with_env`, `activity::start_for_result`, `picker::prepare_image`) expose,
//! keeping platform-specific capabilities out of the core runtime.

use std::{
    collections::VecDeque,
    fmt,
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
};

use nsh_core::{
    geometry::{DevicePixels, Size},
    picker::{Encoding, PickRequest},
};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub(crate) const MAX_IMAGE_BYTES: usize = 64 << 20;
pub(crate) const MAX_IMAGE_PIXELS: u64 = 64_000_000;
const MAX_PENDING_WANTS: usize = 16;

/// Why a HarmonyOS UI-thread extension call could not run or failed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum ExtensionError {
    /// No `NshSurface` session has been created yet.
    NotStarted,
    /// No active UI session is available, or the session closed before the task ran.
    NoSession(String),
    /// The ArkTS / N-API callback returned an error.
    Failed(String),
}

impl fmt::Display for ExtensionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotStarted => f.write_str("no NshSurface session has been created yet"),
            Self::NoSession(why) | Self::Failed(why) => f.write_str(why),
        }
    }
}

impl std::error::Error for ExtensionError {}

/// A HarmonyOS `Want` passed to [`crate::ability::start_for_result`] or
/// delivered to [`crate::ability::on_want`] / [`crate::launch_want`].
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct Want {
    /// Target application bundle name.
    #[serde(rename = "bundleName", skip_serializing_if = "Option::is_none")]
    pub bundle_name: Option<String>,
    /// Target HAP module name.
    #[serde(rename = "moduleName", skip_serializing_if = "Option::is_none")]
    pub module_name: Option<String>,
    /// Target UIAbility name.
    #[serde(rename = "abilityName", skip_serializing_if = "Option::is_none")]
    pub ability_name: Option<String>,
    /// Implicit or explicit action (e.g. `"ohos.want.action.viewData"`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    /// Target URI.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    /// MIME type (`Want.type`).
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    /// Ability launch flags (`Want.flags`, e.g. `wantConstant.Flags`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flags: Option<u32>,
    /// Target entities (`Want.entities`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entities: Vec<String>,
    /// JSON-compatible entries of `Want.parameters`.
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub parameters: Map<String, Value>,
}

/// The result answered by `UIAbilityContext.startAbilityForResult`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct AbilityResult {
    /// Result code returned by the started Ability (`0` is [`crate::ability::RESULT_OK`]).
    #[serde(rename = "resultCode", default)]
    pub result_code: i32,
    /// Optional result `Want` carrying returned parameters or URI.
    #[serde(default)]
    pub want: Option<Want>,
}

/// Why [`crate::ability::start_for_result`] could not start or complete.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum AbilityError {
    /// No `NshSurface` session has been created yet.
    NotStarted,
    /// No foreground Ability is available, or the session closed before a result arrived.
    NoAbility(String),
    /// Starting the Ability failed; `code` carries the HarmonyOS `BusinessError.code` when present.
    Failed {
        /// HarmonyOS `BusinessError.code` when reported by ArkTS.
        code: Option<i32>,
        /// Error description returned by ArkTS or serialization.
        message: String,
    },
}

impl fmt::Display for AbilityError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotStarted => f.write_str("no NshSurface session has been created yet"),
            Self::NoAbility(why) => f.write_str(why),
            Self::Failed {
                code: Some(code),
                message,
            } => write!(f, "{message} (code {code})"),
            Self::Failed {
                code: None,
                message,
            } => f.write_str(message),
        }
    }
}

impl std::error::Error for AbilityError {}

/// Which `UIAbility` lifecycle callback delivered a [`Want`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbilityWantKind {
    /// Cold launch (`UIAbility.onCreate`).
    Create,
    /// Warm re-entry (`UIAbility.onNewWant`).
    NewWant,
}

impl AbilityWantKind {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw {
            "create" => Some(Self::Create),
            "new-want" => Some(Self::NewWant),
            _ => None,
        }
    }
}

/// A `Want` delivered to the host `UIAbility`.
#[derive(Debug, Clone, PartialEq)]
#[non_exhaustive]
pub struct AbilityWantEvent {
    /// Whether this `Want` arrived in `onCreate` or `onNewWant`.
    pub kind: AbilityWantKind,
    /// Sanitized `Want` payload.
    pub want: Want,
}

type WantObserver = Arc<dyn Fn(&AbilityWantEvent) + Send + Sync>;

struct ObserverSlot {
    id: u64,
    callback: WantObserver,
    /// Pending events (buffered replay followed by live deliveries) drained in
    /// strict FIFO order by one thread at a time so live wants never overtake
    /// replayed buffered wants.
    queue: Mutex<(VecDeque<AbilityWantEvent>, bool)>,
}

struct DrainReset<'a>(&'a Mutex<(VecDeque<AbilityWantEvent>, bool)>);

impl Drop for DrainReset<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).1 = false;
    }
}

impl ObserverSlot {
    pub(crate) fn new(
        id: u64,
        callback: WantObserver,
        initial: VecDeque<AbilityWantEvent>,
    ) -> Self {
        Self {
            id,
            callback,
            queue: Mutex::new((initial, false)),
        }
    }

    fn enqueue(&self, event: AbilityWantEvent) {
        self.queue
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .0
            .push_back(event);
        self.drain();
    }

    fn drain(&self) {
        loop {
            let next = {
                let mut state = self.queue.lock().unwrap_or_else(|e| e.into_inner());
                if state.1 {
                    return;
                }
                let Some(event) = state.0.pop_front() else {
                    return;
                };
                state.1 = true;
                event
            };
            let reset = DrainReset(&self.queue);
            (self.callback)(&next);
            drop(reset);
        }
    }
}

struct WantHubInner {
    next_id: u64,
    launch: Option<Want>,
    pending_new_wants: VecDeque<AbilityWantEvent>,
    observers: Vec<Arc<ObserverSlot>>,
}

pub(crate) struct WantHub(Mutex<WantHubInner>);

impl WantHub {
    pub(crate) fn new() -> Self {
        Self(Mutex::new(WantHubInner {
            next_id: 1,
            launch: None,
            pending_new_wants: VecDeque::new(),
            observers: Vec::new(),
        }))
    }

    pub(crate) fn launch_want(&self) -> Option<Want> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .launch
            .clone()
    }

    pub(crate) fn deliver(&self, kind: AbilityWantKind, want: Want) {
        let event = AbilityWantEvent { kind, want };
        let slots: Vec<Arc<ObserverSlot>> = {
            let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if kind == AbilityWantKind::Create {
                inner.launch = Some(event.want.clone());
            }
            if inner.observers.is_empty() {
                if kind == AbilityWantKind::NewWant {
                    if inner.pending_new_wants.len() >= MAX_PENDING_WANTS {
                        inner.pending_new_wants.pop_front();
                    }
                    inner.pending_new_wants.push_back(event);
                }
                return;
            }
            inner.observers.clone()
        };
        for slot in slots {
            slot.enqueue(event.clone());
        }
    }

    pub(crate) fn subscribe(&self, observer: WantObserver) -> u64 {
        let slot = {
            let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
            let replay = if inner.observers.is_empty() {
                std::mem::take(&mut inner.pending_new_wants)
            } else {
                VecDeque::new()
            };
            let id = inner.next_id;
            inner.next_id = inner.next_id.wrapping_add(1).max(1);
            let slot = Arc::new(ObserverSlot::new(id, observer, replay));
            inner.observers.push(slot.clone());
            slot
        };
        slot.drain();
        slot.id
    }

    pub(crate) fn unsubscribe(&self, id: u64) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .observers
            .retain(|slot| slot.id != id);
    }
}

/// Subscription handle returned by [`crate::on_ability_want`]. Dropping it
/// unregisters the observer; call [`Self::detach`] to keep it active for the
/// lifetime of the process (the usual choice inside `#[native_module]`).
pub struct WantObserverGuard {
    unsubscribe: Option<Box<dyn FnOnce() + Send>>,
}

impl WantObserverGuard {
    pub(crate) fn new(unsubscribe: impl FnOnce() + Send + 'static) -> Self {
        Self {
            unsubscribe: Some(Box::new(unsubscribe)),
        }
    }

    /// Keeps this observer registered for the lifetime of the process.
    pub fn detach(mut self) {
        self.unsubscribe = None;
    }
}

impl Drop for WantObserverGuard {
    fn drop(&mut self) {
        if let Some(unsubscribe) = self.unsubscribe.take() {
            unsubscribe();
        }
    }
}

impl fmt::Debug for WantObserverGuard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WantObserverGuard")
            .field("active", &self.unsubscribe.is_some())
            .finish()
    }
}

struct OnceState<T> {
    value: Option<T>,
    closed: bool,
    waker: Option<Waker>,
}

pub(crate) struct OnceSender<T>(Arc<Mutex<OnceState<T>>>);

impl<T> OnceSender<T> {
    pub(crate) fn send(self, value: T) {
        let waker = {
            let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
            s.value = Some(value);
            s.waker.take()
        };
        if let Some(w) = waker {
            w.wake();
        }
    }
}

impl<T> Drop for OnceSender<T> {
    fn drop(&mut self) {
        let waker = {
            let mut s = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if s.value.is_none() {
                s.closed = true;
                s.waker.take()
            } else {
                None
            }
        };
        if let Some(w) = waker {
            w.wake();
        }
    }
}

pub(crate) struct OnceFuture<T> {
    state: Arc<Mutex<OnceState<T>>>,
    on_closed: Option<fn() -> T>,
}

impl<T> Unpin for OnceFuture<T> {}

impl<T> OnceFuture<T> {
    pub(crate) fn channel(on_closed: fn() -> T) -> (OnceSender<T>, Self) {
        let state = Arc::new(Mutex::new(OnceState {
            value: None,
            closed: false,
            waker: None,
        }));
        (
            OnceSender(state.clone()),
            Self {
                state,
                on_closed: Some(on_closed),
            },
        )
    }

    pub(crate) fn ready(value: T) -> Self {
        Self {
            state: Arc::new(Mutex::new(OnceState {
                value: Some(value),
                closed: false,
                waker: None,
            })),
            on_closed: None,
        }
    }
}

impl<T> Future for OnceFuture<T> {
    type Output = T;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(v) = s.value.take() {
            return Poll::Ready(v);
        }
        if s.closed {
            drop(s);
            return Poll::Ready(self
                .on_closed
                .take()
                .expect("OnceFuture polled after completion")(
            ));
        }
        s.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

pub(crate) struct PendingTable<T> {
    next_id: u32,
    entries: FxHashMap<u32, (u32, T)>,
}

impl<T> Default for PendingTable<T> {
    fn default() -> Self {
        Self {
            next_id: 1,
            entries: FxHashMap::default(),
        }
    }
}

impl<T> PendingTable<T> {
    pub(crate) fn insert(&mut self, session_id: u32, value: T) -> Option<u32> {
        for _ in 0..1024 {
            let id = self.next_id;
            self.next_id = self.next_id.wrapping_add(1).max(1);
            if let std::collections::hash_map::Entry::Vacant(e) = self.entries.entry(id) {
                e.insert((session_id, value));
                return Some(id);
            }
        }
        None
    }

    pub(crate) fn take(&mut self, id: u32) -> Option<T> {
        self.entries.remove(&id).map(|(_, value)| value)
    }

    pub(crate) fn drain_session(&mut self, session_id: u32) -> Vec<T> {
        let keys: Vec<u32> = self
            .entries
            .iter()
            .filter_map(|(&id, (sid, _))| (*sid == session_id).then_some(id))
            .collect();
        keys.into_iter()
            .filter_map(|id| self.entries.remove(&id).map(|(_, v)| v))
            .collect()
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum ExifOrientation {
    #[default]
    Normal,
    FlipHorizontal,
    Rotate180,
    FlipVertical,
    Transpose,
    Rotate90,
    Transverse,
    Rotate270,
}

impl ExifOrientation {
    fn from_tag(tag: u16) -> Option<Self> {
        Some(match tag {
            1 => Self::Normal,
            2 => Self::FlipHorizontal,
            3 => Self::Rotate180,
            4 => Self::FlipVertical,
            5 => Self::Transpose,
            6 => Self::Rotate90,
            7 => Self::Transverse,
            8 => Self::Rotate270,
            _ => return None,
        })
    }

    pub(crate) fn parse_property(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if let Ok(tag) = trimmed.parse::<u16>() {
            return Self::from_tag(tag);
        }
        match trimmed.to_ascii_lowercase().as_str() {
            "top-left" | "horizontal" | "normal" => Some(Self::Normal),
            "top-right" | "mirror horizontal" => Some(Self::FlipHorizontal),
            "bottom-right" | "rotate 180" => Some(Self::Rotate180),
            "bottom-left" | "mirror vertical" => Some(Self::FlipVertical),
            "left-top" | "mirror horizontal and rotate 270 cw" => Some(Self::Transpose),
            "right-top" | "rotate 90 cw" => Some(Self::Rotate90),
            "right-bottom" | "mirror horizontal and rotate 90 cw" => Some(Self::Transverse),
            "left-bottom" | "rotate 270 cw" => Some(Self::Rotate270),
            _ => None,
        }
    }

    pub(crate) fn swaps_axes(self) -> bool {
        matches!(
            self,
            Self::Transpose | Self::Rotate90 | Self::Transverse | Self::Rotate270
        )
    }

    pub(crate) fn display_dimensions(self, raw_width: u32, raw_height: u32) -> (u32, u32) {
        if self.swaps_axes() {
            (raw_height, raw_width)
        } else {
            (raw_width, raw_height)
        }
    }
}

/// Parses EXIF Orientation (TIFF IFD0 tag `0x0112`) from a JPEG APP1 segment.
/// Used as a fallback when `ImageSource::get_image_property("Orientation")`
/// does not report a value.
pub(crate) fn parse_jpeg_exif_orientation(bytes: &[u8]) -> Option<ExifOrientation> {
    if bytes.len() < 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return None;
    }
    let mut pos = 2usize;
    while pos + 1 < bytes.len() {
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        let marker = bytes[pos];
        pos += 1;
        // SOS or EOI terminates metadata headers.
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        // Standalone markers carry no length field.
        if marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            continue;
        }
        if pos + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            break;
        }
        let payload = &bytes[pos + 2..pos + seg_len];
        pos += seg_len;
        if marker != 0xE1 || !payload.starts_with(b"Exif\0\0") {
            continue;
        }
        let tiff = &payload[6..];
        if tiff.len() < 8 {
            continue;
        }
        let little_endian = match &tiff[0..2] {
            b"II" => true,
            b"MM" => false,
            _ => continue,
        };
        let read_u16 = |off: usize| -> Option<u16> {
            let slice: [u8; 2] = tiff.get(off..off + 2)?.try_into().ok()?;
            Some(if little_endian {
                u16::from_le_bytes(slice)
            } else {
                u16::from_be_bytes(slice)
            })
        };
        let read_u32 = |off: usize| -> Option<u32> {
            let slice: [u8; 4] = tiff.get(off..off + 4)?.try_into().ok()?;
            Some(if little_endian {
                u32::from_le_bytes(slice)
            } else {
                u32::from_be_bytes(slice)
            })
        };
        if read_u16(2)? != 0x002A {
            continue;
        }
        let ifd0 = read_u32(4)? as usize;
        let count = read_u16(ifd0)? as usize;
        let entries_start = ifd0.checked_add(2)?;
        for i in 0..count.min(256) {
            let entry = entries_start.checked_add(i.checked_mul(12)?)?;
            if entry.checked_add(12)? > tiff.len() {
                break;
            }
            let tag = read_u16(entry)?;
            let field_type = read_u16(entry + 2)?;
            let num_values = read_u32(entry + 4)?;
            if tag == 0x0112 && field_type == 3 && num_values >= 1 {
                let value = read_u16(entry + 8)?;
                return ExifOrientation::from_tag(value);
            }
        }
    }
    None
}

pub(crate) fn decode_target_dimensions(
    raw_width: u32,
    raw_height: u32,
    orientation: ExifOrientation,
    request: &PickRequest,
) -> Option<(u32, u32)> {
    let (display_w, display_h) = orientation.display_dimensions(raw_width, raw_height);
    let display = Size::new(
        DevicePixels(i32::try_from(display_w).ok()?),
        DevicePixels(i32::try_from(display_h).ok()?),
    );
    let scaled = request.scaled_size(display);
    if scaled == display {
        return None;
    }
    let scaled_w = u32::try_from(scaled.width.0).ok()?;
    let scaled_h = u32::try_from(scaled.height.0).ok()?;
    if orientation.swaps_axes() {
        Some((scaled_h, scaled_w))
    } else {
        Some((scaled_w, scaled_h))
    }
}

pub(crate) fn resolve_encoding(
    request: &PickRequest,
    source_mime: &str,
    display_size: Size<DevicePixels>,
    force_jpeg: bool,
) -> Encoding {
    if force_jpeg {
        Encoding::Jpeg
    } else {
        request.needs_encoding(source_mime, display_size)
    }
}

pub(crate) fn encode_mime_and_quality(
    encoding: Encoding,
    request: &PickRequest,
) -> Option<(&'static str, u32)> {
    match encoding {
        Encoding::Keep => None,
        Encoding::Png => Some(("image/png", 100)),
        Encoding::Jpeg => {
            let quality = ((request.jpeg_quality().0 * 100.0).round() as u32).clamp(1, 100);
            Some(("image/jpeg", quality))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        task::{Wake, Waker},
    };

    use nsh_core::geometry::{DevicePixels, Percentage};
    use serde_json::json;

    use super::*;

    struct Hits(AtomicUsize);
    impl Wake for Hits {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn once_future_delivers_value_and_recovers_if_sender_drops() {
        let hits = Arc::new(Hits(AtomicUsize::new(0)));
        let waker = Waker::from(hits.clone());
        let mut cx = Context::from_waker(&waker);

        let (tx, mut fut) = OnceFuture::channel(|| Err("closed"));
        assert_eq!(Pin::new(&mut fut).poll(&mut cx), Poll::Pending);
        tx.send(Ok(42));
        assert_eq!(hits.0.load(Ordering::SeqCst), 1);
        assert_eq!(Pin::new(&mut fut).poll(&mut cx), Poll::Ready(Ok(42)));

        let (tx2, mut fut2) = OnceFuture::<Result<i32, &str>>::channel(|| Err("dropped"));
        assert_eq!(Pin::new(&mut fut2).poll(&mut cx), Poll::Pending);
        drop(tx2);
        assert_eq!(hits.0.load(Ordering::SeqCst), 2);
        assert_eq!(
            Pin::new(&mut fut2).poll(&mut cx),
            Poll::Ready(Err("dropped"))
        );

        let mut ready = OnceFuture::ready(99);
        assert_eq!(Pin::new(&mut ready).poll(&mut cx), Poll::Ready(99));
    }

    #[test]
    fn want_hub_keeps_launch_want_buffers_new_wants_and_supports_reentrancy() {
        let hub = Arc::new(WantHub::new());
        let create_want = Want {
            uri: Some("myapp://launch".into()),
            ..Default::default()
        };
        hub.deliver(AbilityWantKind::Create, create_want.clone());
        assert_eq!(hub.launch_want(), Some(create_want));

        for i in 0..(MAX_PENDING_WANTS + 4) {
            hub.deliver(
                AbilityWantKind::NewWant,
                Want {
                    uri: Some(format!("myapp://item/{i}")),
                    ..Default::default()
                },
            );
        }

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_a = seen.clone();
        let hub_a = hub.clone();
        let obs_a: WantObserver = Arc::new(move |event| {
            assert!(hub_a.launch_want().is_some());
            seen_a
                .lock()
                .unwrap()
                .push(event.want.uri.clone().unwrap_or_default());
        });
        let id_a = hub.subscribe(obs_a);
        assert_eq!(seen.lock().unwrap().len(), MAX_PENDING_WANTS);
        assert_eq!(
            seen.lock().unwrap().first().map(String::as_str),
            Some("myapp://item/4")
        );
        assert_eq!(
            seen.lock().unwrap().last().map(String::as_str),
            Some("myapp://item/19")
        );

        let seen_b = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_b_cb = seen_b.clone();
        let id_b = hub.subscribe(Arc::new(move |event| {
            seen_b_cb
                .lock()
                .unwrap()
                .push(event.want.uri.clone().unwrap_or_default());
        }));
        assert!(seen_b.lock().unwrap().is_empty());

        hub.deliver(
            AbilityWantKind::NewWant,
            Want {
                uri: Some("myapp://live".into()),
                ..Default::default()
            },
        );
        assert_eq!(seen.lock().unwrap().last().unwrap(), "myapp://live");
        assert_eq!(*seen_b.lock().unwrap(), vec!["myapp://live"]);

        hub.unsubscribe(id_a);
        hub.deliver(
            AbilityWantKind::NewWant,
            Want {
                uri: Some("myapp://after".into()),
                ..Default::default()
            },
        );
        assert_eq!(seen.lock().unwrap().last().unwrap(), "myapp://live");
        assert_eq!(
            *seen_b.lock().unwrap(),
            vec!["myapp://live", "myapp://after"]
        );
        hub.unsubscribe(id_b);
    }

    #[test]
    fn want_observer_guard_unsubscribes_on_drop_unless_detached() {
        let dropped = Arc::new(AtomicUsize::new(0));
        {
            let d = dropped.clone();
            let _guard = WantObserverGuard::new(move || {
                d.fetch_add(1, Ordering::SeqCst);
            });
        }
        assert_eq!(dropped.load(Ordering::SeqCst), 1);

        {
            let d = dropped.clone();
            let guard = WantObserverGuard::new(move || {
                d.fetch_add(1, Ordering::SeqCst);
            });
            guard.detach();
        }
        assert_eq!(dropped.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn pending_table_drains_only_closed_session() {
        let mut table = PendingTable::default();
        let a = table.insert(1, "s1-a").unwrap();
        let b = table.insert(1, "s1-b").unwrap();
        let c = table.insert(2, "s2-c").unwrap();
        assert_eq!(table.take(a), Some("s1-a"));
        assert_eq!(table.drain_session(1), vec!["s1-b"]);
        assert_eq!(table.take(b), None);
        assert_eq!(table.take(c), Some("s2-c"));
    }

    #[test]
    fn want_and_ability_result_roundtrip_json() {
        let mut want = Want {
            bundle_name: Some("com.example.cam".into()),
            ability_name: Some("EntryAbility".into()),
            action: Some("ohos.want.action.imageCapture".into()),
            flags: Some(0x1000_0001),
            ..Default::default()
        };
        want.parameters
            .insert("supportMultiMode".into(), json!(false));

        let serialized = serde_json::to_value(&want).unwrap();
        assert_eq!(serialized["bundleName"], "com.example.cam");
        assert_eq!(serialized["abilityName"], "EntryAbility");
        assert_eq!(serialized["action"], "ohos.want.action.imageCapture");
        assert_eq!(serialized["flags"], 0x1000_0001u32);
        assert_eq!(serialized["parameters"]["supportMultiMode"], false);
        assert!(serialized.get("uri").is_none());

        let result: AbilityResult = serde_json::from_value(json!({
            "resultCode": 0,
            "want": {
                "uri": "file://media/Photo/1/IMG_001.jpg",
                "flags": 1,
                "parameters": { "resourceUri": "file://media/Photo/1/IMG_001.jpg" }
            }
        }))
        .unwrap();
        assert_eq!(result.result_code, 0);
        let returned = result.want.unwrap();
        assert_eq!(returned.flags, Some(1));
        assert_eq!(
            returned.uri.as_deref(),
            Some("file://media/Photo/1/IMG_001.jpg")
        );
        assert_eq!(
            returned.parameters["resourceUri"],
            "file://media/Photo/1/IMG_001.jpg"
        );
    }

    #[test]
    fn want_hub_preserves_fifo_order_when_live_want_arrives_during_replay() {
        let hub = Arc::new(WantHub::new());
        hub.deliver(
            AbilityWantKind::NewWant,
            Want {
                uri: Some("myapp://buffered/1".into()),
                ..Default::default()
            },
        );
        hub.deliver(
            AbilityWantKind::NewWant,
            Want {
                uri: Some("myapp://buffered/2".into()),
                ..Default::default()
            },
        );

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_cb = seen.clone();
        let hub_cb = hub.clone();
        let injected = Arc::new(AtomicUsize::new(0));
        let id = hub.subscribe(Arc::new(move |event| {
            let uri = event.want.uri.clone().unwrap_or_default();
            seen_cb.lock().unwrap().push(uri);
            if injected.fetch_add(1, Ordering::SeqCst) == 0 {
                // Live want arriving mid-replay must queue behind buffered/2.
                hub_cb.deliver(
                    AbilityWantKind::NewWant,
                    Want {
                        uri: Some("myapp://live/3".into()),
                        ..Default::default()
                    },
                );
            }
        }));
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                "myapp://buffered/1".to_owned(),
                "myapp://buffered/2".to_owned(),
                "myapp://live/3".to_owned(),
            ]
        );
        hub.unsubscribe(id);
    }

    #[test]
    fn exif_orientation_parsing_and_jpeg_app1_extraction() {
        assert_eq!(
            ExifOrientation::parse_property("Right-top"),
            Some(ExifOrientation::Rotate90)
        );
        assert_eq!(
            ExifOrientation::parse_property("6"),
            Some(ExifOrientation::Rotate90)
        );
        assert_eq!(
            ExifOrientation::parse_property("Left-bottom"),
            Some(ExifOrientation::Rotate270)
        );
        assert_eq!(
            ExifOrientation::parse_property("Top-left"),
            Some(ExifOrientation::Normal)
        );
        assert_eq!(ExifOrientation::parse_property("default_exif_value"), None);
        assert_eq!(
            ExifOrientation::Rotate90.display_dimensions(40, 20),
            (20, 40)
        );
        assert_eq!(
            ExifOrientation::Rotate180.display_dimensions(40, 20),
            (40, 20)
        );

        // Minimal JPEG with big-endian (MM) APP1 EXIF Orientation = 6.
        let mut jpeg_mm = vec![0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x22];
        jpeg_mm.extend_from_slice(b"Exif\0\0");
        jpeg_mm.extend_from_slice(b"MM");
        jpeg_mm.extend_from_slice(&0x002Au16.to_be_bytes());
        jpeg_mm.extend_from_slice(&8u32.to_be_bytes());
        jpeg_mm.extend_from_slice(&1u16.to_be_bytes());
        jpeg_mm.extend_from_slice(&0x0112u16.to_be_bytes());
        jpeg_mm.extend_from_slice(&3u16.to_be_bytes());
        jpeg_mm.extend_from_slice(&1u32.to_be_bytes());
        jpeg_mm.extend_from_slice(&6u16.to_be_bytes());
        jpeg_mm.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        jpeg_mm.extend_from_slice(&[0xFF, 0xD9]);
        assert_eq!(
            parse_jpeg_exif_orientation(&jpeg_mm),
            Some(ExifOrientation::Rotate90)
        );

        // Minimal JPEG with little-endian (II) APP1 EXIF Orientation = 8.
        let mut jpeg_ii = vec![0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x22];
        jpeg_ii.extend_from_slice(b"Exif\0\0");
        jpeg_ii.extend_from_slice(b"II");
        jpeg_ii.extend_from_slice(&0x002Au16.to_le_bytes());
        jpeg_ii.extend_from_slice(&8u32.to_le_bytes());
        jpeg_ii.extend_from_slice(&1u16.to_le_bytes());
        jpeg_ii.extend_from_slice(&0x0112u16.to_le_bytes());
        jpeg_ii.extend_from_slice(&3u16.to_le_bytes());
        jpeg_ii.extend_from_slice(&1u32.to_le_bytes());
        jpeg_ii.extend_from_slice(&8u16.to_le_bytes());
        jpeg_ii.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        jpeg_ii.extend_from_slice(&[0xFF, 0xD9]);
        assert_eq!(
            parse_jpeg_exif_orientation(&jpeg_ii),
            Some(ExifOrientation::Rotate270)
        );
    }

    #[test]
    fn image_preparation_sizing_and_encoding_decisions() {
        use nsh_core::picker::PickFormat;

        let mut req = PickRequest::new(false, 1);
        let s_800x600 = Size::new(DevicePixels(800), DevicePixels(600));
        assert_eq!(req.needs_encoding("image/jpeg", s_800x600), Encoding::Keep);
        assert_eq!(req.needs_encoding("image/heic", s_800x600), Encoding::Jpeg);
        // Default JPEG quality matches nsh_core::picker::DEFAULT_QUALITY (90).
        assert_eq!(
            encode_mime_and_quality(Encoding::Jpeg, &req),
            Some(("image/jpeg", 90))
        );

        // Quality set on a PNG does NOT force lossy JPEG conversion.
        req.quality = Some(Percentage(0.7));
        assert_eq!(req.needs_encoding("image/png", s_800x600), Encoding::Keep);
        assert_eq!(req.needs_encoding("image/jpeg", s_800x600), Encoding::Jpeg);
        assert_eq!(
            encode_mime_and_quality(Encoding::Jpeg, &req),
            Some(("image/jpeg", 70))
        );

        // Resized PNG stays PNG even when quality is set.
        req.max_dimension = Some(DevicePixels(512));
        assert_eq!(req.needs_encoding("image/png", s_800x600), Encoding::Png);
        assert_eq!(
            encode_mime_and_quality(Encoding::Png, &req),
            Some(("image/png", 100))
        );

        // EXIF Rotate90 40x20 raw -> 20x40 display -> scaled to max 32 -> 16x32 display -> 32x16 raw decode.
        let mut scale_req = PickRequest::new(false, 1);
        scale_req.max_dimension = Some(DevicePixels(32));
        assert_eq!(
            decode_target_dimensions(40, 20, ExifOrientation::Rotate90, &scale_req),
            Some((32, 16))
        );
        assert_eq!(
            decode_target_dimensions(40, 20, ExifOrientation::Normal, &scale_req),
            Some((32, 16))
        );
        scale_req.max_dimension = Some(DevicePixels(100));
        assert_eq!(
            decode_target_dimensions(40, 20, ExifOrientation::Rotate90, &scale_req),
            None
        );

        // Current format leaves HEIC untouched when not scaled.
        let mut cur = PickRequest::new(false, 1);
        cur.format = PickFormat::Current;
        assert_eq!(cur.needs_encoding("image/heic", s_800x600), Encoding::Keep);

        // `force_jpeg = true` (used for Photos.thumbnail FD fallback) always encodes
        // PNG / GIF / WebP as JPEG regardless of size, while `force_jpeg = false`
        // keeps `Photos.load` / `Picker` format preservation intact.
        let mut thumb_req = PickRequest::new(false, 1);
        thumb_req.max_dimension = Some(DevicePixels(256));
        let small = Size::new(DevicePixels(128), DevicePixels(128));
        let large = Size::new(DevicePixels(1024), DevicePixels(768));
        for mime in ["image/png", "image/gif", "image/webp"] {
            assert_eq!(
                resolve_encoding(&thumb_req, mime, small, false),
                Encoding::Keep
            );
            assert_eq!(
                resolve_encoding(&thumb_req, mime, small, true),
                Encoding::Jpeg
            );
            assert_eq!(
                resolve_encoding(&thumb_req, mime, large, true),
                Encoding::Jpeg
            );
        }
        assert_eq!(
            resolve_encoding(&thumb_req, "image/png", large, false),
            Encoding::Png
        );
    }
}
