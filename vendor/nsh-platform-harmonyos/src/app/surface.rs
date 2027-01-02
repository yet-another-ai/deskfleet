//! Instance-owned embedding in a native ContentSlot. Native measurement
//! follows the host layout; every load has a separate engine reply queue.

use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

use napi_derive_ohos::napi;
use napi_ohos::{
    Env, Error, Result, Status,
    bindgen_prelude::{FnArgs, Function, FunctionRef, Object, ObjectRef, PromiseRaw},
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use nsh_engine::Bundle;
use ohos_arkui_binding::{
    component::{
        attribute::{ArkUICommonAttribute, ArkUIEvent},
        built_in_component::Custom,
    },
    types::advanced::LengthMetricUnit,
};
use rustc_hash::FxHashMap;

use crate::{
    app::{
        environment::NshEnvironment,
        options::{Config, NshOptions},
        runtime::{App, Errors, Runtime},
    },
    interop::{attachment::ContentRoot, component::Components},
    render::{
        geometry::Size,
        node::{NativeNode, callback},
    },
};

pub(crate) type Queue = ThreadsafeFunction<Message, (), (), Status, false>;

static NEXT_SURFACE_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);

fn next_surface_id() -> u32 {
    loop {
        let current = NEXT_SURFACE_ID.load(Ordering::Relaxed);
        let next = if current == u32::MAX { 1 } else { current + 1 };
        if NEXT_SURFACE_ID
            .compare_exchange_weak(current, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return current;
        }
    }
}

pub(crate) struct LifecycleRoute {
    id: u32,
    state: Weak<RefCell<State>>,
    queue: std::sync::Weak<Queue>,
    disposed: Weak<Cell<bool>>,
}
impl LifecycleRoute {
    pub(crate) fn id(&self) -> u32 {
        self.id
    }
    pub(crate) fn is_alive(&self) -> bool {
        self.state.strong_count() > 0 && !self.disposed.upgrade().is_some_and(|d| d.get())
    }
    pub(crate) fn is_selected(&self, selected: &std::sync::Weak<Queue>) -> bool {
        selected.strong_count() > 0 && std::sync::Weak::ptr_eq(&self.queue, selected)
    }
    pub(crate) fn node_window_bounds(
        &self,
        id: nsh_core::NodeId,
    ) -> Option<crate::app::session::AvoidRect> {
        if self.disposed.upgrade().is_some_and(|d| d.get()) {
            return None;
        }
        let state = self.state.upgrade()?;
        let state = state.try_borrow().ok()?;
        if state.disposed.get() || !state.attached || !state.visible {
            return None;
        }
        state.phase.runtime()?.node_window_bounds(id)
    }
    pub(crate) fn dispose(&self) -> Result<()> {
        if let Some(disposed) = self.disposed.upgrade() {
            disposed.set(true);
        }
        if let Some(state) = self.state.upgrade() {
            if let Ok(mut state) = state.try_borrow_mut() {
                return state.close();
            }
            if let Some(queue) = self.queue.upgrade() {
                queue.call(Message::Dispose, ThreadsafeFunctionCallMode::NonBlocking);
            }
        }
        Ok(())
    }
}
pub(crate) enum Message {
    #[cfg(feature = "dev")]
    DevCopied {
        revision: u64,
        result: std::result::Result<(), String>,
    },
    #[cfg(feature = "dev")]
    Dev {
        token: u64,
        event: nsh_dev::DevEvent,
    },
    #[cfg(feature = "dev")]
    DevReload {
        token: u64,
        version: (u64, u64),
    },
    Size(i32, i32),
    Layout,
    Window(bool),
    Visible(bool),
    HostCall(nsh_engine::HostCall),
    OpenUrl(nsh_engine::OpenUrlRequest),
    Dispose,
}

type HostHandler = FunctionRef<FnArgs<(serde_json::Value, NshHostReply)>, ()>;
type OpenUrlHandler = FunctionRef<String, bool>;

/// Bounded cold-start budget for hydrating the initial `MountBatch` onto a
/// fresh, unattached `NshSurface` before ArkUI renders Frame 1.
const COLD_START_BUDGET: std::time::Duration = std::time::Duration::from_millis(400);

fn parse_params(
    params: Option<serde_json::Value>,
) -> Result<serde_json::Map<String, serde_json::Value>> {
    match params {
        None | Some(serde_json::Value::Null) => Ok(serde_json::Map::new()),
        Some(serde_json::Value::Object(map)) => Ok(map),
        Some(_) => Err(Error::from_reason(
            "params must be a JSON object, null, or undefined",
        )),
    }
}

fn parse_theme_overrides(json: Option<String>) -> Result<Option<nsh_engine::Tokens>> {
    match json {
        None => Ok(None),
        Some(json) => nsh_base::theme_overrides(&json)
            .map(Some)
            .map_err(|err| Error::from_reason(format!("invalid theme: {err}"))),
    }
}

fn validate_font(data: &[u8]) -> Result<()> {
    let family = nsh_core::font_family(data).map_err(Error::from_reason)?;
    if family.is_empty() || family.contains('\0') {
        return Err(Error::from_reason("font has no valid family name"));
    }
    Ok(())
}

fn dispatch_host_call(
    env: &Env,
    mut call: nsh_engine::HostCall,
    handler: Option<Rc<HostHandler>>,
) -> Result<()> {
    if let Some(handler) = handler {
        let name = call.name().to_owned();
        let data = call.take_data();
        let is_post = call.is_post();
        let call_slot = Arc::new(std::sync::Mutex::new(Some(call)));
        let reply = NshHostReply {
            call: call_slot.clone(),
            is_post,
        };
        let callback = handler.borrow_back(env)?;
        if let Err(error) = callback.call((data, reply).into()) {
            log::error!("OHOS host handler {name}: {error}");
            if let Some(call) = call_slot.lock().unwrap().take() {
                call.reject(error.to_string());
            }
        }
    }
    Ok(())
}

fn dispatch_open_url(
    env: &Env,
    request: nsh_engine::OpenUrlRequest,
    handler: Option<Rc<OpenUrlHandler>>,
) -> Result<()> {
    let handled = if let Some(handler) = handler {
        let callback = handler.borrow_back(env)?;
        match callback.call(request.url().to_owned()) {
            Ok(handled) => handled,
            Err(error) => {
                log::error!("OHOS openUrl handler: {error}");
                false
            }
        }
    } else {
        false
    };
    request.answer(handled);
    Ok(())
}

/// Reply handle for a `host.call(...)` or `host.post(...)` from the app (`nsh/host`).
#[napi]
pub struct NshHostReply {
    call: Arc<std::sync::Mutex<Option<nsh_engine::HostCall>>>,
    is_post: bool,
}

#[napi]
impl NshHostReply {
    /// True when the app used `host.post(name, data)` (one-way; `resolve` and `reject` are no-ops).
    #[napi(getter)]
    pub fn is_post(&self) -> bool {
        self.is_post
    }

    /// Resolves `host.call(name, data)` with a JSON-serializable value (`null` when omitted).
    #[napi]
    pub fn resolve(
        &self,
        #[napi(ts_arg_type = "string | number | boolean | object | null | undefined")]
        value: Option<serde_json::Value>,
    ) {
        if let Some(call) = self.call.lock().unwrap().take() {
            call.resolve(value.unwrap_or(serde_json::Value::Null));
        }
    }

    /// Rejects `host.call(name, data)` with an error message.
    #[napi]
    pub fn reject(&self, message: String) {
        if let Some(call) = self.call.lock().unwrap().take() {
            call.reject(message);
        }
    }
}

enum SurfacePhase {
    Empty,
    Loading { token: u64 },
    Staged(Box<App>),
    Running(Runtime),
    Closing(Option<Runtime>),
    Closed,
}
impl SurfacePhase {
    fn runtime(&self) -> Option<&Runtime> {
        match self {
            Self::Running(runtime) | Self::Closing(Some(runtime)) => Some(runtime),
            _ => None,
        }
    }
    fn take_runtime(&mut self) -> Option<Runtime> {
        match self {
            Self::Running(_) => {
                let Self::Running(runtime) = std::mem::replace(self, Self::Empty) else {
                    unreachable!()
                };
                Some(runtime)
            }
            Self::Closing(runtime) => runtime.take(),
            _ => None,
        }
    }
}

