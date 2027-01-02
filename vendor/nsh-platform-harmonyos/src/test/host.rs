//! One installed test host, with a new dev server and app state for each open.

use super::{
    device::{Device, Forward},
    native::HdcNative,
};
use anyhow::{Context, bail};
use nsh_dev::{
    AppInfo, ClientEvent, DevServer,
    protocol::{
        AccessibilityNode, LayoutNode, PickTarget, SpanStyle, StepOutcome, TestStep, ViewLayout,
        ViewStyle,
    },
};
use nsh_testing::{
    Host, HostOptions, StartHost,
    agent::{Activity, Agent, Native, Pick, RemoteScene, Scene},
};
use std::{
    collections::BTreeMap,
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

const ASK: Duration = Duration::from_secs(10);
const CONNECT: Duration = Duration::from_secs(20);

// The OS picks a free port on the host. HDC needs that same port to be
// available on the device too, which can fail independently.
fn with_device_port<T>(mut open: impl FnMut() -> anyhow::Result<T>) -> anyhow::Result<T> {
    let mut retries = 2;
    loop {
        match open() {
            Err(e) if retries > 0 && e.to_string().contains("[Fail]TCP Port listen failed at ") => {
                retries -= 1;
            }
            result => return result,
        }
    }
}

pub(super) struct Hosts {
    pub(super) device: Arc<Device>,
    pub(super) bundle: Arc<str>,
    pub(super) work: PathBuf,
    pub(super) app: PathBuf,
    pub(super) rust_root: bool,
    pub(super) verbose: bool,
    active: Arc<AtomicBool>,
    built: Mutex<BTreeMap<PathBuf, Arc<Build>>>,
}

impl Hosts {
    pub(super) fn new(
        device: Arc<Device>,
        bundle: String,
        work: PathBuf,
        app: PathBuf,
        rust_root: bool,
        verbose: bool,
    ) -> Arc<Self> {
        Arc::new(Self {
            device,
            bundle: bundle.into(),
            work,
            app,
            rust_root,
            verbose,
            active: Arc::default(),
            built: Mutex::default(),
        })
    }

    pub(super) fn starter(self: &Arc<Self>) -> StartHost {
        let hosts = self.clone();
        Arc::new(move |entry, options| {
            hosts
                .start(entry, options)
                .map(|h| Box::new(h) as Box<dyn Host>)
                .map_err(|e| format!("{e:#}"))
        })
    }

    pub(super) fn finish(&self) -> anyhow::Result<()> {
        // A timed-out JS test can leave open() or a native step in flight.
        // Stop those workers, release any held mouse button, and retire every forward before exit.
        self.device.cancelled.store(true, Ordering::Release);
        self.device.release_held_mouse();
        self.device.stop(&self.bundle);
        self.device.cleanup_forwards()
    }

    fn start(&self, entry: &Path, options: &HostOptions) -> anyhow::Result<DeviceHost> {
        if self
            .active
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            bail!(
                "one HarmonyOS app can be open per device; close the previous app before opening another"
            );
        }
        let slot = Slot(self.active.clone());
        let (server, port, forward) = with_device_port(|| {
            let server = Arc::new(self.serve(entry, options)?);
            let port = server.local_addr().port();
            let forward = Forward::new(self.device.clone(), port)?;
            Ok((server, port, forward))
        })?;
        self.device.stop(&self.bundle);
        let running = Running {
            device: self.device.clone(),
            bundle: self.bundle.clone(),
        };
        self.device.launch(&self.bundle, port)?;
        let deadline = Instant::now() + CONNECT;
        while !server.has_tester() {
            if self.device.cancelled.load(Ordering::Acquire) {
                bail!("test run interrupted");
            }
            if Instant::now() >= deadline {
                bail!(
                    "the HarmonyOS test host did not connect in {} seconds",
                    CONNECT.as_secs()
                );
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let native = HdcNative::new(self.device.clone(), server.clone());
        loop {
            match native.refresh() {
                Ok(()) => break,
                Err(error)
                    if Instant::now() >= deadline
                        || self.device.cancelled.load(Ordering::Acquire) =>
                {
                    bail!("test host geometry: {error}")
                }
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
        if self.device.is_desktop()
            && let Some(size) = options.size
        {
            let current = native.viewport();
            if (current.width.0 - size.width.0).abs() > 2.0
                || (current.height.0 - size.height.0).abs() > 2.0
            {
                native
                    .resize(size.width, size.height)
                    .map_err(anyhow::Error::msg)?;
            }
        }
        let asked = server.clone();
        let cancelled = self.device.cancelled.clone();
        let remote = RemoteScene::new(move |step| {
            if cancelled.load(Ordering::Acquire) {
                return Err("test run interrupted".into());
            }
            asked.step(step, ASK)
        })
        .with_manual_clock(options.environment.clock.is_some());
        let scene = Arc::new(HarmonyScene {
            inner: remote,
            server: server.clone(),
            cancelled: self.device.cancelled.clone(),
        });
        Ok(DeviceHost {
            agent: Agent::new(scene, Box::new(native.clone())),
            native,
            server,
            screenshot: crate::paths::join_all(&self.work, ["artifacts", "last.png"]),
            captured: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            _running: running,
            _forward: forward,
            _slot: slot,
        })
    }

    fn serve(&self, entry: &Path, options: &HostOptions) -> anyhow::Result<DevServer> {
        let trace = options.trace.clone();
        let verbose = self.verbose;
        // nsh build is an external compiler. Ask DevClient to negotiate source,
        // so its QuickJS bytecode version never has to match this runner's.
        let server = DevServer::start(
            "127.0.0.1:0".parse()?,
            "",
            Some(self.app.clone()),
            move |event| match event {
                ClientEvent::Trace { items } => {
                    if let Some(trace) = &trace {
                        trace(items);
                    }
                }
                ClientEvent::Log(log)
                    if verbose || log.level == nsh_dev::protocol::LogLevel::Error =>
                {
                    eprintln!("{}: {}", log.target, log.message);
                }
                _ => {}
            },
        )
        .map_err(anyhow::Error::msg)?;
        server.test_session();
        server.set_test_storage(options.storage.clone());
        server.set_test_trace(options.trace.is_some());
        server.set_test_environment(options.environment.clone());
        if let Some(network) = &options.network {
            server.set_test_network(network.clone());
        }
        let canonical = entry.canonicalize()?;
        let root =
            self.rust_root && (canonical == self.app || canonical == self.app.join("nsh.json"));
        let built = self.build(&canonical, root)?;
        server.serve_files(built.assets.clone());
        if root {
            server.publish_root();
        } else {
            let window = if self.device.is_desktop()
                && let Some(size) = options.size
            {
                Some(apply_test_window_size(built.window.as_deref(), size))
            } else {
                built.window.clone()
            };
            server.publish(
                Vec::new(),
                built.source.clone(),
                built.map.clone(),
                AppInfo {
                    capabilities: built.capabilities.clone(),
                    id: built.id.clone(),
                    url_schemes: built.url_schemes.clone(),
                    window,
                    application: built.application.clone(),
                    extensions: Vec::new(),
                },
                None,
                built.ui_sets.clone(),
            );
        }
        Ok(server)
    }

    fn build(&self, entry: &Path, root: bool) -> anyhow::Result<Arc<Build>> {
        let mut cache = self.built.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(built) = cache.get(entry) {
            return Ok(built.clone());
        }
        let out = self.work.join("bundles").join(cache.len().to_string());
        let mut command = Command::new(crate::nsh());
        command.arg("build").arg(entry).arg("--out").arg(&out);
        if !self.verbose {
            command.stdout(std::process::Stdio::null());
        }
        if !command
            .status()
            .context("building the app with nsh")?
            .success()
        {
            bail!("nsh build failed for {}", entry.display());
        }
        let metadata: serde_json::Value =
            serde_json::from_slice(&std::fs::read(out.join("app.json"))?)?;
        let ui_sets = metadata["uiSets"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_else(|| vec!["nsh/base".into()]);
        let url_schemes = nsh_core::url_scheme::AppLinks::from_json(&metadata)
            .schemes()
            .to_vec();
        let built = Arc::new(Build {
            source: if root {
                String::new()
            } else {
                std::fs::read_to_string(out.join("bundle.js"))?
            },
            map: Build::optional_text(&out.join("bundle.js.map"))?,
            capabilities: Build::optional_text(&out.join("capabilities.json"))?,
            id: metadata["id"].as_str().map(str::to_owned),
            url_schemes,
            window: metadata.get("window").map(ToString::to_string),
            application: metadata.get("application").map(ToString::to_string),
            ui_sets,
            assets: Assets::collect(&out.join("assets"))?,
        });
        cache.insert(entry.to_path_buf(), built.clone());
        Ok(built)
    }
}

struct Build {
    source: String,
    map: Option<String>,
    capabilities: Option<String>,
    id: Option<String>,
    url_schemes: Vec<String>,
    window: Option<String>,
    application: Option<String>,
    ui_sets: Vec<String>,
    assets: Vec<(String, PathBuf)>,
}

struct Assets;
impl Assets {
    fn collect(root: &Path) -> anyhow::Result<Vec<(String, PathBuf)>> {
        let mut files = Vec::new();
        if root.is_dir() {
            Self::walk(root, root, &mut files)?;
        }
        Ok(files)
    }
    fn walk(root: &Path, directory: &Path, out: &mut Vec<(String, PathBuf)>) -> anyhow::Result<()> {
        let mut entries = std::fs::read_dir(directory)?.collect::<Result<Vec<_>, _>>()?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let kind = entry.file_type()?;
            if kind.is_dir() {
                Self::walk(root, &entry.path(), out)?;
            } else if kind.is_file() {
                out.push((
                    artifact_path(entry.path().strip_prefix(root)?)?,
                    entry.path(),
                ));
            }
        }
        Ok(())
    }
}

fn artifact_path(path: &Path) -> anyhow::Result<String> {
    path.components()
        .map(|part| match part {
            Component::Normal(name) => name
                .to_str()
                .map(str::to_owned)
                .context("asset paths must be UTF-8"),
            _ => bail!("asset path must stay inside assets/"),
        })
        .collect::<anyhow::Result<Vec<_>>>()
        .map(|parts| parts.join("/"))
}

impl Build {
    fn optional_text(path: &Path) -> anyhow::Result<Option<String>> {
        match std::fs::read_to_string(path) {
            Ok(text) => Ok(Some(text)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
}

struct Slot(Arc<AtomicBool>);
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}
struct Running {
    device: Arc<Device>,
    bundle: Arc<str>,
}
impl Drop for Running {
    fn drop(&mut self) {
        self.device.release_held_mouse();
        self.device.stop(&self.bundle);
    }
}

struct HarmonyScene {
    inner: RemoteScene,
    server: Arc<DevServer>,
    cancelled: Arc<AtomicBool>,
}

impl HarmonyScene {
    fn ext<T: serde::de::DeserializeOwned>(&self, spec: &str) -> Result<T, String> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err("test run interrupted".into());
        }
        let value = self.server.step(
            TestStep::Press {
                selector: format!("__nsh_test__:scene:{spec}"),
            },
            ASK,
        )?;
        serde_json::from_value(value).map_err(|e| format!("the host answered oddly: {e}"))
    }
}

impl Scene for HarmonyScene {
    fn activity(&self) -> Result<Activity, String> {
        self.inner.activity()
    }
    fn take_errors(&self) -> Result<Vec<String>, String> {
        self.inner.take_errors()
    }
    fn input_value_text(&self, selector: &str) -> Result<Option<String>, String> {
        self.inner.input_value_text(selector)
    }
    fn pick(&self, selector: &str, target: PickTarget) -> Result<Pick, String> {
        self.inner.pick(selector, target)
    }
    fn scroll_ancestors(
        &self,
        id: nsh_core::NodeId,
    ) -> Result<Vec<(nsh_core::NodeId, bool)>, String> {
        self.inner.scroll_ancestors(id)
    }
    fn drag_takers(&self, id: nsh_core::NodeId) -> Result<Vec<nsh_core::NodeId>, String> {
        self.inner.drag_takers(id)
    }
    fn long_press_delay(&self, id: nsh_core::NodeId) -> Result<Option<f32>, String> {
        self.inner.long_press_delay(id)
    }
    fn horizontal(&self, id: nsh_core::NodeId) -> Result<bool, String> {
        self.inner.horizontal(id)
    }
    fn texts(&self, selector: Option<&str>) -> Result<Vec<String>, String> {
        self.inner.texts(selector)
    }
    fn layout_nodes(&self) -> Result<Vec<LayoutNode>, String> {
        self.inner.layout_nodes()
    }
    fn count(&self, selector: &str) -> Result<usize, String> {
        self.inner.count(selector)
    }
    fn matches(&self, selector: &str) -> Result<bool, String> {
        self.inner.matches(selector)
    }
    fn enabled(&self, selector: &str) -> Result<bool, String> {
        self.inner.enabled(selector)
    }
    fn span_style(&self, selector: &str) -> Result<SpanStyle, String> {
        self.inner.span_style(selector)
    }
    fn view_style(&self, selector: &str) -> Result<Option<ViewStyle>, String> {
        self.inner.view_style(selector)
    }
    fn layout(&self, selector: &str) -> Result<Option<ViewLayout>, String> {
        self.inner.layout(selector)
    }
    fn accessibility(&self, selector: Option<&str>) -> Result<Option<AccessibilityNode>, String> {
        self.inner.accessibility(selector)
    }
    fn input_id(&self, selector: &str) -> Result<Option<nsh_core::NodeId>, String> {
        self.inner.input_id(selector)
    }
    fn dialogs(&self) -> Result<Vec<nsh_core::AlertDialogRequest>, String> {
        self.inner.dialogs()
    }
    fn pending_dialog(&self) -> Result<Option<nsh_core::AlertDialogRequest>, String> {
        self.inner.pending_dialog()
    }
    fn answered(&self) -> Result<(), String> {
        self.inner.answered()
    }
    fn picks(&self) -> Result<Vec<nsh_core::picker::Pick>, String> {
        self.inner.picks()
    }
    fn pending_pick(&self) -> Result<Option<nsh_core::picker::Pick>, String> {
        self.inner.pending_pick()
    }
    fn answer_pick(&self, files: Vec<nsh_core::picker::PickedFile>) -> Result<(), String> {
        self.inner.answer_pick(files)
    }
    fn menu(&self) -> Result<Option<Vec<nsh_core::desktop::MenuItem>>, String> {
        self.inner.menu()
    }
    fn menu_closed(&self) -> Result<(), String> {
        self.inner.menu_closed()
    }
    fn clipboard(&self) -> Result<Option<String>, String> {
        self.inner.clipboard()
    }
    fn clipboard_item(&self) -> Result<Option<nsh_dev::protocol::TestClipboardItem>, String> {
        self.inner.clipboard_item()
    }
    fn storage(&self) -> Result<BTreeMap<String, String>, String> {
        self.inner.storage()
    }
    fn set_viewport(
        &self,
        size: nsh_core::geometry::Size<nsh_core::geometry::Points>,
    ) -> Result<(), String> {
        self.inner.set_viewport(size)
    }
    fn set_native_header(&self, native_header: bool) -> Result<(), String> {
        self.ext(&format!("native_header:{native_header}"))
    }
    fn span(&self, id: nsh_core::NodeId) -> Result<Option<(nsh_core::NodeId, u32, u32)>, String> {
        self.inner.span(id)
    }
    fn canvas_node(
        &self,
        selector: &str,
    ) -> Result<
        Option<(
            nsh_core::NodeId,
            nsh_core::geometry::Point<nsh_core::geometry::Points>,
        )>,
        String,
    > {
        self.inner.canvas_node(selector)
    }
    fn match_inside(
        &self,
        selector: &str,
        id: nsh_core::NodeId,
    ) -> Result<Option<nsh_core::NodeId>, String> {
        self.inner.match_inside(selector, id)
    }
    fn move_clock(&self, change: nsh_dev::protocol::ClockChange) -> Result<(), String> {
        self.inner.move_clock(change)
    }
    fn manual_clock(&self) -> bool {
        self.inner.manual_clock()
    }
    fn clock_held(&self) -> bool {
        self.inner.manual_clock() && self.ext::<bool>("clock_held").unwrap_or(false)
    }
    fn send_host_event(&self, name: &str, data: serde_json::Value) -> Result<(), String> {
        self.inner.send_host_event(name, data)
    }
    fn opened_urls(&self) -> Result<Vec<String>, String> {
        self.inner.opened_urls()
    }
    fn window_ids(&self) -> Result<Vec<String>, String> {
        self.ext("window_ids")
    }
    fn window_root(&self, id: &str) -> Result<Option<nsh_core::NodeId>, String> {
        self.ext(&format!("window_root:{id}"))
    }
    fn set_window_size(
        &self,
        root: nsh_core::NodeId,
        size: nsh_core::geometry::Size<nsh_core::geometry::Points>,
    ) -> Result<(), String> {
        self.ext::<serde_json::Value>(&format!(
            "set_window_size:{root},{},{}",
            size.width.0, size.height.0
        ))
        .map(drop)
    }
    fn window_size(
        &self,
        root: nsh_core::NodeId,
    ) -> Option<nsh_core::geometry::Size<nsh_core::geometry::Points>> {
        self.ext::<Option<[f32; 2]>>(&format!("window_size:{root}"))
            .ok()
            .flatten()
            .map(|[w, h]| {
                nsh_core::geometry::Size::new(
                    nsh_core::geometry::Points(w),
                    nsh_core::geometry::Points(h),
                )
            })
    }
    fn window_of(&self, id: nsh_core::NodeId) -> Result<nsh_core::NodeId, String> {
        self.ext(&format!("window_of:{id}"))
    }
    fn beyond_root(&self, id: nsh_core::NodeId) -> Result<bool, String> {
        self.ext(&format!("beyond_root:{id}"))
    }
}

struct DeviceHost {
    agent: Agent,
    native: HdcNative,
    server: Arc<DevServer>,
    screenshot: PathBuf,
    captured: AtomicBool,
    closed: AtomicBool,
    _running: Running,
    _forward: Forward,
    _slot: Slot,
}

impl Host for DeviceHost {
    fn step(&self, step: TestStep, _: Duration) -> Result<serde_json::Value, String> {
        if matches!(step, TestStep::Quit) {
            let result = self.server.step(step, Duration::from_secs(12));
            self.closed.store(result.is_ok(), Ordering::Release);
            return result;
        }
        let is_wait_for = matches!(step, TestStep::WaitFor { .. });
        let is_press = matches!(step, TestStep::Press { .. });
        if is_press {
            self.native.begin_press_step();
        }
        let step_start = Instant::now();
        let result = self.agent.take(step);
        if is_press {
            self.native.finish_press_step();
        }
        if is_wait_for {
            let elapsed = step_start.elapsed();
            if elapsed < Duration::from_secs(1) {
                self.native.did_settle(elapsed);
            }
        }
        if let Some(error) = self.native.take_error() {
            self.capture();
            return Err(error);
        }
        match result {
            StepOutcome::Done { value } => Ok(value),
            StepOutcome::Failed { message } => {
                self.capture();
                Err(message)
            }
        }
    }
}

impl DeviceHost {
    fn capture(&self) {
        if !self.captured.load(Ordering::Acquire)
            && let Ok(bytes) = self.native.screenshot()
            && std::fs::write(&self.screenshot, bytes).is_ok()
        {
            self.captured.store(true, Ordering::Release);
        }
    }
}

impl Drop for DeviceHost {
    fn drop(&mut self) {
        if !self.closed.load(Ordering::Acquire) {
            let _ = self.server.step(TestStep::Quit, Duration::from_secs(12));
        }
    }
}

fn apply_test_window_size(
    existing: Option<&str>,
    size: nsh_core::geometry::Size<nsh_core::geometry::Points>,
) -> String {
    let mut map = existing
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    map.insert(
        "defaultSize".into(),
        serde_json::json!({
            "width": size.width.0,
            "height": size.height.0,
        }),
    );
    map.entry("defaultPosition".to_owned())
        .or_insert_with(|| serde_json::Value::String("center".into()));
    serde_json::Value::Object(map).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_core::geometry::{Points, Size};

    #[test]
    fn device_port_conflicts_retry_only_the_failed_mapping() {
        let mut tries = 0;
        let mut open = || {
            tries += 1;
            if tries == 2 {
                return Ok(tries);
            }
            bail!("hdc failed: [Fail]TCP Port listen failed at 56350")
        };
        assert_eq!(with_device_port(&mut open).unwrap(), 2);
        assert!(with_device_port(open).is_err());
        assert_eq!(tries, 5);

        let mut attempts = 0;
        let result = with_device_port(|| -> anyhow::Result<()> {
            attempts += 1;
            bail!("test run interrupted")
        });
        assert!(result.is_err());
        assert_eq!(attempts, 1);
    }

    #[test]
    fn test_window_size_merges_into_existing_window_json() {
        let merged = apply_test_window_size(
            Some(r#"{"title":"Gallery","titleBar":{"style":"hidden","height":44}}"#),
            Size::new(Points(1100.0), Points(760.0)),
        );
        let parsed: serde_json::Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(parsed["title"], "Gallery");
        assert_eq!(parsed["titleBar"]["style"], "hidden");
        assert_eq!(parsed["defaultSize"]["width"], 1100.0);
        assert_eq!(parsed["defaultSize"]["height"], 760.0);
        assert_eq!(parsed["defaultPosition"], "center");

        let bare = apply_test_window_size(None, Size::new(Points(844.0), Points(390.0)));
        let parsed: serde_json::Value = serde_json::from_str(&bare).unwrap();
        assert_eq!(parsed["defaultSize"]["width"], 844.0);
        assert_eq!(parsed["defaultSize"]["height"], 390.0);
    }
}
