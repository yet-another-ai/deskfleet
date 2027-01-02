//! Host session and system services. Each render attachment owns its
//! engine and reply queue; services retain only weak reply routes.

use std::{
    cell::RefCell,
    path::PathBuf,
    sync::{
        Arc, LazyLock, Mutex, Weak,
        atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering},
        mpsc,
    },
    thread,
};

use napi_derive_ohos::napi;
use napi_ohos::{
    Env, Error, Result, Status,
    bindgen_prelude::{FunctionRef, Object, ObjectRef},
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use nsh_core::{EventKind, EventPayload, PayloadValue};
use ohos_resource_manager_binding::{RawFile, ResourceManager};
use rustc_hash::FxHashMap;

use crate::app::{
    environment::NshEnvironment,
    runtime::{Dispatcher, Message},
};

const MAX_RESOURCE: usize = 64 << 20;

static NEXT_SESSION_ID: AtomicU32 = AtomicU32::new(1);
static HAS_CREATED_SESSION: AtomicBool = AtomicBool::new(false);
static SESSIONS: LazyLock<Mutex<FxHashMap<u32, Weak<Services>>>> = LazyLock::new(Mutex::default);

struct UiSession {
    // The window owns the last UI lifetime, independent of resource workers.
    services: Arc<Services>,
    tab_bar: std::rc::Rc<crate::interop::component::TabFactory>,
    apply_batch: std::rc::Rc<FunctionRef<crate::interop::sdk::Batch, ()>>,
    #[cfg_attr(not(feature = "dev"), allow(dead_code))]
    query_window_display_id: Option<std::rc::Rc<FunctionRef<i32, Option<f64>>>>,
    frame_factory: std::rc::Rc<super::frame_source::Factory>,
    surfaces: Vec<crate::app::surface::LifecycleRoute>,
    ui_context: Option<(Env, ObjectRef)>,
}

impl Drop for UiSession {
    fn drop(&mut self) {
        if let Some((env, context)) = self.ui_context.take()
            && let Err(error) = context.unref(&env)
        {
            log::error!("OHOS UIContext release: {error}");
        }
    }
}

thread_local! {
    static UI_SESSIONS: RefCell<FxHashMap<u32, UiSession>> = RefCell::default();
}

#[napi(object)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct AvoidRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

#[napi(object)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct AvoidArea {
    pub visible: bool,
    pub left_rect: AvoidRect,
    pub top_rect: AvoidRect,
    pub right_rect: AvoidRect,
    pub bottom_rect: AvoidRect,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub(crate) struct HostInit {
    pub share_available: Option<bool>,
    pub speech_available: Option<bool>,
    pub location_available: Option<bool>,
    pub location_asked: Option<bool>,
    pub location_status: Option<String>,
    pub camera_picker_available: Option<bool>,
    pub photos_available: Option<bool>,
    pub photos_asked: Option<bool>,
    pub push_available: Option<bool>,
    pub sdk_api_version: i32,
    pub device_type: String,
    pub cache_dir: String,
    pub files_dir: String,
    pub pixel_ratio: f64,
    pub max_refresh_rate: Option<u32>,
    pub rtl: bool,
    pub lifecycle: String,
    pub color_mode: i32,
    pub font_size_scale: f64,
    pub language: String,
    pub languages: Option<Vec<String>>,
    pub time_zone: Option<String>,
    pub regional_locale: Option<String>,
    pub is_24_hour_clock: Option<bool>,
    pub screen_reader: bool,
    pub reduce_motion: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub(crate) struct HostCommand {
    pub system: Option<crate::services::system::SystemCommand>,
    pub kind: String,
    pub enabled: Option<bool>,
    pub light_content: Option<bool>,
    pub animated: Option<bool>,
    pub polite: Option<bool>,
    pub text: Option<String>,
    pub announcement: Option<String>,
    pub element_id: Option<i64>,
    pub surface_id: Option<u32>,
    pub custom_id: Option<String>,
    pub window_id: Option<u32>,
    pub open_id: Option<u32>,
    pub limit: Option<u32>,
    pub filters: Option<Vec<String>>,
    pub url: Option<String>,
    pub orientations: Option<u32>,
}

pub(crate) type HostCommandCallback =
    ThreadsafeFunction<HostCommand, (), HostCommand, Status, false>;

#[derive(Clone, Debug)]
pub(crate) struct CustomImeEvent {
    pub(crate) token: u64,
    pub(crate) node_id: nsh_core::NodeId,
    pub(crate) kind: String,
    pub(crate) text: String,
    pub(crate) count: i32,
}

pub(crate) fn dispatcher_surface_id(route: &Arc<Dispatcher>) -> usize {
    Arc::as_ptr(route) as usize
}

/// Host session and surface ownership attached to each engine's [`nsh_core::element::EngineContext`].
///
/// Holds only a `Weak<Services>` so keeping the owner inside `EngineConfig`
/// never extends a closed host session's lifetime.
pub(crate) struct EngineOwner {
    host: Weak<Services>,
    surface_id: u32,
}

impl EngineOwner {
    pub(crate) fn new(host: &Arc<Services>, surface_id: u32) -> Self {
        Self {
            host: Arc::downgrade(host),
            surface_id,
        }
    }

    #[cfg_attr(not(feature = "share"), allow(dead_code))]
    pub(crate) fn host(&self) -> Option<Arc<Services>> {
        let host = self.host.upgrade()?;
        host.check().ok()?;
        Some(host)
    }

    #[cfg_attr(not(feature = "share"), allow(dead_code))]
    pub(crate) fn surface_id(&self) -> Option<u32> {
        (self.surface_id != 0).then_some(self.surface_id)
    }
}

pub(crate) fn get(session_id: u32) -> Result<Arc<Services>> {
    let services = {
        let mut sessions = SESSIONS.lock().unwrap();
        sessions.retain(|_, weak| weak.strong_count() > 0);
        sessions
            .get(&session_id)
            .and_then(Weak::upgrade)
            .ok_or_else(|| Error::from_reason("OHOS host session is closed"))?
    };
    services.check()?;
    Ok(services)
}

/// Resolves an active host session for platform extension points.
///
/// Prefers the most recently created focused (`lifecycle == "active"`) window,
/// then any visible foreground (`lifecycle != "background"`) window; when
/// `require_foreground` is `false`, falls back to any live session.
/// Returns `Err(false)` if no session has ever been created (`NotStarted`),
/// or `Err(true)` if sessions existed but none currently match.
pub(crate) fn any_active_session(
    require_foreground: bool,
) -> std::result::Result<Arc<Services>, bool> {
    if !HAS_CREATED_SESSION.load(Ordering::Acquire) {
        return Err(false);
    }
    let live: Vec<(u32, Arc<Services>)> = {
        let mut sessions = SESSIONS.lock().unwrap();
        sessions.retain(|_, weak| weak.strong_count() > 0);
        sessions
            .iter()
            .filter_map(|(&id, weak)| {
                let host = weak.upgrade()?;
                host.check().ok()?;
                Some((id, host))
            })
            .collect()
    };
    if let Some((_, host)) = live
        .iter()
        .filter(|(_, host)| host.is_active_window())
        .max_by_key(|(id, _)| *id)
    {
        return Ok(host.clone());
    }
    if let Some((_, host)) = live
        .iter()
        .filter(|(_, host)| host.is_foreground())
        .max_by_key(|(id, _)| *id)
    {
        return Ok(host.clone());
    }
    if !require_foreground && let Some((_, host)) = live.iter().max_by_key(|(id, _)| *id) {
        return Ok(host.clone());
    }
    Err(true)
}

#[cfg_attr(not(feature = "push"), allow(dead_code))]
pub(crate) fn any_session_push_available() -> bool {
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.retain(|_, weak| weak.strong_count() > 0);
    sessions.values().any(|weak| {
        weak.upgrade()
            .is_some_and(|host| host.check().is_ok() && host.is_push_available())
    })
}

/// Resolves a live host session whose push provider is available, preferring
/// the newest active window, then any foreground window, then any live session.
#[cfg_attr(not(feature = "push"), allow(dead_code))]
pub(crate) fn any_push_session() -> Option<Arc<Services>> {
    let live: Vec<(u32, Arc<Services>)> = {
        let mut sessions = SESSIONS.lock().unwrap();
        sessions.retain(|_, weak| weak.strong_count() > 0);
        sessions
            .iter()
            .filter_map(|(&id, weak)| {
                let host = weak.upgrade()?;
                (host.check().is_ok() && host.is_push_available()).then_some((id, host))
            })
            .collect()
    };
    if let Some((_, host)) = live
        .iter()
        .filter(|(_, host)| host.is_active_window())
        .max_by_key(|(id, _)| *id)
    {
        return Some(host.clone());
    }
    if let Some((_, host)) = live
        .iter()
        .filter(|(_, host)| host.is_foreground())
        .max_by_key(|(id, _)| *id)
    {
        return Some(host.clone());
    }
    live.into_iter()
        .max_by_key(|(id, _)| *id)
        .map(|(_, host)| host)
}

/// Resolves an explicit window or the sole active UI session. Multiple active
/// windows require a context so a package never reads another Ability's resources.
#[cfg(feature = "js")]
pub(crate) fn resolve_context(
    env: &Env,
    context: Option<&napi_ohos::bindgen_prelude::Object<'_>>,
) -> Result<Arc<Services>> {
    if let Some(context) = context {
        return crate::app::entry::bind_session(env, context);
    }
    UI_SESSIONS.with(|sessions| {
        let sessions = sessions.borrow();
        let mut active = sessions
            .values()
            .filter(|session| session.services.is_foreground());
        let host = active.next().ok_or_else(|| {
            Error::from_reason("openResource requires a UIContext or an active NSH session")
        })?;
        if active.next().is_some() {
            return Err(Error::from_reason(
                "openResource requires UIContext when several windows are active",
            ));
        }
        host.services.check()?;
        Ok(host.services.clone())
    })
}

pub(crate) fn query_node_window_bounds(
    session_id: u32,
    node_id: nsh_core::NodeId,
    surface_id: Option<u32>,
) -> Option<AvoidRect> {
    let services = get(session_id).ok()?;
    if !services.is_foreground() {
        return None;
    }
    let selected = services.selected.lock().unwrap().clone();
    UI_SESSIONS.with(|sessions| {
        let sessions = sessions.borrow();
        let slot = sessions.get(&session_id)?;
        if let Some(surface_id) = surface_id {
            // Never cross into another surface when the caller identified its
            // originating surface, so colliding `NodeId`s cannot anchor in the
            // wrong view.
            return slot
                .surfaces
                .iter()
                .rev()
                .find(|s| s.id() == surface_id)
                .and_then(|s| s.node_window_bounds(node_id));
        }
        if let Some(bounds) = slot
            .surfaces
            .iter()
            .rev()
            .filter(|s| s.is_selected(&selected))
            .find_map(|s| s.node_window_bounds(node_id))
        {
            return Some(bounds);
        }
        slot.surfaces
            .iter()
            .rev()
            .filter(|s| !s.is_selected(&selected))
            .find_map(|s| s.node_window_bounds(node_id))
    })
}

pub(crate) fn close_ui_session(session_id: u32) {
    let ui_session = UI_SESSIONS.with(|sessions| sessions.borrow_mut().remove(&session_id));
    SESSIONS.lock().unwrap().remove(&session_id);
    if let Some(mut ui_session) = ui_session {
        // All UI retirement runs here, on the ArkTS callback thread, even when
        // chunks, trust verification or image IO still own Services references.
        ui_session.services.close();
        for surface in ui_session.surfaces.drain(..) {
            if let Err(error) = surface.dispose() {
                log::error!("OHOS session surface teardown: {error}");
            }
        }
    }
}

enum Operation {
    #[cfg(feature = "dev")]
    DevCopy {
        route: Weak<crate::app::surface::Queue>,
        revision: u64,
        text: String,
    },
    Pick {
        route: Weak<Dispatcher>,
        id: u32,
        request: nsh_core::picker::Pick,
        files: Vec<crate::services::system::PickedHandle>,
    },
    Stop,
}

type PendingPick = (u32, nsh_core::picker::Pick, Weak<Dispatcher>);
type WindowAreas = ([AvoidArea; 3], AvoidArea, Vec<AvoidRect>);

pub(crate) struct Services {
    id: u32,
    active: AtomicBool,
    #[cfg_attr(not(feature = "location"), allow(dead_code))]
    location_available: bool,
    #[cfg_attr(not(feature = "photos"), allow(dead_code))]
    photos_available: bool,
    #[cfg_attr(not(feature = "push"), allow(dead_code))]
    push_available: bool,
    #[cfg_attr(not(feature = "share"), allow(dead_code))]
    share_available: bool,
    appearance: std::sync::atomic::AtomicU8,
    orientations: std::sync::atomic::AtomicU8,
    pixel_ratio: AtomicU32,
    max_refresh_rate: AtomicU32,
    loads: AtomicUsize,
    resource_lock: Mutex<()>,
    resource_manager: Arc<ResourceManager>,
    cache_dir: PathBuf,
    files_dir: PathBuf,
    environment: Mutex<NshEnvironment>,
    routes: Mutex<Vec<Weak<Dispatcher>>>,
    focused: Mutex<Weak<Dispatcher>>,
    selected: Mutex<Weak<crate::app::surface::Queue>>,
    overlays: Mutex<Vec<(u64, Weak<Dispatcher>)>>,
    next_overlay: AtomicU64,
    keyboard: Mutex<Option<crate::input::keyboard::KeyboardWindow>>,
    custom_ime: Mutex<crate::input::custom_ime::CustomImeSlot<Weak<Dispatcher>>>,
    #[cfg(feature = "dev")]
    test_modifiers: Mutex<nsh_core::keymap::Modifiers>,
    window_id: AtomicU32,
    window_size: Mutex<(i32, i32)>,
    window_avoid: Mutex<Option<WindowAreas>>,
    desktop_window: Mutex<Option<nsh_core::desktop::WindowState>>,
    desktop_title_bar: Mutex<nsh_core::Edges<nsh_core::Points>>,
    desktop_displays: Mutex<Vec<nsh_core::desktop::Display>>,
    display_watcher: Mutex<Option<crate::services::desktop::DisplayWatcher>>,
    sub_window_platform_ids: Mutex<FxHashMap<u32, i32>>,
    #[cfg(feature = "api-23")]
    native_pointer_hidden: AtomicBool,
    pub(crate) system: crate::services::system::System,
    #[cfg_attr(not(feature = "camera"), allow(dead_code))]
    camera_picker_available: bool,
    command_tsfn: HostCommandCallback,
    next_open_id: AtomicU32,
    open_urls: Mutex<FxHashMap<u32, (u32, Weak<Dispatcher>)>>,
    picks: Mutex<FxHashMap<u32, PendingPick>>,
    queue: mpsc::SyncSender<Operation>,
}

pub(crate) struct Overlay {
    host: Weak<Services>,
    id: u64,
}
impl Drop for Overlay {
    fn drop(&mut self) {
        if let Some(host) = self.host.upgrade() {
            host.overlays
                .lock()
                .unwrap()
                .retain(|(id, _)| *id != self.id);
        }
    }
}
pub(crate) struct LoadPermit(Arc<Services>);
impl Drop for LoadPermit {
    fn drop(&mut self) {
        self.0.loads.fetch_sub(1, Ordering::AcqRel);
    }
}

impl Services {
    pub(crate) fn session_id(&self) -> u32 {
        self.id
    }

    #[cfg(feature = "location")]
    pub(crate) fn is_location_available(&self) -> bool {
        self.location_available
    }

    #[cfg_attr(not(feature = "camera"), allow(dead_code))]
    pub(crate) fn is_camera_picker_available(&self) -> bool {
        self.camera_picker_available
    }

    #[cfg_attr(not(feature = "photos"), allow(dead_code))]
    pub(crate) fn is_photos_available(&self) -> bool {
        self.photos_available
    }

    #[cfg_attr(not(feature = "push"), allow(dead_code))]
    pub(crate) fn is_push_available(&self) -> bool {
        self.push_available
    }

    #[cfg_attr(not(feature = "share"), allow(dead_code))]
    pub(crate) fn is_share_available(&self) -> bool {
        self.share_available
    }

    pub(crate) fn max_refresh_rate(&self) -> u32 {
        crate::app::frame_rate::normalize_display_hz(self.max_refresh_rate.load(Ordering::Relaxed))
    }

    pub(crate) fn set_max_refresh_rate(&self, hz: u32) {
        self.max_refresh_rate.store(hz, Ordering::Relaxed);
    }

    pub(crate) fn bind_ui_context(&self, env: &Env, context: &Object<'_>) -> Result<()> {
        UI_SESSIONS.with(|sessions| {
            let mut sessions = sessions.borrow_mut();
            let session = sessions
                .get_mut(&self.id)
                .ok_or_else(|| Error::from_reason("OHOS UI session closed"))?;
            if session.ui_context.is_none() {
                session.ui_context = Some((*env, context.create_ref()?));
            }
            Ok(())
        })
    }

    pub(crate) fn ui_context<'env>(&self, env: &'env Env) -> Result<Object<'env>> {
        self.check()?;
        UI_SESSIONS.with(|sessions| {
            let sessions = sessions.borrow();
            let (_, context) = sessions
                .get(&self.id)
                .and_then(|session| session.ui_context.as_ref())
                .ok_or_else(|| Error::from_reason("OHOS UIContext is not bound"))?;
            context.get_value(env)
        })
    }

    pub(crate) fn window_id(&self) -> Option<u64> {
        let id = self.window_id.load(Ordering::Acquire);
        (id != 0).then_some(u64::from(id))
    }

    pub(crate) fn data_directory(&self) -> PathBuf {
        self.files_dir.join("nsh")
    }
    pub(crate) fn cache_directory(&self) -> PathBuf {
        self.cache_dir.join("nsh")
    }
    pub(crate) fn raw_cache_dir(&self) -> &std::path::Path {
        &self.cache_dir
    }
    pub(crate) fn raw_files_dir(&self) -> &std::path::Path {
        &self.files_dir
    }
    pub(crate) fn video_cache_directory(&self) -> Result<PathBuf> {
        self.check()?;
        if self.cache_dir.as_os_str().is_empty() {
            return Err(Error::from_reason(
                "OHOS host cache directory is not initialized",
            ));
        }
        Ok(self.cache_dir.clone())
    }

    pub(crate) fn apply_batch(
        &self,
        env: &Env,
        batch: crate::interop::sdk::Batch,
    ) -> crate::render::node::Result<()> {
        self.check()?;
        let applier = UI_SESSIONS
            .with(|sessions| {
                sessions
                    .borrow()
                    .get(&self.id)
                    .map(|slot| slot.apply_batch.clone())
            })
            .ok_or_else(|| Error::from_reason("ArkUI batch applier is not attached"))?;
        applier.borrow_back(env)?.call(batch)?;
        Ok(())
    }

    #[cfg(feature = "dev")]
    pub(crate) fn has_live_window_display_query(&self) -> bool {
        if self.check().is_err() {
            return true;
        }
        UI_SESSIONS.with(|sessions| {
            let Ok(guard) = sessions.try_borrow() else {
                return true;
            };
            guard
                .get(&self.id)
                .is_none_or(|slot| slot.query_window_display_id.is_some())
        })
    }

    #[cfg(feature = "dev")]
    pub(crate) fn query_live_window_display_id(
        &self,
        env: &Env,
        platform_window_id: i32,
    ) -> Option<Option<u64>> {
        if self.check().is_err() {
            return Some(None);
        }
        let query = UI_SESSIONS.with(|sessions| {
            let Ok(guard) = sessions.try_borrow() else {
                return Err(());
            };
            match guard.get(&self.id) {
                None => Err(()),
                Some(slot) => Ok(slot.query_window_display_id.clone()),
            }
        });
        let query = match query {
            Err(()) => return Some(None),
            Ok(None) => return None,
            Ok(Some(q)) => q,
        };
        let raw = query
            .borrow_back(env)
            .and_then(|f| f.call(platform_window_id))
            .ok()
            .flatten();
        Some(
            raw.filter(|v| v.is_finite() && *v >= 0.0)
                .map(|v| v.trunc() as u64),
        )
    }

    pub(crate) fn register_surface(&self, route: crate::app::surface::LifecycleRoute) {
        UI_SESSIONS.with(|sessions| {
            if let Some(slot) = sessions.borrow_mut().get_mut(&self.id) {
                slot.surfaces.retain(|surface| surface.is_alive());
                slot.surfaces.push(route);
            }
        });
    }

    fn ensure_keyboard(self: &Arc<Self>, id: i32) {
        if id <= 0 {
            return;
        }
        let mut filter = self.keyboard.lock().unwrap();
        if filter.as_ref().is_none_or(|filter| filter.id() != id) {
            filter.take();
            *filter = Some(crate::input::keyboard::KeyboardWindow::new(id));
        }
    }

    pub(crate) fn update_window(
        self: &Arc<Self>,
        id: i32,
        visual: [AvoidArea; 3],
        keyboard: AvoidArea,
        window_size: Option<(i32, i32)>,
        creases: Vec<AvoidRect>,
    ) -> Result<()> {
        self.check()?;
        if id <= 0 {
            return Err(Error::from_reason("platformWindowId must be positive"));
        }
        let current = self.window_id.load(Ordering::Acquire);
        if current > 0 && current != id as u32 {
            return Err(Error::from_reason(
                "resolved window differs from the session window",
            ));
        }
        self.window_id.store(id as u32, Ordering::Release);
        self.ensure_keyboard(id);
        if let Some(size) = window_size {
            *self.window_size.lock().unwrap() = size;
        }
        *self.window_avoid.lock().unwrap() = Some((visual, keyboard, creases.clone()));
        self.broadcast(|| Message::HostWindow(visual, keyboard, creases.clone()));
        Ok(())
    }

    pub(crate) fn window_size(&self) -> (i32, i32) {
        *self.window_size.lock().unwrap()
    }

    pub(crate) fn window_areas(&self) -> Option<WindowAreas> {
        self.window_avoid.lock().unwrap().clone()
    }

    #[cfg(feature = "dev")]
    pub(crate) fn is_desktop(&self) -> bool {
        self.environment.lock().unwrap().idiom.as_deref() == Some("desktop")
    }

    pub(crate) fn desktop_snapshot(
        &self,
    ) -> (
        Option<nsh_core::desktop::WindowState>,
        nsh_core::Edges<nsh_core::Points>,
        Vec<nsh_core::desktop::Display>,
    ) {
        (
            *self.desktop_window.lock().unwrap(),
            *self.desktop_title_bar.lock().unwrap(),
            self.desktop_displays.lock().unwrap().clone(),
        )
    }

    pub(crate) fn desktop_command(
        &self,
        command: &crate::services::desktop::WireCommand,
    ) -> Result<()> {
        let json = serde_json::to_string(command)
            .map_err(|error| Error::from_reason(error.to_string()))?;
        self.send_host_command(HostCommand {
            kind: "desktop".into(),
            text: Some(json),
            ..Default::default()
        })
    }

    pub(crate) fn handle_desktop_event(&self, kind: &str, payload: &str) {
        if self.check().is_err() {
            return;
        }
        let Some(event) = crate::services::desktop::parse_desktop_event(kind, payload) else {
            return;
        };
        match &event {
            crate::services::desktop::DesktopEvent::WindowState(state) => {
                *self.desktop_window.lock().unwrap() = Some(*state);
            }
            crate::services::desktop::DesktopEvent::TitleBar(edges) => {
                *self.desktop_title_bar.lock().unwrap() = *edges;
            }
            crate::services::desktop::DesktopEvent::Displays(displays) => {
                *self.desktop_displays.lock().unwrap() = displays.clone();
            }
            _ => {}
        }
        self.broadcast(|| Message::HostDesktop(event.clone()));
    }

    pub(crate) fn is_active_window(&self) -> bool {
        self.environment.lock().unwrap().lifecycle.as_deref() == Some("active")
    }

    pub(crate) fn is_foreground(&self) -> bool {
        self.environment.lock().unwrap().lifecycle.as_deref() != Some("background")
    }

    pub(crate) fn activate(&self, route: Weak<Dispatcher>) {
        if let Some(route) = route.upgrade() {
            *self.selected.lock().unwrap() = route.owner.clone();
        }
        *self.focused.lock().unwrap() = route;
        self.apply_selected_status();
        self.apply_selected_orientations();
    }

    pub(crate) fn select_surface(&self, owner: Weak<crate::app::surface::Queue>) {
        *self.selected.lock().unwrap() = owner;
        *self.focused.lock().unwrap() = Weak::new();
        self.apply_selected_status();
        self.apply_selected_orientations();
    }

    fn selected_route(&self) -> Option<Arc<Dispatcher>> {
        let selected = self.selected.lock().unwrap().clone();
        self.routes
            .lock()
            .unwrap()
            .iter()
            .rev()
            .filter_map(Weak::upgrade)
            .find(|r| r.live.load(Ordering::Acquire) && Weak::ptr_eq(&r.owner, &selected))
    }

    pub(crate) fn key_event(
        &self,
        event: ohos_arkui_binding::event::KeyEvent<'_>,
        route: &Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        self.is_foreground()
            && self
                .keyboard
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|keyboard| keyboard.event(event, route, owner))
    }

    #[cfg(feature = "dev")]
    pub(crate) fn test_hold_modifiers(&self, mods: nsh_core::keymap::Modifiers, down: bool) {
        let mut held = self.test_modifiers.lock().unwrap();
        if mods.ctrl {
            held.ctrl = down;
        }
        if mods.alt {
            held.alt = down;
        }
        if mods.shift {
            held.shift = down;
        }
        if mods.cmd {
            held.cmd = down;
        }
    }

    #[cfg(feature = "dev")]
    pub(crate) fn test_clear_modifiers(&self) {
        *self.test_modifiers.lock().unwrap() = Default::default();
    }

    #[cfg(feature = "dev")]
    pub(crate) fn effective_test_modifiers(
        &self,
        ctrl: bool,
        alt: bool,
        shift: bool,
        cmd: bool,
    ) -> (bool, bool, bool, bool) {
        let held = *self.test_modifiers.lock().unwrap();
        (
            ctrl || held.ctrl,
            alt || held.alt,
            shift || held.shift,
            cmd || held.cmd,
        )
    }

    #[cfg(feature = "dev")]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn test_key_stroke(
        &self,
        key_code: i32,
        ctrl: bool,
        alt: bool,
        shift: bool,
        cmd: bool,
        from_editor: bool,
        route: &Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        let (ctrl, alt, shift, cmd) = self.effective_test_modifiers(ctrl, alt, shift, cmd);
        self.keyboard
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|keyboard| {
                keyboard.test_key_stroke(key_code, ctrl, alt, shift, cmd, from_editor, route, owner)
            })
    }

    pub(crate) fn editor_key_event(
        &self,
        event: &crate::interop::sdk::EditorKeyEvent,
        route: &Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        self.is_foreground()
            && self
                .keyboard
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|keyboard| keyboard.editor_event(event, route, owner))
    }

    pub(crate) fn ime_synthetic_key(
        &self,
        code: ohos_arkui_binding::event::KeyCode,
        route: &Dispatcher,
        owner: &std::rc::Rc<crate::render::node::Node>,
    ) -> bool {
        self.is_foreground()
            && self
                .keyboard
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|keyboard| keyboard.synthetic_key(code, route, owner))
    }

    pub(crate) fn platform_window_id_for(&self, window: nsh_core::NodeId) -> i32 {
        if window != nsh_core::ROOT_ID
            && let Some(id) = self
                .sub_window_platform_ids
                .lock()
                .unwrap()
                .get(&window)
                .copied()
                .filter(|&id| id > 0)
        {
            return id;
        }
        self.window_id()
            .and_then(|id| i32::try_from(id).ok())
            .unwrap_or(0)
    }

    pub(crate) fn is_custom_ime_attached(
        &self,
        surface_id: usize,
        node_id: nsh_core::NodeId,
    ) -> bool {
        self.custom_ime
            .lock()
            .unwrap()
            .is_attached(surface_id, node_id)
    }

    pub(crate) fn is_custom_ime_token_active(
        &self,
        surface_id: usize,
        token: u64,
        node_id: nsh_core::NodeId,
    ) -> bool {
        self.custom_ime
            .lock()
            .unwrap()
            .is_token_active(surface_id, token, node_id)
    }

    pub(crate) fn claim_custom_ime_surface(&self, surface_id: usize, route: &Arc<Dispatcher>) {
        if self.check().is_err()
            || !route.live.load(Ordering::Acquire)
            || !route.custom_ime_eligible.load(Ordering::Acquire)
        {
            return;
        }
        let displaced = self
            .custom_ime
            .lock()
            .unwrap()
            .claim_surface(surface_id, Arc::downgrade(route));
        if let Some((prev, prev_route)) = displaced {
            if let Some(prev_route) = prev_route.upgrade()
                && prev_route.live.load(Ordering::Acquire)
            {
                prev_route.send(Message::CustomIme(CustomImeEvent {
                    token: prev.token,
                    node_id: prev.node_id,
                    kind: "attach-failed".into(),
                    text: String::new(),
                    count: 0,
                }));
            }
            if self.check().is_ok() {
                let payload = serde_json::json!({
                    "op": "detach",
                    "abandon": false,
                });
                let _ = self.send_host_command(HostCommand {
                    kind: "custom-ime".into(),
                    text: Some(payload.to_string()),
                    ..Default::default()
                });
            }
        }
    }

    pub(crate) fn release_custom_ime_surface(&self, surface_id: usize) {
        self.custom_ime.lock().unwrap().release_surface(surface_id);
    }

    pub(crate) fn can_surface_own_main_window_focus(&self, surface_id: usize) -> bool {
        self.custom_ime
            .lock()
            .unwrap()
            .can_own_main_window_focus(surface_id, |owner_route| {
                owner_route.upgrade().is_some_and(|owner| {
                    owner.live.load(Ordering::Acquire)
                        && (owner.surface_attached_and_visible.load(Ordering::Acquire)
                            || owner.custom_ime_eligible.load(Ordering::Acquire))
                })
            })
    }

    pub(crate) fn sync_custom_ime_attach(
        &self,
        surface_id: usize,
        route: &Arc<Dispatcher>,
        node_id: nsh_core::NodeId,
        window_id: i32,
        show_keyboard: bool,
        rect: [i32; 4],
    ) -> Option<u64> {
        if self.check().is_err() || !self.is_foreground() {
            return None;
        }
        let (action, displaced) = self.custom_ime.lock().unwrap().attach(
            surface_id,
            node_id,
            window_id,
            show_keyboard,
            rect,
            Arc::downgrade(route),
            |prev_route| {
                prev_route.upgrade().is_some_and(|prev| {
                    prev.live.load(Ordering::Acquire)
                        && (prev.surface_attached_and_visible.load(Ordering::Acquire)
                            || prev.custom_ime_eligible.load(Ordering::Acquire))
                })
            },
        );
        if let Some((prev, prev_route)) = displaced
            && let Some(prev_route) = prev_route.upgrade()
            && prev_route.live.load(Ordering::Acquire)
        {
            prev_route.send(Message::CustomIme(CustomImeEvent {
                token: prev.token,
                node_id: prev.node_id,
                kind: "attach-failed".into(),
                text: String::new(),
                count: 0,
            }));
        }
        let (attached_token, payload) = match action {
            crate::input::custom_ime::CustomImeWireAction::None => return None,
            crate::input::custom_ime::CustomImeWireAction::Cursor(next) => (
                None,
                serde_json::json!({
                    "op": "cursor",
                    "token": next.token,
                    "nodeId": next.node_id,
                    "left": next.rect[0],
                    "top": next.rect[1],
                    "width": next.rect[2],
                    "height": next.rect[3],
                }),
            ),
            crate::input::custom_ime::CustomImeWireAction::Attach(next) => (
                Some(next.token),
                serde_json::json!({
                    "op": "attach",
                    "token": next.token,
                    "nodeId": next.node_id,
                    "windowId": next.window_id,
                    "showKeyboard": next.show_keyboard,
                    "left": next.rect[0],
                    "top": next.rect[1],
                    "width": next.rect[2],
                    "height": next.rect[3],
                }),
            ),
        };
        let _ = self.send_host_command(HostCommand {
            kind: "custom-ime".into(),
            text: Some(payload.to_string()),
            ..Default::default()
        });
        attached_token
    }

    pub(crate) fn show_custom_ime_keyboard(&self, surface_id: usize, node_id: nsh_core::NodeId) {
        if self.check().is_err() || !self.is_foreground() {
            return;
        }
        let Some(token) = self
            .custom_ime
            .lock()
            .unwrap()
            .show_token(surface_id, node_id)
        else {
            return;
        };
        let payload = serde_json::json!({
            "op": "show",
            "token": token,
            "nodeId": node_id,
        });
        let _ = self.send_host_command(HostCommand {
            kind: "custom-ime".into(),
            text: Some(payload.to_string()),
            ..Default::default()
        });
    }

    pub(crate) fn sync_custom_ime_detach(&self, surface_id: usize, abandon: bool) {
        let had = self.custom_ime.lock().unwrap().detach(surface_id);
        if !had || self.check().is_err() {
            return;
        }
        let payload = serde_json::json!({
            "op": "detach",
            "abandon": abandon,
        });
        let _ = self.send_host_command(HostCommand {
            kind: "custom-ime".into(),
            text: Some(payload.to_string()),
            ..Default::default()
        });
    }

    pub(crate) fn notify_custom_ime_retry(&self) {
        if self.check().is_err() {
            return;
        }
        let target = self
            .custom_ime
            .lock()
            .unwrap()
            .owner_route()
            .and_then(Weak::upgrade)
            .filter(|route| route.live.load(Ordering::Acquire));
        if let Some(route) = target {
            route.send(Message::RetryCustomIme);
        }
    }

    pub(crate) fn clear_custom_ime_if_token_matches(
        &self,
        surface_id: usize,
        token: u64,
        node_id: nsh_core::NodeId,
    ) -> bool {
        self.custom_ime
            .lock()
            .unwrap()
            .clear_if_token_matches(surface_id, token, node_id)
    }

    pub(crate) fn handle_custom_ime_event(
        &self,
        token: u64,
        node_id: nsh_core::NodeId,
        kind: String,
        text: String,
        count: i32,
    ) {
        if self.check().is_err() || token == 0 {
            return;
        }
        let is_attach_failed = kind == "attach-failed";
        let target = {
            let slot = self.custom_ime.lock().unwrap();
            let route_ref = if is_attach_failed {
                slot.route_for_token(token)
            } else {
                slot.active_route_for_token(token)
            };
            route_ref.and_then(Weak::upgrade).filter(|route| {
                route.live.load(Ordering::Acquire)
                    && (is_attach_failed || route.custom_ime_eligible.load(Ordering::Acquire))
            })
        };
        if let Some(route) = target {
            route.send(Message::CustomIme(CustomImeEvent {
                token,
                node_id,
                kind,
                text,
                count,
            }));
        }
    }

    pub(crate) fn modifiers(&self) -> nsh_core::keymap::Modifiers {
        let mods = self
            .keyboard
            .lock()
            .unwrap()
            .as_ref()
            .map_or_else(Default::default, |keyboard| keyboard.modifiers());
        #[cfg(feature = "dev")]
        {
            let held = *self.test_modifiers.lock().unwrap();
            nsh_core::keymap::Modifiers {
                ctrl: mods.ctrl || held.ctrl,
                alt: mods.alt || held.alt,
                shift: mods.shift || held.shift,
                cmd: mods.cmd || held.cmd,
                ..mods
            }
        }
        #[cfg(not(feature = "dev"))]
        mods
    }

    pub(crate) fn apply_selected_status(&self) {
        let Some(selected) = self.selected_route().filter(|route| {
            route.manages_status_bar
                && (route.status_bar_configured.load(Ordering::Acquire)
                    || route.video_fullscreen.load(Ordering::Acquire))
        }) else {
            if let Err(error) = self.send_host_command(HostCommand {
                kind: "restore-bars".into(),
                ..Default::default()
            }) {
                log::warn!("OHOS system bar restore: {error}");
            }
            return;
        };
        let settings = *selected.status_bar.lock().unwrap();
        let Some((config, dark)) = settings else {
            return;
        };
        let light_content = match config.style {
            nsh_core::StatusBarStyle::Default => dark,
            nsh_core::StatusBarStyle::Light => true,
            nsh_core::StatusBarStyle::Dark => false,
        };
        if let Err(error) = self.send_host_command(HostCommand {
            kind: "status-bar".into(),
            enabled: Some(!config.hidden && !selected.video_fullscreen.load(Ordering::Acquire)),
            light_content: Some(light_content),
            animated: Some(config.animated),
            ..Default::default()
        }) {
            selected.send(Message::Error(error.to_string()));
        }
    }

    pub(crate) fn status_bar(
        &self,
        route: Weak<Dispatcher>,
        config: nsh_core::StatusBarConfig,
        dark: bool,
    ) -> Result<()> {
        if let Some(route) = route.upgrade().filter(|route| route.manages_status_bar) {
            route.status_bar_configured.store(true, Ordering::Release);
            *route.status_bar.lock().unwrap() = Some((config, dark));
            self.apply_selected_status();
        }
        Ok(())
    }

    pub(crate) fn apply_selected_orientations(&self) {
        let desktop = self.environment.lock().unwrap().idiom.as_deref() == Some("desktop");
        let desired = if desktop {
            0
        } else {
            self.selected_route()
                .map_or(0, |route| route.orientations.load(Ordering::Acquire))
        };
        if self.orientations.swap(desired, Ordering::AcqRel) != desired
            && let Err(error) = self.send_host_command(HostCommand {
                kind: "orientations".into(),
                orientations: Some(u32::from(desired)),
                ..Default::default()
            })
        {
            log::warn!("OHOS orientation update: {error}");
        }
    }

    pub(crate) fn orientations(&self, route: Weak<Dispatcher>, bits: u8) -> Result<()> {
        if let Some(route) = route.upgrade() {
            route.orientations.store(bits, Ordering::Release);
            self.apply_selected_orientations();
        }
        Ok(())
    }

    pub(crate) fn set_appearance(&self, appearance: nsh_core::platform::Appearance) -> Result<()> {
        let (code, name) = match appearance {
            nsh_core::platform::Appearance::System => (0u8, "system"),
            nsh_core::platform::Appearance::Light => (1u8, "light"),
            nsh_core::platform::Appearance::Dark => (2u8, "dark"),
        };
        if self.appearance.swap(code, Ordering::AcqRel) != code {
            self.send_host_command(HostCommand {
                kind: "appearance".into(),
                text: Some(name.into()),
                ..Default::default()
            })?;
        }
        Ok(())
    }

    /// Native video controls own the window bars until fullscreen ends.
    pub(crate) fn video_fullscreen(&self, route: Weak<Dispatcher>, enabled: bool) -> Result<()> {
        if route
            .upgrade()
            .is_none_or(|route| !route.manages_status_bar)
        {
            return Ok(());
        }
        if let Some(dispatcher) = route.upgrade() {
            dispatcher
                .status_bar_configured
                .store(true, Ordering::Release);
            dispatcher
                .video_fullscreen
                .store(enabled, Ordering::Release);
        }
        if enabled {
            self.activate(route);
        }
        let result = self.send_host_command(HostCommand {
            kind: "video-fullscreen".into(),
            enabled: Some(enabled),
            ..Default::default()
        });
        if !enabled {
            self.apply_selected_status();
        }
        result
    }

    pub(crate) fn accessibility_event(
        &self,
        route: Weak<Dispatcher>,
        announcement: Option<String>,
        element_id: Option<i64>,
        custom_id: Option<String>,
    ) -> Result<()> {
        self.check()?;
        if route
            .upgrade()
            .is_none_or(|r| !r.live.load(Ordering::Acquire))
        {
            return Ok(());
        }
        self.send_host_command(HostCommand {
            kind: "accessibility-event".into(),
            announcement,
            element_id,
            custom_id,
            ..Default::default()
        })
    }

    pub(crate) fn set_sub_window_platform_id(&self, window_id: u32, platform_window_id: i32) {
        if platform_window_id > 0 {
            self.sub_window_platform_ids
                .lock()
                .unwrap()
                .insert(window_id, platform_window_id);
        }
    }

    pub(crate) fn remove_sub_window_platform_id(&self, window_id: u32) {
        self.sub_window_platform_ids
            .lock()
            .unwrap()
            .remove(&window_id);
    }

    pub(crate) fn accessibility_live(
        &self,
        route: Weak<Dispatcher>,
        text: String,
        polite: bool,
    ) -> Result<()> {
        self.check()?;
        if route
            .upgrade()
            .is_none_or(|r| !r.live.load(Ordering::Acquire))
        {
            return Ok(());
        }
        self.send_host_command(HostCommand {
            kind: "accessibility-live".into(),
            text: Some(text),
            polite: Some(polite),
            ..Default::default()
        })
    }

    pub(crate) fn is_native_pointer_hidden(&self) -> bool {
        #[cfg(feature = "api-23")]
        {
            self.native_pointer_hidden.load(Ordering::Acquire)
        }
        #[cfg(not(feature = "api-23"))]
        {
            false
        }
    }

    #[cfg(feature = "api-23")]
    fn restore_native_pointer_visible(&self) {
        if self.native_pointer_hidden.swap(false, Ordering::AcqRel)
            && ohos_multi_modal_input_binding::set_pointer_visible(true).is_err()
        {
            self.native_pointer_hidden.store(true, Ordering::Release);
        }
    }

    pub(crate) fn cursor(&self, window_id: Option<u32>, cursor: nsh_core::Cursor) -> Result<()> {
        #[cfg(feature = "api-23")]
        if self.try_native_cursor(window_id, cursor) {
            return Ok(());
        }
        self.send_host_command(HostCommand {
            kind: "cursor".into(),
            window_id,
            text: Some(cursor.name().into()),
            ..Default::default()
        })
    }

    #[cfg(feature = "api-23")]
    fn try_native_cursor(&self, window_id: Option<u32>, cursor: nsh_core::Cursor) -> bool {
        use ohos_multi_modal_input_binding::{set_pointer_style, set_pointer_visible};
        if cursor == nsh_core::Cursor::None {
            if set_pointer_visible(false).is_ok() {
                self.native_pointer_hidden.store(true, Ordering::Release);
                return true;
            }
            return false;
        }
        if self.native_pointer_hidden.swap(false, Ordering::AcqRel)
            && set_pointer_visible(true).is_err()
        {
            self.native_pointer_hidden.store(true, Ordering::Release);
            return false;
        }
        let platform_id = match window_id {
            Some(id) => self
                .sub_window_platform_ids
                .lock()
                .unwrap()
                .get(&id)
                .copied(),
            None => self.window_id().and_then(|id| i32::try_from(id).ok()),
        };
        let Some(platform_id) = platform_id.filter(|&id| id > 0) else {
            return false;
        };
        let style = pointer_style_for_cursor(cursor);
        set_pointer_style(platform_id, style).is_ok()
    }

    pub(crate) fn haptic(&self, haptic: nsh_core::Haptic) -> Result<()> {
        self.check()?;
        let (duration, usage) = match haptic {
            nsh_core::Haptic::Selection => (10, ohos_vibrator_binding::VibratorUsage::Touch),
            nsh_core::Haptic::Impact(nsh_core::HapticImpact::Soft) => {
                (12, ohos_vibrator_binding::VibratorUsage::Touch)
            }
            nsh_core::Haptic::Impact(nsh_core::HapticImpact::Light) => {
                (15, ohos_vibrator_binding::VibratorUsage::Touch)
            }
            nsh_core::Haptic::Impact(nsh_core::HapticImpact::Rigid) => {
                (20, ohos_vibrator_binding::VibratorUsage::PhysicalFeedback)
            }
            nsh_core::Haptic::Impact(nsh_core::HapticImpact::Medium) => {
                (25, ohos_vibrator_binding::VibratorUsage::PhysicalFeedback)
            }
            nsh_core::Haptic::Impact(nsh_core::HapticImpact::Heavy) => {
                (40, ohos_vibrator_binding::VibratorUsage::PhysicalFeedback)
            }
            nsh_core::Haptic::Notification(nsh_core::HapticNotification::Success) => {
                (30, ohos_vibrator_binding::VibratorUsage::Notification)
            }
            nsh_core::Haptic::Notification(nsh_core::HapticNotification::Warning) => {
                (45, ohos_vibrator_binding::VibratorUsage::Notification)
            }
            nsh_core::Haptic::Notification(nsh_core::HapticNotification::Error) => {
                (60, ohos_vibrator_binding::VibratorUsage::Notification)
            }
            _ => return Ok(()),
        };
        let _ = ohos_vibrator_binding::start(
            duration,
            ohos_vibrator_binding::Attribute {
                vibrator_id: 0,
                usage,
            },
        );
        Ok(())
    }
    pub(crate) fn send_host_command(&self, command: HostCommand) -> Result<()> {
        self.check()?;
        let status = self
            .command_tsfn
            .call(command, ThreadsafeFunctionCallMode::NonBlocking);
        if status != Status::Ok {
            return Err(Error::from_reason(format!(
                "OHOS host command dispatch failed: {status:?}"
            )));
        }
        Ok(())
    }

    pub(crate) fn overlay(self: &Arc<Self>, route: Weak<Dispatcher>) -> Result<Overlay> {
        let id = self
            .next_overlay
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |id| id.checked_add(1))
            .map_err(|_| Error::from_reason("overlay generation exhausted"))?;
        self.overlays.lock().unwrap().push((id, route));
        Ok(Overlay {
            host: Arc::downgrade(self),
            id,
        })
    }

    pub(crate) fn handle_back(&self) -> bool {
        if !self.is_foreground() {
            return false;
        }
        let overlay = {
            let mut overlays = self.overlays.lock().unwrap();
            overlays.retain(|(_, route)| {
                route
                    .upgrade()
                    .is_some_and(|r| r.live.load(Ordering::Acquire))
            });
            overlays.last().and_then(|(_, route)| route.upgrade())
        };
        let mut route = overlay.or_else(|| {
            self.focused
                .lock()
                .unwrap()
                .upgrade()
                .filter(|r| r.live.load(Ordering::Acquire))
        });
        if route.is_none() {
            let selected = self.selected.lock().unwrap().clone();
            let has_selection = selected.strong_count() > 0;
            route = self
                .routes
                .lock()
                .unwrap()
                .iter()
                .rev()
                .filter_map(Weak::upgrade)
                .find(|r| {
                    r.live.load(Ordering::Acquire)
                        && (!has_selection || Weak::ptr_eq(&r.owner, &selected))
                });
        }
        if let Some(route) = route
            && route.wants_back.load(Ordering::Acquire)
        {
            route.send(Message::Back);
            return true;
        }
        false
    }

    pub(crate) fn reserve_load(self: &Arc<Self>) -> Result<LoadPermit> {
        self.check()?;
        if self.loads.fetch_add(1, Ordering::AcqRel) >= 32 {
            self.loads.fetch_sub(1, Ordering::AcqRel);
            return Err(Error::from_reason(
                "at most 32 resource loads may be pending per Ability",
            ));
        }
        Ok(LoadPermit(self.clone()))
    }

    pub(crate) fn set_scale(&self, scale: f32) {
        self.pixel_ratio.store(scale.to_bits(), Ordering::Relaxed);
    }

    pub(crate) fn scale(&self) -> Result<f32> {
        let scale = f32::from_bits(self.pixel_ratio.load(Ordering::Relaxed));
        if !scale.is_finite() || !(0.25..=8.0).contains(&scale) {
            return Err(Error::from_reason(
                "host pixel ratio must be between 0.25 and 8",
            ));
        }
        Ok(scale)
    }

    pub(crate) fn tab_bar_factory(
        &self,
    ) -> Result<std::rc::Rc<crate::interop::component::TabFactory>> {
        UI_SESSIONS
            .with(|sessions| {
                sessions
                    .borrow()
                    .get(&self.id)
                    .map(|session| session.tab_bar.clone())
            })
            .ok_or_else(|| Error::from_reason("OHOS UI session closed"))
    }

    pub(crate) fn frame_factory(&self) -> Result<std::rc::Rc<super::frame_source::Factory>> {
        UI_SESSIONS
            .with(|sessions| {
                sessions
                    .borrow()
                    .get(&self.id)
                    .map(|session| session.frame_factory.clone())
            })
            .ok_or_else(|| Error::from_reason("OHOS UI session closed"))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn create(
        init: HostInit,
        platform_window_id: i32,
        resource_manager: ResourceManager,
        apply_batch: FunctionRef<crate::interop::sdk::Batch, ()>,
        command_tsfn: HostCommandCallback,
        tab_bar: crate::interop::component::TabFactory,
        frame_factory: super::frame_source::Factory,
        query_window_display_id: Option<FunctionRef<i32, Option<f64>>>,
    ) -> Result<u32> {
        if platform_window_id < 0 {
            return Err(Error::from_reason("platformWindowId must be nonnegative"));
        }
        let id = NEXT_SESSION_ID
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| Error::from_reason("OHOS host session IDs exhausted"))?;
        let environment = environment_from_init(&init);
        environment
            .clone()
            .apply(nsh_engine::Environment::default())?;
        let is_desktop = environment.idiom.as_deref() == Some("desktop");
        let initial_displays = if is_desktop {
            crate::services::desktop::read_native_displays()
        } else {
            Vec::new()
        };
        let (queue, receiver) = mpsc::sync_channel(256);
        let share_available = init.share_available.unwrap_or(false);
        let speech_available = init.speech_available.unwrap_or(false);
        let location_available = init.location_available.unwrap_or(false);
        let location_asked = init.location_asked.unwrap_or(false);
        let location_status = init.location_status.clone();
        let camera_picker_available = init.camera_picker_available.unwrap_or(false);
        let photos_available = init.photos_available.unwrap_or(false);
        let photos_asked = init.photos_asked.unwrap_or(false);
        let push_available = init.push_available.unwrap_or(false);
        let services = Arc::new(Self {
            id,
            active: AtomicBool::new(true),
            location_available,
            photos_available,
            push_available,
            share_available,
            appearance: std::sync::atomic::AtomicU8::new(0),
            orientations: std::sync::atomic::AtomicU8::new(0),
            pixel_ratio: AtomicU32::new((init.pixel_ratio as f32).to_bits()),
            max_refresh_rate: AtomicU32::new(init.max_refresh_rate.unwrap_or_else(|| {
                ohos_display_binding::default_display_refresh_rate().unwrap_or(0)
            })),
            loads: AtomicUsize::new(0),
            resource_lock: Mutex::new(()),
            resource_manager: Arc::new(resource_manager),
            cache_dir: PathBuf::from(init.cache_dir),
            files_dir: PathBuf::from(init.files_dir),
            environment: Mutex::new(environment),
            routes: Mutex::new(Vec::new()),
            focused: Mutex::new(Weak::new()),
            selected: Mutex::new(Weak::new()),
            overlays: Mutex::default(),
            next_overlay: AtomicU64::new(1),
            keyboard: Mutex::default(),
            custom_ime: Mutex::default(),
            #[cfg(feature = "dev")]
            test_modifiers: Mutex::default(),
            window_id: AtomicU32::new(platform_window_id as u32),
            window_size: Mutex::new((0, 0)),
            window_avoid: Mutex::default(),
            desktop_window: Mutex::default(),
            desktop_title_bar: Mutex::default(),
            desktop_displays: Mutex::new(initial_displays),
            display_watcher: Mutex::default(),
            sub_window_platform_ids: Mutex::default(),
            #[cfg(feature = "api-23")]
            native_pointer_hidden: AtomicBool::new(false),
            command_tsfn,
            camera_picker_available,
            system: Default::default(),
            next_open_id: AtomicU32::new(1),
            open_urls: Mutex::default(),
            picks: Mutex::default(),
            queue,
        });
        if is_desktop {
            let weak_displays = Arc::downgrade(&services);
            let watcher = crate::services::desktop::DisplayWatcher::start(move || {
                let Some(host) = weak_displays.upgrade() else {
                    return;
                };
                if host.check().is_err() {
                    return;
                }
                let next = crate::services::desktop::read_native_displays();
                if next.is_empty() {
                    return;
                }
                let changed = {
                    let mut cached = host.desktop_displays.lock().unwrap();
                    if *cached != next {
                        *cached = next.clone();
                        true
                    } else {
                        false
                    }
                };
                if changed {
                    host.broadcast(|| {
                        Message::HostDesktop(crate::services::desktop::DesktopEvent::Displays(
                            next.clone(),
                        ))
                    });
                }
            });
            *services.display_watcher.lock().unwrap() = Some(watcher);
        }
        let weak = Arc::downgrade(&services);
        thread::Builder::new()
            .name(format!("nsh-ohos-host-{id}"))
            .spawn(move || {
                while let Ok(operation) = receiver.recv() {
                    if matches!(operation, Operation::Stop) {
                        break;
                    }
                    let Some(services) = weak.upgrade() else {
                        break;
                    };
                    if services.check().is_err() {
                        break;
                    }
                    match operation {
                        #[cfg(feature = "dev")]
                        Operation::DevCopy {
                            route,
                            revision,
                            text,
                        } => services.copy_development(route, revision, text),
                        Operation::Pick {
                            route,
                            id,
                            request,
                            files,
                        } => {
                            let files = crate::services::system::read_picked(files, &request);
                            if services.check().is_ok()
                                && let Some(route) = route.upgrade()
                            {
                                route.send(Message::HostEvent(
                                    EventKind::Pick,
                                    EventPayload::Picked { id, files },
                                ));
                            }
                        }
                        Operation::Stop => unreachable!(),
                    }
                }
            })
            .map_err(|error| Error::from_reason(error.to_string()))?;
        if platform_window_id > 0 {
            services.ensure_keyboard(platform_window_id);
        }
        crate::text::fonts::Fonts::prewarm();
        UI_SESSIONS.with(|sessions| {
            sessions.borrow_mut().insert(
                id,
                UiSession {
                    tab_bar: std::rc::Rc::new(tab_bar),
                    services: services.clone(),
                    apply_batch: std::rc::Rc::new(apply_batch),
                    query_window_display_id: query_window_display_id.map(std::rc::Rc::new),
                    frame_factory: std::rc::Rc::new(frame_factory),
                    surfaces: Vec::new(),
                    ui_context: None,
                },
            );
        });
        {
            let mut sessions = SESSIONS.lock().unwrap();
            sessions.retain(|_, weak| weak.strong_count() > 0);
            sessions.insert(id, Arc::downgrade(&services));
        }
        HAS_CREATED_SESSION.store(true, Ordering::Release);
        crate::services::speech::on_session_created(speech_available);
        crate::services::location::on_session_created(location_asked, location_status);
        crate::services::camera::on_session_created();
        crate::services::photos::on_session_created(&services, photos_available, photos_asked);
        crate::services::push::on_session_created(push_available);
        crate::services::share::on_session_created();
        Ok(id)
    }

    pub(crate) fn check(&self) -> Result<()> {
        if self.active.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(Error::from_reason("Ability session is closed"))
        }
    }

    pub(crate) fn environment(&self) -> NshEnvironment {
        self.environment.lock().unwrap().clone()
    }

    pub(crate) fn attach(&self, route: Weak<Dispatcher>) -> Result<()> {
        self.check()?;
        let mut routes = self.routes.lock().unwrap();
        routes.retain(|route| route.strong_count() > 0);
        routes.push(route.clone());
        drop(routes);
        let selected = self.selected.lock().unwrap().clone();
        if selected.strong_count() == 0
            || route
                .upgrade()
                .is_some_and(|r| Weak::ptr_eq(&r.owner, &selected))
        {
            self.activate(route.clone());
        }
        if let (Some(route), Some((visual, keyboard, creases))) =
            (route.upgrade(), self.window_avoid.lock().unwrap().clone())
        {
            route.send(Message::HostWindow(visual, keyboard, creases));
        }
        Ok(())
    }

    pub(crate) fn broadcast(&self, message: impl Fn() -> Message) {
        let routes: Vec<_> = {
            let mut routes = self.routes.lock().unwrap();
            routes.retain(|route| route.strong_count() > 0);
            routes.iter().filter_map(Weak::upgrade).collect()
        };
        for route in routes {
            route.send(message());
        }
    }

    pub(crate) fn update(&self, changes: NshEnvironment) -> Result<()> {
        self.check()?;
        if changes
            .lifecycle
            .as_deref()
            .is_some_and(|state| state != "active")
        {
            #[cfg(feature = "api-23")]
            self.restore_native_pointer_visible();
            if let Some(keyboard) = self.keyboard.lock().unwrap().as_ref() {
                keyboard.clear();
            }
        }
        let mut environment = self.environment.lock().unwrap();
        let snapshot = environment
            .clone()
            .apply(nsh_engine::Environment::default())?;
        let next = changes.clone().apply(snapshot)?;
        self.set_scale(next.pixel_ratio);
        *environment = NshEnvironment::snapshot(next);
        drop(environment);
        self.broadcast(|| Message::HostEnvironment(changes.clone()));
        Ok(())
    }

    pub(crate) fn notify_fonts_changed(&self) -> Result<()> {
        self.check()?;
        crate::text::fonts::Fonts::on_system_font_changed();
        self.broadcast(|| Message::HostFontsChanged);
        Ok(())
    }

    fn close(&self) {
        if self.active.swap(false, Ordering::AcqRel) {
            self.display_watcher.lock().unwrap().take();
            self.sub_window_platform_ids.lock().unwrap().clear();
            #[cfg(feature = "api-23")]
            if self.native_pointer_hidden.swap(false, Ordering::AcqRel) {
                let _ = ohos_multi_modal_input_binding::set_pointer_visible(true);
            }
            self.keyboard.lock().unwrap().take();
            self.custom_ime.lock().unwrap().clear();
            #[cfg(feature = "dev")]
            self.test_clear_modifiers();
            self.open_urls.lock().unwrap().clear();
            self.picks.lock().unwrap().clear();
            crate::services::speech::on_session_closed(self.id);
            crate::services::location::on_session_closed(self.id);
            crate::services::camera::on_session_closed(self.id);
            crate::services::photos::on_session_closed(self.id);
            crate::services::push::on_session_closed(self.id);
            crate::services::share::on_session_closed(self.id);
            crate::extensions::on_session_closed(self.id);
            self.broadcast(|| Message::HostClosed);
            let _ = self.queue.try_send(Operation::Stop);
        }
    }

    pub(crate) fn resource_reader(self: &Arc<Self>, name: &str) -> Result<Box<dyn std::io::Read>> {
        resource_name(name)?;
        self.check()?;
        let _lock = self.resource_lock.lock().unwrap();
        let file = self
            .resource_manager
            .open_raw_file(name)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        Ok(Box::new(ResourceReader {
            file: Some(file),
            _manager: self.resource_manager.clone(),
            host: self.clone(),
        }))
    }

    pub(crate) fn resource(&self, name: &str) -> Result<Vec<u8>> {
        self.resource_with_limit(name, MAX_RESOURCE)
    }

    pub(crate) fn resource_with_limit(&self, name: &str, limit: usize) -> Result<Vec<u8>> {
        resource_name(name)?;
        self.check()?;
        // One manager is shared by every engine and image worker in this host.
        let _lock = self.resource_lock.lock().unwrap();
        self.check()?;
        let file = self
            .resource_manager
            .open_raw_file(name)
            .map_err(|error| Error::from_reason(error.to_string()))?;
        let bytes = file
            .read_bounded(limit)
            .map_err(|error| Error::from_reason(error.to_string()))?;
        self.check()?;
        Ok(bytes)
    }

    #[cfg(feature = "dev")]
    pub(crate) fn copy_development_error(
        &self,
        route: Weak<crate::app::surface::Queue>,
        revision: u64,
        text: String,
    ) -> Result<()> {
        self.enqueue(Operation::DevCopy {
            route,
            revision,
            text,
        })
    }

    #[cfg(feature = "dev")]
    fn copy_development(
        &self,
        route: Weak<crate::app::surface::Queue>,
        revision: u64,
        text: String,
    ) {
        if route.strong_count() == 0 {
            return;
        }
        let result = crate::services::clipboard::write_text_sync(&text, None);
        if self.check().is_ok()
            && let Some(route) = route.upgrade()
        {
            route.call(
                crate::app::surface::Message::DevCopied { revision, result },
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        }
    }

    pub(crate) fn open_url(&self, route: Weak<Dispatcher>, id: u32, url: String) -> Result<()> {
        self.check()?;
        let open_id = self
            .next_open_id
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| Error::from_reason("openUrl request IDs exhausted"))?;
        self.open_urls
            .lock()
            .unwrap()
            .insert(open_id, (id, route.clone()));
        if let Err(error) = self.send_host_command(HostCommand {
            kind: "open-url".into(),
            open_id: Some(open_id),
            url: Some(url),
            ..Default::default()
        }) {
            self.open_urls.lock().unwrap().remove(&open_id);
            return Err(error);
        }
        Ok(())
    }

    pub(crate) fn complete_open_url(&self, open_id: u32, opened: bool) {
        if self.check().is_err() {
            return;
        }
        if let Some((id, route)) = self.open_urls.lock().unwrap().remove(&open_id)
            && let Some(route) = route.upgrade()
        {
            route.send(Message::HostEvent(
                EventKind::OpenUrl,
                EventPayload::Map(vec![
                    ("id", PayloadValue::Number(id as f64)),
                    ("opened", PayloadValue::Bool(opened)),
                ]),
            ));
        }
    }

    pub(crate) fn pick(
        &self,
        route: Weak<Dispatcher>,
        id: u32,
        request: nsh_core::picker::Pick,
    ) -> Result<()> {
        let reply_empty = |route: &Weak<Dispatcher>| {
            if let Some(route) = route.upgrade() {
                route.send(Message::HostEvent(
                    EventKind::Pick,
                    EventPayload::Picked {
                        id,
                        files: Vec::new(),
                    },
                ));
            }
        };
        if let Err(error) = self.check() {
            reply_empty(&route);
            return Err(error);
        }
        let pick_id = match self
            .next_open_id
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
            .map_err(|_| Error::from_reason("picker request IDs exhausted"))
        {
            Ok(pick_id) => pick_id,
            Err(error) => {
                reply_empty(&route);
                return Err(error);
            }
        };
        let command = match &request {
            nsh_core::picker::Pick::Images(r) => HostCommand {
                kind: "pick-images".into(),
                open_id: Some(pick_id),
                limit: Some(r.limit),
                ..Default::default()
            },
            nsh_core::picker::Pick::Files(r) => {
                let filters = crate::services::system::format_ohos_open_filters(&r.filters);
                HostCommand {
                    kind: "pick-files".into(),
                    open_id: Some(pick_id),
                    limit: Some(r.limit),
                    filters: (!filters.is_empty()).then_some(filters),
                    ..Default::default()
                }
            }
        };
        self.picks
            .lock()
            .unwrap()
            .insert(pick_id, (id, request, route.clone()));
        if let Err(error) = self.send_host_command(command) {
            self.picks.lock().unwrap().remove(&pick_id);
            if let Some(route) = route.upgrade() {
                route.send(Message::HostEvent(
                    EventKind::Pick,
                    EventPayload::Picked {
                        id,
                        files: Vec::new(),
                    },
                ));
            }
            return Err(error);
        }
        Ok(())
    }

    pub(crate) fn complete_pick(
        &self,
        pick_id: u32,
        files: Vec<crate::services::system::PickedHandle>,
    ) {
        if self.check().is_err() {
            return;
        }
        let Some((id, request, route)) = self.picks.lock().unwrap().remove(&pick_id) else {
            return;
        };
        if files.is_empty() {
            if let Some(route) = route.upgrade() {
                route.send(Message::HostEvent(
                    EventKind::Pick,
                    EventPayload::Picked {
                        id,
                        files: Vec::new(),
                    },
                ));
            }
            return;
        }
        if self
            .enqueue(Operation::Pick {
                route: route.clone(),
                id,
                request,
                files,
            })
            .is_err()
            && let Some(route) = route.upgrade()
        {
            route.send(Message::HostEvent(
                EventKind::Pick,
                EventPayload::Picked {
                    id,
                    files: Vec::new(),
                },
            ));
        }
    }

    fn enqueue(&self, operation: Operation) -> Result<()> {
        self.check()?;
        self.queue
            .try_send(operation)
            .map_err(|_| Error::from_reason("Ability operation queue is full or closed"))
    }
}