struct State {
    surface_id: u32,
    viewport: Option<NativeNode>,
    viewport_mounted: bool,
    config: Option<Config>,
    host: Rc<RefCell<Option<Arc<crate::app::session::Services>>>>,
    components: Components,
    scroll_watchers: crate::scroll::watch::ScrollWatchers,
    host_handlers: FxHashMap<String, Rc<HostHandler>>,
    open_url_handler: Option<Rc<OpenUrlHandler>>,
    pending_urls: Vec<String>,
    errors: Errors,
    phase: SurfacePhase,
    size: (i32, i32),
    attached: bool,
    visible: bool,
    disposed: Rc<Cell<bool>>,
    generation: Arc<AtomicU64>,
    queue: std::sync::Weak<Queue>,
    #[cfg(feature = "dev")]
    dev: Option<crate::app::dev::Session>,
    #[cfg(feature = "dev")]
    dev_generation: u64,
    #[cfg(feature = "dev")]
    overlay: Option<Rc<crate::app::dev::Overlay>>,
    // Native users above must retire before the NodeContent owner is released.
    content: Option<ContentRoot>,
}
impl State {
    fn config(&self) -> Result<&Config> {
        self.config
            .as_ref()
            .ok_or_else(|| Error::from_reason("surface is disposed"))
    }
    fn config_mut(&mut self) -> Result<&mut Config> {
        self.config
            .as_mut()
            .ok_or_else(|| Error::from_reason("surface is disposed"))
    }
    #[cfg(feature = "dev")]
    fn disconnect_dev(&mut self) {
        self.dev = None;
        self.errors.testing(None);
        self.errors.overlay(None);
        // Dropping the client disconnects its worker. The next connection gets
        // a new token, so queued replies from the old client cannot replace it.
        if let Some(overlay) = &self.overlay {
            overlay.hide();
            overlay.connection(false);
        }
    }
    #[cfg(feature = "dev")]
    fn connect_dev(&mut self, address: String) -> Result<()> {
        self.check()?;
        let token = self
            .dev_generation
            .checked_add(1)
            .ok_or_else(|| Error::from_reason("development session generation exhausted"))?;
        let is_desktop = self.config()?.host.is_desktop();
        let session =
            crate::app::dev::Session::connect(address, self.queue.clone(), token, is_desktop)?;
        if self.overlay.is_none() {
            let host = self.config()?.host.clone();
            self.overlay = Some(crate::app::dev::Overlay::new(
                self.viewport.as_ref().expect("live surface viewport"),
                host,
                self.queue.clone(),
            )?);
        }
        let size = self.logical_size()?;
        let overlay = self.overlay.as_ref().unwrap();
        overlay.hide();
        overlay.resize(size)?;
        self.errors.overlay(Some(overlay));
        self.next_load()?;
        self.dev = Some(session);
        self.dev_generation = token;
        Ok(())
    }
    #[cfg(feature = "dev")]
    fn development(&mut self, env: Env, token: u64, event: nsh_dev::DevEvent) -> Result<()> {
        use nsh_dev::DevEvent;
        if token != self.dev_generation || self.dev.is_none() {
            return Ok(());
        }
        match event {
            DevEvent::Connected => {
                log::info!("OHOS dev server connected");
                if let Some(overlay) = &self.overlay {
                    overlay.connection(false);
                }
            }
            DevEvent::Disconnected => {
                log::info!("OHOS dev server disconnected");
                if let Some(dev) = &self.dev {
                    *dev.fast_model.lock().unwrap() = None;
                }
                if let Some(overlay) = &self.overlay {
                    overlay.connection(true);
                }
            }
            DevEvent::Testing => {
                let testing =
                    crate::app::testing::Session::new(&self.config()?.host.cache_directory())?;
                self.errors.testing(Some(&testing.model));
                let dev = self.dev.as_mut().unwrap();
                *dev.fast_model.lock().unwrap() = None;
                dev.testing = Some(testing);
            }
            DevEvent::TestSetup {
                storage,
                trace,
                environment,
            } => {
                let dev = self.dev.as_ref().unwrap();
                if let Some(testing) = &dev.testing {
                    let client = Arc::downgrade(&dev.client);
                    testing.model.set_up(
                        storage,
                        trace,
                        environment,
                        Arc::new(move |outgoing| {
                            if let Some(client) = client.upgrade() {
                                use nsh_testing::agent::Outgoing;
                                match outgoing {
                                    Outgoing::Fetch(id, request) => client.fetch(id, request),
                                    Outgoing::Cancel(id) => client.fetch_cancel(id),
                                    Outgoing::Trace(items) => client.trace(items),
                                }
                            }
                        }),
                    );
                    *dev.fast_model.lock().unwrap() = Some(testing.model.clone());
                }
            }
            DevEvent::Fetch { id, reply } => {
                if let Some(testing) = &self.dev.as_ref().unwrap().testing {
                    testing.model.fetch_reply(id, reply);
                }
            }
            DevEvent::Step { id, step } => {
                use nsh_dev::protocol::{SceneQuery, StepOutcome, TestStep};
                if matches!(step, TestStep::Quit) {
                    let client = self.dev.as_ref().unwrap().client.clone();
                    let runtime = self.phase.take_runtime();
                    let closed = runtime.as_ref().map(Runtime::test_close).transpose()?;
                    drop(runtime);
                    let dev = self.dev.as_mut().unwrap();
                    *dev.fast_model.lock().unwrap() = None;
                    dev.testing = None;
                    // Joining the engine must never hold the ArkUI thread. Reply
                    // after its filesystem users have retired, before hdc stops us.
                    std::thread::spawn(move || {
                        let deadline =
                            std::time::Instant::now() + std::time::Duration::from_secs(10);
                        while closed
                            .as_ref()
                            .is_some_and(|closed| !closed.load(Ordering::Acquire))
                            && std::time::Instant::now() < deadline
                        {
                            std::thread::sleep(std::time::Duration::from_millis(10));
                        }
                        let outcome = if closed
                            .as_ref()
                            .is_some_and(|closed| !closed.load(Ordering::Acquire))
                        {
                            StepOutcome::Failed {
                                message: "the test engine did not stop".into(),
                            }
                        } else {
                            StepOutcome::Done {
                                value: serde_json::Value::Null,
                            }
                        };
                        client.step_done(id, outcome);
                    });
                    return Ok(());
                }
                let result = (|| -> std::result::Result<serde_json::Value, String> {
                    let testing = self
                        .dev
                        .as_ref()
                        .unwrap()
                        .testing
                        .as_ref()
                        .ok_or("the surface runs no test session")?;
                    if let Some(answer) =
                        crate::app::testing::answer_extended(&testing.model, &step)
                    {
                        return answer;
                    }
                    match step {
                        TestStep::Scene {
                            query: SceneQuery::Viewport,
                        } => {
                            if let Some(runtime) = self.phase.runtime()
                                && let Ok(value @ serde_json::Value::Array(_)) =
                                    runtime.test_query(SceneQuery::Viewport)
                            {
                                Ok(value)
                            } else {
                                let size = self.logical_size().map_err(|e| e.to_string())?;
                                Ok(serde_json::json!([size.width, size.height]))
                            }
                        }
                        TestStep::Scene { query } => self
                            .phase
                            .runtime()
                            .ok_or("the test app has not started")?
                            .test_query(query),
                        TestStep::Type { text, .. } => {
                            self.phase
                                .runtime()
                                .ok_or("the test app has not started")?
                                .test_type(&text)?;
                            Ok(serde_json::Value::Null)
                        }
                        TestStep::Compose { text, .. } => {
                            self.phase
                                .runtime()
                                .ok_or("the test app has not started")?
                                .test_compose(&text)?;
                            Ok(serde_json::Value::Null)
                        }
                        TestStep::PressKey { keys } => {
                            self.phase
                                .runtime()
                                .ok_or("the test app has not started")?
                                .test_key(&keys)?;
                            Ok(serde_json::Value::Null)
                        }
                        TestStep::Paste {
                            text,
                            html,
                            files,
                            uris,
                            ..
                        } => {
                            let mut content = nsh_core::PasteEvent::new(text);
                            content.html = html;
                            content.files = files
                                .into_iter()
                                .map(|f| {
                                    let mime = if f.mime.is_empty()
                                        || f.mime == "application/octet-stream"
                                    {
                                        crate::input::editor_state::infer_paste_mime(&f.name)
                                            .to_owned()
                                    } else {
                                        f.mime
                                    };
                                    nsh_core::PastedFile::new(f.name, mime, f.data)
                                })
                                .collect();
                            content.uris = uris;
                            self.phase
                                .runtime()
                                .ok_or("the test app has not started")?
                                .test_paste(content)?;
                            Ok(serde_json::Value::Null)
                        }
                        TestStep::SetColorScheme { dark } => {
                            let changes = NshEnvironment {
                                color_scheme: Some(if dark { "dark" } else { "light" }.into()),
                                ..Default::default()
                            };
                            self.config_mut()
                                .map_err(|e| e.to_string())?
                                .environment
                                .merge(changes.clone());
                            self.phase
                                .runtime()
                                .ok_or("the test app has not started")?
                                .set_environment(changes)
                                .map_err(|e| e.to_string())?;
                            Ok(serde_json::Value::Null)
                        }
                        other => self
                            .phase
                            .runtime()
                            .ok_or("the test app has not started")?
                            .test_step(other),
                    }
                })();
                let outcome = match result {
                    Ok(value) => StepOutcome::Done { value },
                    Err(message) => StepOutcome::Failed { message },
                };
                self.dev.as_ref().unwrap().client.step_done(id, outcome);
            }
            DevEvent::Root => {
                if let Some(root) = crate::linked::root() {
                    let config = self.config()?;
                    let app = App::new(root, config.assets.clone());
                    self.next_load()?;
                    self.accept_app(env, app)?;
                } else {
                    self.errors.report(
                        "The app is of Rust only, and this host was not built with its root."
                            .into(),
                    );
                }
            }
            DevEvent::Building => {}
            DevEvent::BuildFailed(message) | DevEvent::CannotRun { message, .. } => {
                self.errors.report(message)
            }
            DevEvent::Patch {
                session,
                version,
                base,
                code,
                source_map,
            } => {
                let can_patch = self
                    .dev
                    .as_ref()
                    .is_some_and(|dev| dev.running == Some((session, base)))
                    && self.phase.runtime().is_some_and(|runtime| {
                        runtime.hot_update(
                            nsh_engine::HotUpdate {
                                name: format!("hot-{version}.js"),
                                code,
                                source_map: source_map.map(Into::into),
                            },
                            (session, version),
                        )
                    });
                if can_patch {
                    self.errors.clear();
                    if let Some(dev) = &mut self.dev {
                        dev.running = Some((session, version));
                    }
                }
            }
            DevEvent::Bundle {
                session,
                version,
                format,
                bytes,
                source_map,
                capabilities,
                app_id,
                url_schemes,
                window,
                application,
                extensions,
                limits,
                ..
            } => {
                let bundle = crate::app::dev::Session::bundle(
                    format,
                    bytes,
                    source_map,
                    capabilities,
                    app_id,
                    url_schemes,
                    window,
                    application,
                )?
                .with_extensions(
                    extensions
                        .into_iter()
                        .filter_map(|e| {
                            let extension = nsh_engine::LaunchedExtension::development(
                                e.id.clone(),
                                e.version,
                                e.build,
                                &e.api,
                                e.source,
                                e.source_map,
                            );
                            if extension.is_none() {
                                log::warn!(
                                    "OHOS extension {} has invalid API version {:?}",
                                    e.id,
                                    e.api
                                );
                            }
                            extension
                        })
                        .collect(),
                );
                let parsed_limits = match nsh_core::js::Limits::development(limits.as_deref()) {
                    Ok(limits) => Some(limits),
                    Err(message) => {
                        self.errors.report(format!("Invalid limits: {message}"));
                        return Ok(());
                    }
                };
                let dev = self.dev.as_mut().unwrap();
                dev.latest = Some(((session, version), bundle.clone()));
                dev.limits = parsed_limits;
                if dev.running == Some((session, version)) {
                    return Ok(());
                }
                let app = dev.app(bundle);
                dev.running = Some((session, version));
                self.next_load()?;
                self.accept_app(env, app)?;
            }
            _ => {}
        }
        Ok(())
    }
    fn check(&self) -> Result<()> {
        if self.disposed.get()
            || matches!(self.phase, SurfacePhase::Closing(_) | SurfacePhase::Closed)
        {
            return Err(Error::from_reason("surface is disposed"));
        }
        self.config()?.host.check()
    }
    fn next_load(&mut self) -> Result<u64> {
        self.check()?;
        let next = self
            .generation
            .load(Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| Error::from_reason("surface load generation exhausted"))?;
        self.generation.store(next, Ordering::Release);
        if matches!(self.phase, SurfacePhase::Loading { .. }) {
            self.phase = SurfacePhase::Empty;
        }
        Ok(next)
    }
    fn accept(
        &mut self,
        env: Env,
        source: String,
        source_map: Option<String>,
        chunks: Option<Arc<crate::app::chunks::ResourceChunks>>,
    ) -> Result<()> {
        let config = self.config()?;
        let mut bundle = Bundle::source(source);
        bundle.policy = config.policy.clone();
        bundle.source_map = source_map.map(Into::into);
        let mut app = App::new(bundle, config.assets.clone());
        app.chunks = chunks;
        self.accept_app(env, app)
    }
    fn cold_start_viewport(&self) -> Result<Option<((i32, i32), Size)>> {
        if self.attached || self.size.0 > 0 || self.size.1 > 0 {
            return Ok(None);
        }
        if !matches!(self.phase, SurfacePhase::Empty) {
            return Ok(None);
        }
        let host = &self.config()?.host;
        let window_px = host.window_size();
        if window_px.0 <= 0 || window_px.1 <= 0 {
            return Ok(None);
        }
        let scale = host.scale()?;
        let width = window_px.0 as f32 / scale;
        let height = window_px.1 as f32 / scale;
        if width <= 0.0 || height <= 0.0 || width > 16384.0 || height > 16384.0 {
            return Ok(None);
        }
        Ok(Some((window_px, Size::new(width, height))))
    }
    fn accept_app(&mut self, env: Env, app: App) -> Result<()> {
        self.accept_app_with_deadline(env, app, None)
    }
    fn accept_app_with_deadline(
        &mut self,
        env: Env,
        mut app: App,
        cold_deadline: Option<crate::app::preboot::ColdDeadline>,
    ) -> Result<()> {
        self.check()?;
        let cold_viewport = self.cold_start_viewport()?;
        if let Some(runtime) = self.phase.runtime() {
            runtime.close()?;
        }
        let granted = self.config()?.policy.granted.clone();
        app.owner = self.queue.clone();
        app.surface_id = self.surface_id;
        #[cfg(feature = "dev")]
        {
            app.testing = self.dev.as_ref().and_then(|dev| dev.testing.clone());
        }
        app.grant(granted);
        self.errors.clear();
        if let Some((window_px, size)) = cold_viewport {
            let deadline = cold_deadline
                .unwrap_or_else(|| crate::app::preboot::ColdDeadline::new(COLD_START_BUDGET));
            return self.start_cold(env, app, window_px, size, deadline);
        }
        self.phase = SurfacePhase::Staged(Box::new(app));
        self.start(env)
    }
    fn start_cold(
        &mut self,
        env: Env,
        app: App,
        window_px: (i32, i32),
        size: Size,
        deadline: crate::app::preboot::ColdDeadline,
    ) -> Result<()> {
        self.check()?;
        let pending_urls = std::mem::take(&mut self.pending_urls);
        let gate = crate::app::preboot::MountGate::new_buffering();
        let flush_guard = crate::app::preboot::FlushGuard::new(gate.clone());
        let engine_start = std::time::Instant::now();
        let booted = crate::app::runtime::BootedEngine::start(
            app,
            size,
            window_px,
            self.config()?,
            pending_urls,
            gate.clone(),
            Some(flush_guard),
            true,
        )?;
        let wait = gate.wait_first_frame_until(deadline);
        let engine_ms = engine_start.elapsed().as_millis();
        let total_ms = deadline.elapsed().as_millis();
        log::info!(
            "OHOS cold start first-frame: {wait:?} (engine={engine_ms}ms, total={total_ms}ms, window={}x{})",
            window_px.0,
            window_px.1,
        );
        self.attach_booted(env, booted)
    }
    fn start(&mut self, env: Env) -> Result<()> {
        if !self.attached
            || self.size.0 <= 0
            || self.size.1 <= 0
            || !matches!(self.phase, SurfacePhase::Staged(_))
        {
            return Ok(());
        }
        self.check()?;
        let size = self.logical_size()?;
        let SurfacePhase::Staged(app) = std::mem::replace(&mut self.phase, SurfacePhase::Empty)
        else {
            unreachable!()
        };
        let pending_urls = std::mem::take(&mut self.pending_urls);
        let config = self.config()?;
        let runtime = Runtime::start(
            env,
            self.viewport
                .as_ref()
                .expect("live surface viewport")
                .clone(),
            *app,
            size,
            self.size,
            self.attached,
            self.visible,
            pending_urls,
            config,
            self.components.clone(),
            self.scroll_watchers.clone(),
            self.errors.clone(),
        )?;
        self.phase = SurfacePhase::Running(runtime);
        Ok(())
    }
    fn wire_host_handler(
        queue: &std::sync::Weak<Queue>,
        channel: &nsh_engine::HostChannel,
        name: String,
    ) {
        let weak = queue.clone();
        channel.handle(name, move |call| {
            if let Some(queue) = weak.upgrade() {
                let status = queue.call(
                    Message::HostCall(call),
                    ThreadsafeFunctionCallMode::NonBlocking,
                );
                if status != Status::Ok {
                    log::error!("OHOS host call dispatch failed: {status:?}");
                }
            }
        });
    }
    fn wire_open_url_handler(queue: &std::sync::Weak<Queue>, channel: &nsh_engine::HostChannel) {
        let weak = queue.clone();
        channel.handle_open_url(move |request| {
            if let Some(queue) = weak.upgrade() {
                let status = queue.call(
                    Message::OpenUrl(request),
                    ThreadsafeFunctionCallMode::NonBlocking,
                );
                if status != Status::Ok {
                    log::error!("OHOS openUrl dispatch failed: {status:?}");
                }
            }
        });
    }
    fn attach_booted(&mut self, env: Env, booted: crate::app::runtime::BootedEngine) -> Result<()> {
        self.check()?;
        let boot_px = booted.size_px();
        let attach_size = if self.size.0 > 0 && self.size.1 > 0 {
            Some(self.logical_size()?)
        } else {
            self.size = boot_px;
            None
        };
        let config = self.config()?;
        let runtime = Runtime::attach_preboot(
            env,
            self.viewport
                .as_ref()
                .expect("live surface viewport")
                .clone(),
            booted,
            self.queue.clone(),
            attach_size,
            self.attached,
            self.visible,
            config,
            self.components.clone(),
            self.scroll_watchers.clone(),
            self.errors.clone(),
        )?;
        for url in std::mem::take(&mut self.pending_urls) {
            runtime.open_url_scheme(url)?;
        }
        self.phase = SurfacePhase::Running(runtime);
        Ok(())
    }
    fn logical_size(&self) -> Result<Size> {
        let scale = self.config()?.host.scale()?;
        let width = self.size.0 as f32 / scale;
        let height = self.size.1 as f32 / scale;
        if width > 16384.0 || height > 16384.0 {
            return Err(Error::from_reason("surface viewport exceeds 16384 vp"));
        }
        Ok(Size::new(width, height))
    }
    fn dispatch(state: &RefCell<Self>, env: Env, message: Message) -> Result<()> {
        if matches!(message, Message::HostCall(_) | Message::OpenUrl(_)) {
            let state = state.borrow();
            if state.disposed.get()
                || matches!(state.phase, SurfacePhase::Closing(_) | SurfacePhase::Closed)
            {
                return Ok(());
            }
        }
        // Host code may synchronously send, change params or stop this surface.
        // Keep only the function reference alive across the call into ArkTS.
        match message {
            Message::HostCall(call) => {
                let handler = state.borrow().host_handlers.get(call.name()).cloned();
                dispatch_host_call(&env, call, handler)
            }
            Message::OpenUrl(request) => {
                let handler = state.borrow().open_url_handler.clone();
                dispatch_open_url(&env, request, handler)
            }
            message => {
                if let Ok(mut guard) = state.try_borrow_mut() {
                    guard.receive(env, message)
                } else {
                    if let Ok(guard) = state.try_borrow()
                        && let Some(queue) = guard.queue.upgrade()
                    {
                        queue.call(message, ThreadsafeFunctionCallMode::NonBlocking);
                    }
                    Ok(())
                }
            }
        }
    }
    fn receive(&mut self, env: Env, message: Message) -> Result<()> {
        if matches!(message, Message::Dispose) {
            return self.close();
        }
        if self.disposed.get()
            || matches!(self.phase, SurfacePhase::Closing(_) | SurfacePhase::Closed)
        {
            return Ok(());
        }
        match message {
            #[cfg(feature = "dev")]
            Message::DevCopied { revision, result } => {
                if let Some(overlay) = &self.overlay {
                    overlay.copied(revision, result);
                }
                Ok(())
            }
            #[cfg(feature = "dev")]
            Message::Dev { token, event } => self.development(env, token, event),
            #[cfg(feature = "dev")]
            Message::DevReload { token, version } => {
                if token != self.dev_generation {
                    return Ok(());
                }
                let Some(dev) = &mut self.dev else {
                    return Ok(());
                };
                if dev.running != Some(version) {
                    return Ok(());
                }
                dev.running = None;
                // A full snapshot can precede the engine's failure notification.
                // Reload it now; otherwise the next snapshot completes recovery.
                if let Some((latest, bundle)) = &dev.latest
                    && *latest == version
                {
                    let app = dev.app(bundle.clone());
                    dev.running = Some(version);
                    self.next_load()?;
                    self.accept_app(env, app)?;
                }
                Ok(())
            }
            Message::Layout => {
                if let Some(runtime) = self.phase.runtime() {
                    runtime.layout_changed()?;
                }
                Ok(())
            }
            Message::Size(width, height) => {
                self.size = (width, height);
                let size = self.logical_size()?;
                #[cfg(feature = "dev")]
                if let Some(overlay) = &self.overlay {
                    overlay.resize(size)?;
                }
                if width > 0
                    && height > 0
                    && let Some(runtime) = self.phase.runtime()
                {
                    runtime.resize(size)?;
                }
                self.start(env)
            }
            Message::Visible(visible) => {
                self.visible = visible;
                if let Some(runtime) = self.phase.runtime() {
                    runtime.set_visible(visible)?;
                }
                Ok(())
            }
            Message::Window(attached) => {
                self.attached = attached;
                if let Some(runtime) = self.phase.runtime() {
                    runtime.set_attached(attached)?;
                }
                // A retained instance keeps its VM while removed from a layout,
                // like an iOS UIView. Only stop/dispose/Ability destruction ends it.
                self.start(env)
            }
            Message::HostCall(_) | Message::OpenUrl(_) => unreachable!(),
            Message::Dispose => unreachable!(),
        }
    }
    fn stop(&mut self) -> Result<()> {
        #[cfg(feature = "dev")]
        self.disconnect_dev();
        self.next_load()?;
        if let Some(runtime) = self.phase.runtime() {
            runtime.close()?;
        }
        self.scroll_watchers.clear_nodes();
        self.phase = SurfacePhase::Empty;
        Ok(())
    }
    fn close(&mut self) -> Result<()> {
        if matches!(self.phase, SurfacePhase::Closed) {
            return Ok(());
        }
        self.disposed.set(true);
        #[cfg(feature = "dev")]
        self.disconnect_dev();
        self.generation.store(0, Ordering::Release);
        let runtime = self.phase.take_runtime();
        self.phase = SurfacePhase::Closing(runtime);
        if self.phase.runtime().is_some_and(Runtime::is_busy) {
            // A host widget may dispose its surface from a mount callback.
            // Keep the tree alive until that callback's native stack returns.
            if let Some(queue) = self.queue.upgrade() {
                queue.call(Message::Dispose, ThreadsafeFunctionCallMode::NonBlocking);
            }
            return Ok(());
        }
        let mut failure = None;
        if let SurfacePhase::Closing(runtime_slot) = &mut self.phase
            && let Some(runtime) = runtime_slot
        {
            match runtime.close() {
                Ok(()) => *runtime_slot = None,
                Err(error) => failure = Some(error),
            }
        }
        #[cfg(feature = "dev")]
        if let Some(overlay) = &self.overlay {
            match overlay.close() {
                Ok(()) => self.overlay = None,
                Err(error) => {
                    failure.get_or_insert(error);
                }
            }
        }
        // Each independent owner gets its cleanup attempt. A failed owner stays
        // retained and keeps the mounted root available for an explicit retry.
        if let Some(error) = failure {
            return Err(error);
        }
        self.components.clear();
        self.scroll_watchers.close();
        self.host_handlers.clear();
        self.open_url_handler = None;
        self.pending_urls.clear();
        self.errors.dispose();
        let content = self.content.as_mut().expect("live surface content");
        content.clear_window_callback().map_err(native_error)?;
        let viewport = self.viewport.take().expect("live surface viewport");
        if !self.viewport_mounted && viewport.borrow().is_owned() {
            let disposed = viewport.borrow_mut().dispose();
            if let Err(error) = disposed {
                self.viewport = Some(viewport);
                return Err(native_error(error));
            }
        }
        let retry = Rc::downgrade(&viewport);
        drop(viewport);
        // ContentRoot is the sole root owner during unmount. Keep only a weak
        // route for restoring State's handle when native teardown needs retry.
        if let Err(error) = content.unmount() {
            self.viewport = retry.upgrade();
            return Err(native_error(error));
        }
        self.viewport_mounted = false;
        self.phase = SurfacePhase::Closed;
        self.config = None;
        self.host.borrow_mut().take();
        Ok(())
    }
    fn hit_app(&self, point_px: (f32, f32)) -> crate::input::intercept::SurfaceHit {
        #[cfg(feature = "dev")]
        if self
            .overlay
            .as_ref()
            .is_some_and(|overlay| overlay.blocks_touches())
        {
            return crate::input::intercept::SurfaceHit::Hit;
        }
        self.phase
            .runtime()
            .map_or(crate::input::intercept::SurfaceHit::Miss, |runtime| {
                runtime.hit_app(point_px)
            })
    }
}
impl Drop for State {
    fn drop(&mut self) {
        if let Err(error) = self.close() {
            log::error!("OHOS surface teardown: {error}; retaining failed native owners");
            std::mem::forget((
                self.phase.take_runtime(),
                self.content.take(),
                self.viewport.take(),
                self.components.clone(),
            ));
            #[cfg(feature = "dev")]
            std::mem::forget(self.overlay.take());
        }
    }
}