pub(crate) fn idiom(device_type: &str) -> &'static str {
    match device_type.trim() {
        "tablet" | "pad" => "pad",
        "2in1" | "pc" | "desktop" => "desktop",
        "tv" => "tv",
        _ => "phone",
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn environment_from_config(
    color_mode: i32,
    font_size_scale: f64,
    language: String,
    device_type: Option<&str>,
    rtl: bool,
    languages: Option<Vec<String>>,
    time_zone: Option<String>,
    regional_locale: Option<String>,
    is_24_hour_clock: Option<bool>,
) -> NshEnvironment {
    let regional_source = regional_locale
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&language);
    let preferences = nsh_core::platform::LocaleSettings::parse(regional_source);
    let hour_cycle = is_24_hour_clock.map(|twenty_four| {
        let twelve = !twenty_four;
        let cycle = if preferences.hour_cycle.twelve_hour() == twelve {
            preferences.hour_cycle
        } else if twelve {
            nsh_core::platform::HourCycle::H12
        } else {
            nsh_core::platform::HourCycle::H23
        };
        cycle.name().to_owned()
    });
    NshEnvironment {
        font_scale: (font_size_scale.is_finite() && font_size_scale > 0.0)
            .then_some(font_size_scale),
        color_scheme: match color_mode {
            0 => Some("dark".into()),
            1 => Some("light".into()),
            _ => None,
        },
        rtl: Some(rtl),
        idiom: device_type
            .filter(|v| !v.is_empty())
            .map(idiom)
            .or_else(|| ohos_device_binding::device_type().map(idiom))
            .map(str::to_owned),
        locale: (!language.is_empty()).then_some(language),
        languages: languages.filter(|list| !list.is_empty()),
        // Drop identifiers this NSH does not know so the rest of the update applies.
        // NshEnvironment::apply stays strict for explicit JS setEnvironment overrides.
        time_zone: time_zone
            .filter(|tz| !tz.is_empty() && nsh_core::platform::TimeZone::parse(tz).is_some()),
        regional_locale: regional_locale.filter(|tag| !tag.is_empty()),
        hour_cycle,
        ..NshEnvironment::default()
    }
}

fn environment_from_init(init: &HostInit) -> NshEnvironment {
    let mut env = environment_from_config(
        init.color_mode,
        init.font_size_scale,
        init.language.clone(),
        Some(&init.device_type),
        init.rtl,
        init.languages.clone(),
        init.time_zone.clone(),
        init.regional_locale.clone(),
        init.is_24_hour_clock,
    );
    env.pixel_ratio = Some(init.pixel_ratio);
    env.lifecycle = Some(init.lifecycle.clone());
    env.api_level = u32::try_from(init.sdk_api_version).ok();
    env.screen_reader = Some(init.screen_reader);
    env.reduce_motion = init.reduce_motion;
    env
}

#[cfg(feature = "api-23")]
fn pointer_style_for_cursor(
    cursor: nsh_core::Cursor,
) -> ohos_multi_modal_input_binding::PointerStyle {
    use ohos_multi_modal_input_binding::PointerStyle;
    match cursor {
        nsh_core::Cursor::Auto | nsh_core::Cursor::Default => PointerStyle::Default,
        nsh_core::Cursor::Pointer => PointerStyle::HandPointing,
        nsh_core::Cursor::Text => PointerStyle::TextCursor,
        nsh_core::Cursor::Wait => PointerStyle::Loading,
        nsh_core::Cursor::Progress => PointerStyle::Running,
        nsh_core::Cursor::Help => PointerStyle::Help,
        nsh_core::Cursor::Crosshair => PointerStyle::Cross,
        nsh_core::Cursor::Move => PointerStyle::Move,
        nsh_core::Cursor::Grab => PointerStyle::HandOpen,
        nsh_core::Cursor::Grabbing => PointerStyle::HandGrabbing,
        nsh_core::Cursor::NotAllowed => PointerStyle::CursorForbid,
        nsh_core::Cursor::ZoomIn => PointerStyle::ZoomIn,
        nsh_core::Cursor::ZoomOut => PointerStyle::ZoomOut,
        nsh_core::Cursor::ColResize => PointerStyle::ResizeLeftRight,
        nsh_core::Cursor::RowResize => PointerStyle::ResizeUpDown,
        nsh_core::Cursor::EwResize => PointerStyle::WestEast,
        nsh_core::Cursor::NsResize => PointerStyle::NorthSouth,
        nsh_core::Cursor::NResize => PointerStyle::North,
        nsh_core::Cursor::EResize => PointerStyle::East,
        nsh_core::Cursor::SResize => PointerStyle::South,
        nsh_core::Cursor::WResize => PointerStyle::West,
        nsh_core::Cursor::NeResize => PointerStyle::NorthEast,
        nsh_core::Cursor::NwResize => PointerStyle::NorthWest,
        nsh_core::Cursor::SeResize => PointerStyle::SouthEast,
        nsh_core::Cursor::SwResize => PointerStyle::SouthWest,
        nsh_core::Cursor::NwseResize => PointerStyle::NorthWestSouthEast,
        nsh_core::Cursor::NeswResize => PointerStyle::NorthEastSouthWest,
        _ => PointerStyle::Default,
    }
}