/// An independently owned Native Shell view. Place `content` in one ContentSlot,
/// load a module, and dispose the instance when its owner releases it.
#[napi]
pub struct NshSurface {
    state: Rc<RefCell<State>>,
    components: Components,
    errors: Errors,
    disposed: Rc<Cell<bool>>,
    host: Rc<RefCell<Option<Arc<crate::app::session::Services>>>>,
    queue: Arc<Queue>,
}

#[napi]
impl NshSurface {
    /// Creates an empty view bound to `uiContext` with validated per-instance limits and capability grants.
    #[napi(constructor)]
    pub fn new(
        env: Env,
        #[napi(ts_arg_type = "import('@ohos.arkui.UIContext').UIContext")] ui_context: Object<'_>,
        options: Option<NshOptions>,
    ) -> Result<Self> {
        crate::init_logging();
        let host = crate::app::entry::bind_session(&env, &ui_context)?;
        let config = Config::new(host.clone(), options.unwrap_or_default())?;
        let pass_through_touches = config.pass_through_touches;
        host.scale()?;
        let content = ContentRoot::new(env)?;
        let viewport = Custom::new().map_err(native_error)?.into_node();
        let components = Components::default();
        let errors = Errors::default();
        let disposed = Rc::new(Cell::new(false));
        let host_slot = Rc::new(RefCell::new(Some(host.clone())));
        let surface_id = next_surface_id();
        let state = Rc::new(RefCell::new(State {
            surface_id,
            content: Some(content),
            viewport: Some(viewport),
            viewport_mounted: false,
            config: Some(config),
            host: host_slot.clone(),
            components: components.clone(),
            scroll_watchers: crate::scroll::watch::ScrollWatchers::default(),
            host_handlers: FxHashMap::default(),
            open_url_handler: None,
            pending_urls: Vec::new(),
            errors: errors.clone(),
            phase: SurfacePhase::Empty,
            size: (0, 0),
            attached: false,
            visible: true,
            disposed: disposed.clone(),
            generation: Arc::new(AtomicU64::new(1)),
            queue: std::sync::Weak::new(),
            #[cfg(feature = "dev")]
            dev: None,
            #[cfg(feature = "dev")]
            dev_generation: 0,
            #[cfg(feature = "dev")]
            overlay: None,
        }));
        // Scope construction handles so State can clean up with sole ownership
        // if any setup step fails before ContentRoot accepts the viewport.
        let queue = (|| -> Result<Arc<Queue>> {
            let viewport = state
                .borrow()
                .viewport
                .as_ref()
                .expect("live surface viewport")
                .clone();
            viewport
                .borrow()
                .set_length_metric_unit(LengthMetricUnit::Px)
                .map_err(native_error)?;
            viewport.borrow().set_clip(true).map_err(native_error)?;
            let ui_state = state.clone();
            let wake = env.create_function_from_closure::<(), (), _>("nshSurface", |_| Ok(()))?;
            let queue = Arc::new(
                wake.build_threadsafe_function::<Message>()
                    .callee_handled::<false>()
                    .build_callback(move |ctx| {
                        if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            if let Err(error) = State::dispatch(&ui_state, ctx.env, ctx.value) {
                                let errors = ui_state.borrow().errors.clone();
                                errors.report(error.to_string());
                            }
                        }))
                        .is_err()
                        {
                            log::error!("panic in OHOS surface TSFN callback");
                        }
                        Ok(())
                    })?,
            );
            state.borrow_mut().queue = Arc::downgrade(&queue);
            let weak = Arc::downgrade(&queue);
            state
                .borrow_mut()
                .content
                .as_mut()
                .expect("live surface content")
                .on_window_change(move |attached| {
                    if let Some(queue) = weak.upgrade() {
                        queue.call(
                            Message::Window(attached),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                })
                .map_err(native_error)?;
            let weak = Arc::downgrade(&queue);
            let measured = Cell::new((0, 0));
            let children = Rc::downgrade(&viewport);
            viewport.borrow_mut().on_custom_measure(move |event| {
                callback(|| {
                    let constraint = event.layout_constraint_in_measure().ok_or(
                        crate::render::node::Error::Unsupported("missing surface constraints"),
                    )?;
                    const MAX_BOUNDED: i32 = i32::MAX / 2;
                    let previous = measured.get();
                    let bound = |max: i32, fallback: i32| {
                        if max > 0 && max < MAX_BOUNDED {
                            max
                        } else {
                            fallback.max(0)
                        }
                    };
                    let size = (
                        bound(constraint.max_width(), previous.0),
                        bound(constraint.max_height(), previous.1),
                    );
                    event.set_measured_size(size.0, size.1)?;
                    if measured.replace(size) != size
                        && let Some(queue) = weak.upgrade()
                    {
                        queue.call(
                            Message::Size(size.0, size.1),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                    if let Some(parent) = children.upgrade() {
                        let mut measure = crate::render::layout::ChildMeasure::new(event);
                        for child in parent.borrow().children() {
                            measure.child(&child.borrow())?;
                        }
                    }
                    Ok(())
                })
            });
            viewport.borrow().set_attribute(ohos_arkui_binding::types::attribute::ArkUINodeAttributeType::VisibleAreaChangeRatio, vec![0.0_f32].into()).map_err(native_error)?;
            let visible_queue = Arc::downgrade(&queue);
            viewport.borrow_mut().on_event(
                ohos_arkui_binding::types::event::NodeEventType::EventOnVisibleAreaChange,
                move |event| {
                    let visible = event
                        .component_i32(0)
                        .or_else(|| event.i32_value(0))
                        .unwrap_or(0)
                        != 0;
                    if let Some(queue) = visible_queue.upgrade() {
                        queue.call(
                            Message::Visible(visible),
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );
                    }
                },
            );
            let children = Rc::downgrade(&viewport);
            let layout_queue = Arc::downgrade(&queue);
            viewport.borrow_mut().on_custom_layout(move |event| {
                callback(|| {
                    event.set_layout_position(0, 0)?;
                    if let Some(parent) = children.upgrade() {
                        for child in parent.borrow().children() {
                            event.layout_child(&child.borrow(), 0, 0)?;
                        }
                    }
                    if let Some(queue) = layout_queue.upgrade() {
                        queue.call(Message::Layout, ThreadsafeFunctionCallMode::NonBlocking);
                    }
                    Ok(())
                })
            });
            if pass_through_touches {
                let intercept_state = Rc::downgrade(&state);
                viewport.borrow_mut().on_event(
                    ohos_arkui_binding::types::event::NodeEventType::OnTouchIntercept,
                    move |event| {
                        let Some(input) = event.input_event() else {
                            return;
                        };
                        let Some(state) = intercept_state.upgrade() else {
                            return;
                        };
                        // ArkUI delivers the triggering finger's viewport-local px position
                        // directly via `pointer_x()`/`pointer_y()` during `OnTouchIntercept`,
                        // including for additional fingers in multi-touch (where
                        // `get_changed_pointer_id()` remains 0).
                        let point_px = (input.pointer_x(), input.pointer_y());
                        let hit = match state.try_borrow() {
                            Ok(state) => state.hit_app(point_px),
                            Err(_) => crate::input::intercept::SurfaceHit::Indeterminate,
                        };
                        if hit.should_block_descendants()
                            && let Err(error) = input.pointer_set_intercept_hit_test_mode(
                                ohos_arkui_binding::arkui_input_binding::HitTest::BlockDescendants,
                            )
                        {
                            log::warn!("OHOS surface touch intercept failed: {error}");
                        }
                    },
                );
            }
            state
                .borrow_mut()
                .content
                .as_mut()
                .expect("live surface content")
                .mount(viewport)
                .map_err(native_error)?;
            state.borrow_mut().viewport_mounted = true;
            Ok(queue)
        })()?;
        host.register_surface(LifecycleRoute {
            id: surface_id,
            state: Rc::downgrade(&state),
            queue: Arc::downgrade(&queue),
            disposed: Rc::downgrade(&disposed),
        });
        Ok(Self {
            state,
            components,
            errors,
            disposed,
            host: host_slot,
            queue,
        })
    }

    /// Platform NodeContent for `ContentSlot(surface.content)`. Keep the surface
    /// in an ordinary host field; one instance can occupy one slot at a time.
    #[napi(getter, ts_return_type = "import('@ohos.arkui.node').NodeContent")]
    pub fn content<'env>(&self, env: &'env Env) -> Result<Object<'env>> {
        self.check()?;
        self.state
            .try_borrow()
            .map_err(reentry)?
            .content
            .as_ref()
            .expect("live surface content")
            .object(env)
    }

    /// Loads trusted source, replacing this instance's app. Loading before layout
    /// stages the source until its ContentSlot has a positive native size.
    #[napi]
    pub fn load_source(&self, env: Env, source: String, source_map: Option<String>) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        #[cfg(feature = "dev")]
        state.disconnect_dev();
        state.next_load()?;
        let result = state.accept(env, source, source_map, None);
        if let Err(error) = &result {
            self.errors.report(error.to_string());
        }
        result
    }

    /// Consumes a verified package and starts it with this instance's grants and limits.
    /// Assets and declared capabilities come from the signed package.
    #[napi]
    pub fn run_package(&self, env: Env, package: &crate::app::trust::NshPackage) -> Result<()> {
        let host = self.host()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        state.check()?;
        if state.phase.runtime().is_some_and(Runtime::is_busy) {
            return Err(reentry("engine callback"));
        }
        state.next_load()?;
        let prepared = package.take()?;
        #[cfg(feature = "dev")]
        state.disconnect_dev();
        let result = state.accept_app(
            env,
            App::new(
                prepared.bundle.clone(),
                Arc::new(crate::services::assets::HostAssets::new(
                    host,
                    Some(prepared.assets.clone()),
                )),
            ),
        );
        if let Err(error) = &result {
            package.restore(prepared);
            self.errors.report(error.to_string());
        }
        result
    }

    /// Reads a source or precompiled HAP resource and its companion capabilities.
    /// The promise resolves when accepted; JS evaluation errors use the error
    /// handler. A later load, stop, dispose or Ability teardown cancels this load.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn load_resource<'env>(
        &self,
        env: &'env Env,
        name: String,
        source_map: Option<String>,
    ) -> Result<PromiseRaw<'env, ()>> {
        let host = self.host()?;
        crate::app::session::resource_name(&name)?;
        let permit = host.reserve_load()?;
        let (token, generation, granted, has_custom_assets, cold_start) = {
            let mut state = self.state.try_borrow_mut().map_err(reentry)?;
            let cold_start = state.cold_start_viewport()?.is_some();
            let (granted, has_custom_assets) = {
                let config = state.config()?;
                (config.policy.granted.clone(), config.has_custom_assets)
            };
            // Keep any running app intact until the new bundle is read and validated;
            // `accept_app` closes the old runtime once the load succeeds.
            let token = state.next_load()?;
            if matches!(state.phase, SurfacePhase::Empty) {
                state.phase = SurfacePhase::Loading { token };
            }
            (
                token,
                state.generation.clone(),
                granted,
                has_custom_assets,
                cold_start,
            )
        };
        let chunks = crate::app::chunks::ResourceChunks::new(host.clone(), &name);
        let entry_chunks_loader = chunks.clone();
        let cold_deadline =
            cold_start.then(|| crate::app::preboot::ColdDeadline::new(COLD_START_BUDGET));
        if let Some(deadline) = cold_deadline
            && let Ok(pool) = crate::services::executor::Executor::assets()
        {
            let slot = crate::app::preboot::ColdReadSlot::new();
            let worker_slot = slot.clone();
            let worker_host = host.clone();
            let worker_chunks = entry_chunks_loader.clone();
            let worker_name = name.clone();
            let worker_gen = generation.clone();
            if let Err(error) = pool.submit(move || {
                let _permit = permit;
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    crate::app::chunks::load_resource_bundle(
                        &worker_host,
                        &worker_chunks,
                        &worker_name,
                        granted,
                        has_custom_assets,
                        || worker_gen.load(Ordering::Acquire) == token,
                    )
                }))
                .unwrap_or_else(|_| Err(Error::from_reason("resource load panicked")));
                worker_slot.complete(result);
            }) {
                if let Ok(mut state) = self.state.try_borrow_mut()
                    && matches!(state.phase, SurfacePhase::Loading { token: active } if active == token)
                {
                    state.phase = SurfacePhase::Empty;
                    state.errors.report(error.clone());
                }
                return env.spawn_future_with_callback(
                    async move { Ok(Err(Error::from_reason(error))) },
                    |_, outcome| outcome,
                );
            }
            if let Some(result) = slot.wait_until(deadline) {
                let outcome = {
                    let mut state = self.state.try_borrow_mut().map_err(reentry)?;
                    if state.generation.load(Ordering::Acquire) != token {
                        Err(cancelled())
                    } else {
                        if matches!(state.phase, SurfacePhase::Loading { token: active } if active == token)
                        {
                            state.phase = SurfacePhase::Empty;
                        }
                        let result =
                            state
                                .check()
                                .and(result)
                                .and_then(|(mut bundle, package_assets)| {
                                    #[cfg(feature = "dev")]
                                    state.disconnect_dev();
                                    let config = state.config()?;
                                    let is_package = package_assets.is_some();
                                    if !is_package {
                                        bundle.policy.granted = config.policy.granted.clone();
                                        if let Some(source_map) = source_map {
                                            bundle.source_map = Some(source_map.into());
                                        }
                                    }
                                    let mut app = App::new(
                                        bundle,
                                        package_assets.unwrap_or_else(|| config.assets.clone()),
                                    );
                                    // Downloaded packages run without the resource chunk loader,
                                    // so their lazy import() chunks are not loaded yet.
                                    if !is_package {
                                        app.chunks = Some(chunks);
                                    }
                                    state.accept_app_with_deadline(*env, app, Some(deadline))
                                });
                        if let Err(error) = &result {
                            state.errors.report(error.to_string());
                        }
                        result
                    }
                };
                return env
                    .spawn_future_with_callback(async move { Ok(outcome) }, |_, outcome| outcome);
            }
            let weak = Rc::downgrade(&self.state);
            let future = async move { Ok(slot.into_future().await) };
            let promise = env.spawn_future_with_callback(future, move |env, result| {
                let state = weak.upgrade().ok_or_else(cancelled)?;
                let mut state = state.try_borrow_mut().map_err(reentry)?;
                if state.generation.load(Ordering::Acquire) != token {
                    return Err(cancelled());
                }
                if matches!(state.phase, SurfacePhase::Loading { token: active } if active == token)
                {
                    state.phase = SurfacePhase::Empty;
                }
                let result = state
                    .check()
                    .and(result)
                    .and_then(|(mut bundle, package_assets)| {
                        #[cfg(feature = "dev")]
                        state.disconnect_dev();
                        let config = state.config()?;
                        let is_package = package_assets.is_some();
                        if !is_package {
                            bundle.policy.granted = config.policy.granted.clone();
                            if let Some(source_map) = source_map {
                                bundle.source_map = Some(source_map.into());
                            }
                        }
                        let mut app = App::new(
                            bundle,
                            package_assets.unwrap_or_else(|| config.assets.clone()),
                        );
                        if !is_package {
                            app.chunks = Some(chunks);
                        }
                        state.accept_app_with_deadline(*env, app, Some(deadline))
                    });
                if let Err(error) = &result {
                    state.errors.report(error.to_string());
                }
                result
            });
            if promise.is_err()
                && let Ok(mut state) = self.state.try_borrow_mut()
                && matches!(state.phase, SurfacePhase::Loading { token: active } if active == token)
            {
                state.phase = SurfacePhase::Empty;
            }
            return promise;
        }
        let weak = Rc::downgrade(&self.state);
        let future = async move {
            let result = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                crate::app::chunks::load_resource_bundle(
                    &host,
                    &entry_chunks_loader,
                    &name,
                    granted,
                    has_custom_assets,
                    || generation.load(Ordering::Acquire) == token,
                )
            })
            .await
            .map_err(|error| Error::from_reason(error.to_string()))
            .and_then(|result| result);
            Ok(result)
        };
        let promise = env.spawn_future_with_callback(future, move |env, result| {
            let state = weak.upgrade().ok_or_else(cancelled)?;
            let mut state = state.try_borrow_mut().map_err(reentry)?;
            if state.generation.load(Ordering::Acquire) != token {
                return Err(cancelled());
            }
            if matches!(state.phase, SurfacePhase::Loading { token: active } if active == token) {
                state.phase = SurfacePhase::Empty;
            }
            let result = state
                .check()
                .and(result)
                .and_then(|(mut bundle, package_assets)| {
                    #[cfg(feature = "dev")]
                    state.disconnect_dev();
                    let config = state.config()?;
                    let is_package = package_assets.is_some();
                    if !is_package {
                        bundle.policy.granted = config.policy.granted.clone();
                        if let Some(source_map) = source_map {
                            bundle.source_map = Some(source_map.into());
                        }
                    }
                    let mut app = App::new(
                        bundle,
                        package_assets.unwrap_or_else(|| config.assets.clone()),
                    );
                    // Downloaded packages run without the resource chunk loader,
                    // so their lazy import() chunks are not loaded yet.
                    if !is_package {
                        app.chunks = Some(chunks);
                    }
                    state.accept_app_with_deadline(*env, app, cold_deadline)
                });
            if let Err(error) = &result {
                state.errors.report(error.to_string());
            }
            result
        });
        if promise.is_err()
            && let Ok(mut state) = self.state.try_borrow_mut()
            && matches!(state.phase, SurfacePhase::Loading { token: active } if active == token)
        {
            state.phase = SurfacePhase::Empty;
        }
        promise
    }

    /// Starts the Rust app linked into this binary (`nsh_platform_harmonyos::app!`).
    #[napi]
    pub fn run_app(&self, env: Env) -> Result<()> {
        self.check()?;
        let root = crate::linked::root().ok_or_else(|| {
            Error::from_reason("this binary was not built with a linked Rust app")
        })?;
        self.load_root(env, root)
    }

    /// Whether this binary was built with a linked Rust app (`runApp()`).
    #[napi(getter)]
    pub fn has_app(&self) -> bool {
        crate::linked::has_root()
    }

    /// Stops the app and cancels pending loads, retaining this view and its factories.
    /// A subsequent load starts a fresh engine in the same native view.
    #[napi]
    pub fn stop(&self) -> Result<()> {
        self.check()?;
        self.state.try_borrow_mut().map_err(reentry)?.stop()
    }

    /// Selects this view as the target for system back handling. Pointer/focus
    /// input selects it automatically; hosts may select it when switching tabs.
    #[napi]
    pub fn activate(&self) -> Result<()> {
        let host = self.host()?;
        host.select_surface(Arc::downgrade(&self.queue));
        Ok(())
    }

    /// Routes a system back press to the window session owning this surface.
    /// Returns `true` if a running Native Shell app consumed the back action.
    #[napi]
    pub fn on_back_press(&self) -> bool {
        !self.disposed.get()
            && self
                .host
                .borrow()
                .as_ref()
                .is_some_and(|host| host.handle_back())
    }

    /// Connects this development view to a server, preserving state through hot updates.
    /// Available in SDK builds with the `dev` feature.
    #[napi]
    pub fn connect_dev_server(&self, address: String) -> Result<()> {
        self.check()?;
        #[cfg(feature = "dev")]
        let result = self
            .state
            .try_borrow_mut()
            .map_err(reentry)?
            .connect_dev(address);
        #[cfg(not(feature = "dev"))]
        let result = {
            let _ = address;
            Err(Error::from_reason(
                "connectDevServer requires the development SDK",
            ))
        };
        if let Err(error) = &result {
            self.errors.report(error.to_string());
        }
        result
    }
    /// Disconnects the development client, retaining the last loaded module.
    #[napi]
    pub fn disconnect_dev_server(&self) -> Result<()> {
        self.check()?;
        #[cfg(feature = "dev")]
        self.state
            .try_borrow_mut()
            .map_err(reentry)?
            .disconnect_dev();
        Ok(())
    }

    /// Sets the launch parameters (`host.params` in `nsh/host`) for apps started from now on.
    /// A running app keeps the parameters it started with.
    #[napi]
    pub fn set_params(
        &self,
        #[napi(ts_arg_type = "object | null | undefined")] params: Option<serde_json::Value>,
    ) -> Result<()> {
        self.check()?;
        let map = parse_params(params)?;
        let state = self.state.try_borrow().map_err(reentry)?;
        state.config()?.channel.set_params(map);
        Ok(())
    }

    /// Sends event `name` with `data` to the running app (`host.on(name, listener)` in `nsh/host`).
    /// Events sent before the app listens or starts are queued up to the channel limit.
    #[napi]
    pub fn send(
        &self,
        name: String,
        #[napi(ts_arg_type = "string | number | boolean | object | null | undefined")] data: Option<
            serde_json::Value,
        >,
    ) -> Result<()> {
        self.check()?;
        let state = self.state.try_borrow().map_err(reentry)?;
        state
            .config()?
            .channel
            .send(name, data.unwrap_or(serde_json::Value::Null))
            .map_err(Error::from_reason)
    }

    /// Registers a handler for `host.call(name, data)` and `host.post(name, data)` (`nsh/host`).
    /// Pass `null` or `undefined` to remove the handler for `name`.
    #[napi]
    pub fn handle(
        &self,
        name: String,
        #[napi(
            ts_arg_type = "((data: string | number | boolean | object | null, reply: NshHostReply) => void) | null | undefined"
        )]
        handler: Option<HostHandler>,
    ) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        if let Some(handler) = handler {
            let weak = state.queue.clone();
            State::wire_host_handler(&weak, &state.config()?.channel, name.clone());
            state.host_handlers.insert(name, Rc::new(handler));
        } else {
            state.config()?.channel.remove_handler(&name);
            state.host_handlers.remove(&name);
        }
        Ok(())
    }

    /// Removes a `nsh/host` call/post handler previously registered with `handle`.
    #[napi]
    pub fn remove_handler(&self, name: String) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        state.config()?.channel.remove_handler(&name);
        state.host_handlers.remove(&name);
        Ok(())
    }

    /// Intercepts URLs opened by the app (`openUrl` in `nsh/core` and Markdown links)
    /// after scheme checks pass. Return `true` if handled by the host, or `false` to
    /// fall back to the system URL handler. Pass `null` or `undefined` to remove.
    #[napi]
    pub fn set_open_url_handler(
        &self,
        #[napi(ts_arg_type = "((url: string) => boolean) | null | undefined")] handler: Option<
            OpenUrlHandler,
        >,
    ) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        if let Some(handler) = handler {
            let weak = state.queue.clone();
            State::wire_open_url_handler(&weak, &state.config()?.channel);
            state.open_url_handler = Some(Rc::new(handler));
        } else {
            state.config()?.channel.remove_open_url_handler();
            state.open_url_handler = None;
        }
        Ok(())
    }

    /// Hands `url`, one the embedding Ability was opened with (its launch `Want.uri`
    /// or `onNewWant`), to the running app's `UrlScheme.on("open")` listeners (`nsh`).
    /// While no app runs, the next one loaded gets it.
    #[napi]
    pub fn open_url(&self, url: String) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        if let Some(runtime) = state.phase.runtime() {
            runtime.open_url_scheme(url)?;
        } else {
            const MAX_PENDING_FILES: usize = 64;
            let is_file_url = |u: &str| u.len() >= 5 && u[..5].eq_ignore_ascii_case("file:");
            let is_file = is_file_url(&url);
            let cap = if is_file {
                MAX_PENDING_FILES
            } else {
                nsh_core::url_scheme::MAX_PENDING
            };
            let count_same = state
                .pending_urls
                .iter()
                .filter(|existing| is_file_url(existing) == is_file)
                .count();
            if count_same >= cap
                && let Some(pos) = state
                    .pending_urls
                    .iter()
                    .position(|existing| is_file_url(existing) == is_file)
            {
                state.pending_urls.remove(pos);
            }
            state.pending_urls.push(url);
        }
        Ok(())
    }

    /// Sets this app's storage directory for subsequent loads; omitted follows filesDir.
    #[napi]
    pub fn set_storage_directory(&self, path: Option<String>) -> Result<()> {
        self.check()?;
        let path = crate::app::options::directory(path)?;
        self.state
            .try_borrow_mut()
            .map_err(reentry)?
            .config_mut()?
            .storage = path;
        Ok(())
    }

    /// Sets disk cache options for subsequent loads; omitted restores the host's defaults.
    #[napi]
    pub fn set_cache_options(
        &self,
        options: Option<crate::app::options::NshCacheOptions>,
    ) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        let config = state.config_mut()?;
        config.cache = options.unwrap_or_default().resolve(&config.host)?;
        Ok(())
    }

    /// Applies the embedding app's theme overrides (a shadcn/ui `cssVars` theme JSON string,
    /// or `null`/`undefined` to restore the app's own theme), taking effect immediately and
    /// for all subsequent loads on this surface.
    #[napi]
    pub fn set_theme_overrides(&self, json: Option<String>) -> Result<()> {
        self.check()?;
        let tokens = parse_theme_overrides(json)?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        if let Some(runtime) = state.phase.runtime() {
            runtime.set_tokens(tokens.clone())?;
        }
        state.config_mut()?.host_tokens = tokens;
        Ok(())
    }

    /// Registers a font file (TrueType, OpenType, WOFF or WOFF2) the host ships,
    /// so every app this surface loads can name its family in `fontFamily` without
    /// bundling the file. A font registered before a load is in that app's first
    /// frame; one registered while an app runs is used from the next layout.
    /// Registering the same file again does nothing.
    #[napi]
    pub fn register_font(&self, data: napi_ohos::bindgen_prelude::Uint8Array) -> Result<()> {
        self.check()?;
        validate_font(&data)?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        if !nsh_core::keep_font(&mut state.config_mut()?.fonts, &data) {
            return Ok(());
        }
        if let Some(runtime) = state.phase.runtime() {
            runtime.register_font(data.to_vec())?;
        }
        Ok(())
    }

    /// Watches the `<Scroll>` whose `nativeID` is `native_id` on the UI thread,
    /// calling `watcher` with its `NshScrollHandle` when mounted and `null` when
    /// unmounted. Pass `null` or `undefined` to remove the watcher.
    #[napi]
    pub fn watch_scroll(
        &self,
        env: Env,
        native_id: String,
        #[napi(ts_arg_type = "((scroll: NshScrollHandle | null) => void) | null | undefined")]
        watcher: Option<Function<'_, Option<crate::scroll::watch::NshScrollHandle>, ()>>,
    ) -> Result<()> {
        self.check()?;
        let state = self.state.try_borrow().map_err(reentry)?;
        state.scroll_watchers.watch(env, &native_id, watcher)
    }

    /// Forwards per-instance environment observations, including before the first load.
    #[napi]
    pub fn set_environment(&self, changes: NshEnvironment) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        changes.clone().apply(nsh_engine::Environment::default())?;
        if let Some(runtime) = state.phase.runtime() {
            runtime.set_environment(changes.clone())?;
        }
        state.config_mut()?.environment.merge(changes);
        Ok(())
    }

    /// Receives asynchronous load, engine and native mount errors for this instance.
    #[napi]
    pub fn set_error_handler(&self, handler: Function<'_, String, ()>) -> Result<()> {
        self.check()?;
        self.errors.set_handler(handler)
    }

    /// Registers a factory on this instance, before or after a module is loaded.
    #[napi]
    pub fn register_component(
        &self,
        name: String,
        #[napi(ts_arg_type = "(id: number) => object")] factory: FunctionRef<u32, ObjectRef>,
    ) -> Result<()> {
        self.check()?;
        crate::interop::component::check_name(&name)?;
        self.components.register(name, factory)?;
        Ok(())
    }

    /// Removes a factory for future mounts; already mounted widgets keep their owner.
    #[napi]
    pub fn unregister_component(&self, name: String) -> Result<()> {
        self.check()?;
        crate::interop::component::check_name(&name)?;
        self.components.unregister(&name)?;
        Ok(())
    }

    /// Emits to the live component instance identified by its factory handle.
    /// Handles from stopped or replaced engines are rejected.
    #[napi]
    pub fn emit_component_event(
        &self,
        handle: u32,
        name: String,
        #[napi(ts_arg_type = "string | number | boolean | object | null")] data: serde_json::Value,
    ) -> Result<()> {
        self.check()?;
        let context = self.components.context(handle)?;
        context.control.dispatch_event(
            context.node,
            nsh_core::EventKind::NativeEvent,
            nsh_core::EventPayload::Native {
                name: name.into(),
                data,
            },
        );
        Ok(())
    }

    /// Reports a live native component's intrinsic dimensions in vp.
    #[napi]
    pub fn set_component_size(&self, handle: u32, width: f64, height: f64) -> Result<()> {
        self.check()?;
        if [width, height]
            .iter()
            .any(|v| !v.is_finite() || !(0.0..=16384.0).contains(v))
        {
            return Err(Error::from_reason(
                "component size must be finite and between 0 and 16384",
            ));
        }
        let context = self.components.context(handle)?;
        context
            .control
            .set_component_size(context.node, Size::new(width as f32, height as f32).into());
        Ok(())
    }

    /// Permanently releases this view and its engine. Repeated calls are harmless.
    #[napi]
    pub fn dispose(&self) -> Result<()> {
        self.disposed.set(true);
        match self.state.try_borrow_mut() {
            Ok(mut state) => state.close(),
            Err(_) => {
                self.queue
                    .call(Message::Dispose, ThreadsafeFunctionCallMode::NonBlocking);
                Ok(())
            }
        }
    }

    /// Whether the current module's engine is running.
    #[napi(getter)]
    pub fn is_running(&self) -> Result<bool> {
        Ok(!self.disposed.get()
            && self
                .state
                .try_borrow()
                .map_err(reentry)?
                .phase
                .runtime()
                .is_some_and(Runtime::is_running))
    }
    /// Whether this instance has been permanently released.
    #[napi(getter)]
    pub fn is_disposed(&self) -> bool {
        self.disposed.get()
    }
    /// Whether source is being read or waiting for an attached, positive-size slot.
    /// Evaluation starts asynchronously after this becomes false.
    #[napi(getter)]
    pub fn is_loading(&self) -> Result<bool> {
        if self.disposed.get() {
            return Ok(false);
        }
        let state = self.state.try_borrow().map_err(reentry)?;
        Ok(matches!(
            state.phase,
            SurfacePhase::Loading { .. } | SurfacePhase::Staged(_)
        ))
    }
    /// Latest load, engine or native mount error; cleared by a new accepted source.
    #[napi(getter)]
    pub fn last_error(&self) -> String {
        self.errors.last()
    }
}
impl NshSurface {
    /// Loads a Rust root on the same engine, lifecycle and native surface as TSX.
    /// Call from the window's UI thread; assets use this surface's host resources.
    pub fn load_root(&self, env: Env, root: nsh_core::element::Root) -> Result<()> {
        self.check()?;
        let mut state = self.state.try_borrow_mut().map_err(reentry)?;
        #[cfg(feature = "dev")]
        state.disconnect_dev();
        state.next_load()?;
        let assets = state.config()?.assets.clone();
        state.accept_app(env, App::rust(root, assets))
    }

    fn host(&self) -> Result<Arc<crate::app::session::Services>> {
        if self.disposed.get() {
            return Err(Error::from_reason("surface is disposed"));
        }
        let host = self
            .host
            .borrow()
            .as_ref()
            .cloned()
            .ok_or_else(|| Error::from_reason("surface is disposed"))?;
        host.check()?;
        Ok(host)
    }
    fn check(&self) -> Result<()> {
        self.host().map(|_| ())
    }
}
impl Drop for NshSurface {
    fn drop(&mut self) {
        if let Err(error) = self.dispose() {
            log::error!("OHOS surface finalization: {error}");
        }
    }
}
fn native_error(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}
fn reentry(_: impl std::fmt::Display) -> Error {
    Error::from_reason("defer surface mutation until the next host turn")
}
fn cancelled() -> Error {
    Error::from_reason("surface load was cancelled")
}

/// Installs the optional HiLog logger for a development host.
#[napi]
pub fn init_logging() {
    #[cfg(feature = "dev")]
    crate::app::dev::init_logging();
    #[cfg(not(feature = "dev"))]
    {
        struct ReleaseLogger;
        impl log::Log for ReleaseLogger {
            fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
                metadata.level() <= log::Level::Info
            }
            fn log(&self, record: &log::Record<'_>) {
                if !self.enabled(record.metadata()) {
                    return;
                }
                let line = format!("{}: {}", record.target(), record.args());
                match record.level() {
                    log::Level::Error => ohos_hilog_binding::error(line),
                    log::Level::Warn => ohos_hilog_binding::warn(line),
                    log::Level::Info => ohos_hilog_binding::info(line),
                    _ => ohos_hilog_binding::debug(line),
                }
            }
            fn flush(&self) {}
        }
        static LOGGER: ReleaseLogger = ReleaseLogger;
        ohos_hilog_binding::set_global_options(ohos_hilog_binding::LogOptions {
            domain: 0,
            tag: "nsh",
        });
        if log::set_logger(&LOGGER).is_ok() {
            log::set_max_level(log::LevelFilter::Info);
        }
    }
    static PANIC_HOOK: std::sync::Once = std::sync::Once::new();
    PANIC_HOOK.call_once(|| {
        let prev = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "<unknown>".to_owned());
            let msg = info
                .payload()
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                .unwrap_or("<non-string panic>");
            log::error!("OHOS Rust panic at {loc}: {msg}");
            prev(info);
        }));
    });
}