pub(crate) fn resource_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.contains(['\0', '\\'])
        || name
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(Error::from_reason(
            "resource path must contain relative normal components",
        ));
    }
    Ok(())
}

// RawFile stays on the caller's IO worker. Every manager operation, including
// closing the file, shares the host's serialization lock.
struct ResourceReader {
    file: Option<RawFile>,
    _manager: Arc<ResourceManager>,
    host: Arc<Services>,
}
impl std::io::Read for ResourceReader {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.host.check().map_err(std::io::Error::other)?;
        let _lock = self.host.resource_lock.lock().unwrap();
        let file = self.file.as_ref().unwrap();
        let remaining = file.remain();
        if remaining < 0 {
            return Err(std::io::Error::other("invalid raw resource length"));
        }
        let count = buffer.len().min(remaining as usize).min(64 << 10);
        if count == 0 {
            return Ok(0);
        }
        let read = file
            .read_into(&mut buffer[..count])
            .map_err(|error| std::io::Error::other(error.to_string()))?;
        if read == 0 {
            return Err(std::io::Error::other("raw resource read failed"));
        }
        Ok(read)
    }
}
impl Drop for ResourceReader {
    fn drop(&mut self) {
        let _lock = self.host.resource_lock.lock().unwrap();
        self.file.take();
    }
}

#[cfg(all(test, feature = "api-23"))]
mod tests {
    use super::*;
    use ohos_multi_modal_input_binding::PointerStyle;

    #[test]
    fn maps_every_css_resize_cursor_to_its_own_native_pointer_style() {
        use nsh_core::Cursor as C;
        assert_eq!(
            pointer_style_for_cursor(C::ColResize),
            PointerStyle::ResizeLeftRight
        );
        assert_eq!(
            pointer_style_for_cursor(C::RowResize),
            PointerStyle::ResizeUpDown
        );
        assert_eq!(
            pointer_style_for_cursor(C::EwResize),
            PointerStyle::WestEast
        );
        assert_eq!(
            pointer_style_for_cursor(C::NsResize),
            PointerStyle::NorthSouth
        );
        assert_eq!(pointer_style_for_cursor(C::NResize), PointerStyle::North);
        assert_eq!(pointer_style_for_cursor(C::EResize), PointerStyle::East);
        assert_eq!(pointer_style_for_cursor(C::SResize), PointerStyle::South);
        assert_eq!(pointer_style_for_cursor(C::WResize), PointerStyle::West);
        assert_eq!(
            pointer_style_for_cursor(C::NeResize),
            PointerStyle::NorthEast
        );
        assert_eq!(
            pointer_style_for_cursor(C::NwResize),
            PointerStyle::NorthWest
        );
        assert_eq!(
            pointer_style_for_cursor(C::SeResize),
            PointerStyle::SouthEast
        );
        assert_eq!(
            pointer_style_for_cursor(C::SwResize),
            PointerStyle::SouthWest
        );
        assert_eq!(
            pointer_style_for_cursor(C::NwseResize),
            PointerStyle::NorthWestSouthEast
        );
        assert_eq!(
            pointer_style_for_cursor(C::NeswResize),
            PointerStyle::NorthEastSouthWest
        );
    }
}
