//! Host-side Android Emulator discovery, lifecycle, streaming, and input via `android-emulator`.
//!
//! Frames come from `EmulatorController/streamScreenshot`, upload to a GPU surface via
//! [`BgraFrameUploader`], and encode with DeskFleet's host hardware encoder.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Weak};
use std::time::{Duration, Instant};

use android_emulator::proto::{
    ImageFormat, KeyboardEvent, ParameterValue, PhysicalModelValue, image_format, keyboard_event,
    physical_model_value,
};
use android_emulator::{Emulator, EmulatorClient, EmulatorConfig, EmulatorError};
use deskfleet_capture::{BgraFrameUploader, CaptureError, Frame};
use deskfleet_encoder::{Codec, Encoder, EncoderConfig, EncoderError, H264Profile};
use parking_lot::Mutex;
use tokio::sync::OnceCell;

use crate::media::{
    DesktopConfig, MediaError, Packet, budget::CaptureBudget, pipeline::CaptureBatch,
};
use crate::rtc::BitrateController;

mod input;
pub(crate) use input::EmulatorInput;

const MAX_GRPC_FRAME_BYTES: usize = 32 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct AndroidEmulatorInfo {
    pub id: String,
    pub name: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub serial: Option<String>,
    pub grpc_port: Option<u16>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub codecs: Vec<String>,
}

/// Tracks DeskFleet-spawned emulator handles together with the shutdown
/// generation under one lock so `start_once` cannot commit a process after
/// [`stop_all_emulators`] has begun draining.
struct SpawnedRegistry<T> {
    generation: u64,
    emulators: HashMap<String, T>,
}

impl<T> Default for SpawnedRegistry<T> {
    fn default() -> Self {
        Self {
            generation: 0,
            emulators: HashMap::new(),
        }
    }
}

impl<T> SpawnedRegistry<T> {
    fn generation(&self) -> u64 {
        self.generation
    }

    fn insert_if_current(&mut self, start_gen: u64, key: String, value: T) -> Result<Option<T>, T> {
        if self.generation != start_gen {
            return Err(value);
        }
        Ok(self.emulators.insert(key, value))
    }

    fn take_matching(&mut self, id: &str, matches: impl Fn(&T) -> bool) -> Option<(String, T)> {
        if let Some(emu) = self.emulators.remove(id) {
            return Some((id.to_owned(), emu));
        }
        let matched_key = self
            .emulators
            .iter()
            .find(|(_, emu)| matches(emu))
            .map(|(k, _)| k.clone());
        matched_key.and_then(|key| self.emulators.remove(&key).map(|emu| (key, emu)))
    }

    fn drain_for_shutdown(&mut self) -> Vec<(String, T)> {
        self.generation = self.generation.wrapping_add(1);
        self.emulators.drain().collect()
    }
}

/// Keeps DeskFleet-spawned emulator handles alive until explicitly stopped or
/// [`stop_all_emulators`] runs on daemon shutdown.
static SPAWNED: LazyLock<Mutex<SpawnedRegistry<Emulator>>> =
    LazyLock::new(|| Mutex::new(SpawnedRegistry::default()));
type Startup = OnceCell<Result<AndroidEmulatorInfo, String>>;
static STARTING: LazyLock<Mutex<HashMap<String, Weak<Startup>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ROTATION_STEP: LazyLock<Mutex<HashMap<String, u8>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
pub(super) static LIVE_ORIENTATION: LazyLock<LiveOrientationTracker> =
    LazyLock::new(LiveOrientationTracker::default);

#[derive(Debug, Default)]
struct LiveOrientationEntry {
    active_captures: usize,
    landscape: Option<bool>,
}

/// Ref-counted live orientation state scoped to active [`EmulatorCapture`] sessions.
#[derive(Default)]
pub(super) struct LiveOrientationTracker {
    entries: Mutex<HashMap<String, LiveOrientationEntry>>,
}

impl LiveOrientationTracker {
    pub(super) fn acquire(&'static self, emulator_id: String) -> LiveOrientationLease {
        let mut entries = self.entries.lock();
        entries
            .entry(emulator_id.clone())
            .or_default()
            .active_captures += 1;
        LiveOrientationLease {
            tracker: self,
            emulator_id,
        }
    }

    pub(super) fn set_landscape(&self, emulator_id: &str, landscape: bool) {
        let mut entries = self.entries.lock();
        if let Some(entry) = entries.get_mut(emulator_id)
            && entry.active_captures > 0
        {
            entry.landscape = Some(landscape);
        }
    }

    pub(super) fn is_landscape(&self, emulator_id: &str) -> Option<bool> {
        self.entries
            .lock()
            .get(emulator_id)
            .and_then(|entry| entry.landscape)
    }

    fn release(&self, emulator_id: &str) {
        let mut entries = self.entries.lock();
        if let Some(entry) = entries.get_mut(emulator_id) {
            entry.active_captures = entry.active_captures.saturating_sub(1);
            if entry.active_captures == 0 {
                entries.remove(emulator_id);
            }
        }
    }
}

pub(super) struct LiveOrientationLease {
    tracker: &'static LiveOrientationTracker,
    emulator_id: String,
}

impl Drop for LiveOrientationLease {
    fn drop(&mut self) {
        self.tracker.release(&self.emulator_id);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SdkErrorKind {
    SdkNotFound,
    EmulatorToolNotFound,
    AdbUnavailable,
    DiscoveryFailed,
}

fn classify_emulator_error(err: &EmulatorError) -> Option<(SdkErrorKind, String)> {
    match err {
        EmulatorError::NoAvdsFound => None,
        EmulatorError::AndroidHomeNotFound => Some((
            SdkErrorKind::SdkNotFound,
            "Android SDK not found. Install the Android SDK and emulator package or set ANDROID_HOME."
                .to_owned(),
        )),
        EmulatorError::EmulatorToolNotFound(path) => Some((
            SdkErrorKind::EmulatorToolNotFound,
            format!(
                "Android Emulator binary not found at '{path}'. Install the Android SDK Emulator package or check ANDROID_HOME."
            ),
        )),
        EmulatorError::AdbError(msg) => Some((
            SdkErrorKind::AdbUnavailable,
            format!(
                "Android ADB is unavailable: {msg}. Install Android SDK Platform-Tools or check ANDROID_HOME."
            ),
        )),
        EmulatorError::IoError(io_err) => Some((
            SdkErrorKind::AdbUnavailable,
            format!(
                "Android SDK tool error: {io_err}. Verify ANDROID_HOME and platform-tools/emulator installation."
            ),
        )),
        other => Some((
            SdkErrorKind::DiscoveryFailed,
            format!("Android Emulator discovery failed: {other}"),
        )),
    }
}

fn resolve_discovery_results<T>(
    avds: Result<Vec<String>, EmulatorError>,
    running: Result<Vec<T>, EmulatorError>,
) -> Result<(Vec<String>, Vec<T>), String> {
    let (installed, avd_err) = match avds {
        Ok(list) => (list, None),
        Err(err) => (Vec::new(), classify_emulator_error(&err)),
    };
    let (running, running_err) = match running {
        Ok(list) => (list, None),
        Err(err) => (Vec::new(), classify_emulator_error(&err)),
    };

    if installed.is_empty() && running.is_empty() {
        if let Some((_, msg)) = avd_err {
            return Err(msg);
        }
        if let Some((_, msg)) = running_err {
            return Err(msg);
        }
    } else {
        if let Some((kind, msg)) = avd_err {
            tracing::warn!(?kind, %msg, "Android AVD listing failed; returning running emulators");
        }
        if let Some((kind, msg)) = running_err {
            tracing::warn!(?kind, %msg, "Android running emulator listing failed; returning installed AVDs");
        }
    }

    Ok((installed, running))
}

#[cfg(target_os = "linux")]
fn linux_kvm_diagnostic() -> Option<String> {
    std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/kvm")
        .err()
        .map(|err| {
            format!(
                "Linux KVM acceleration is unavailable (/dev/kvm: {err}). Enable virtualization and grant read/write access to /dev/kvm."
            )
        })
}

fn format_start_failure(avd_id: &str, reason: &str, kvm_hint: Option<&str>) -> String {
    match kvm_hint {
        Some(hint) => format!("failed to start Android Emulator '{avd_id}': {reason} ({hint})"),
        None => format!("failed to start Android Emulator '{avd_id}': {reason}"),
    }
}

fn emu_id(emu: &Emulator) -> String {
    emu.avd_id()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| emu.serial())
        .to_owned()
}

fn emu_pid(emu: &Emulator) -> Option<u32> {
    emu.discovery_path()
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix("pid_"))
        .and_then(|n| n.strip_suffix(".ini"))
        .and_then(|s| s.parse().ok())
}

fn host_codecs() -> Vec<String> {
    deskfleet_encoder::supported_codecs_for_host()
        .unwrap_or_default()
        .into_iter()
        .map(|c| c.as_str().to_owned())
        .collect()
}

async fn connect_by_id(id: &str) -> Result<(String, EmulatorClient), String> {
    let running = android_emulator::list_emulators()
        .await
        .map_err(|e| e.to_string())?;
    let found = running
        .into_iter()
        .find(|e| e.avd_id() == Some(id) || e.serial() == id)
        .ok_or_else(|| format!("Android Emulator '{id}' is not running"))?;
    let resolved_id = emu_id(&found);
    let client = found
        .connect(Some(CONNECT_TIMEOUT), true)
        .await
        .map_err(|e| format!("failed to connect to emulator '{resolved_id}': {e}"))?;
    Ok((resolved_id, client))
}

/// Enumerate running Android Emulators merged with installed (stopped) AVDs.
///
/// # Errors
/// Returns an actionable diagnostic if the Android SDK, emulator binary, or ADB
/// tools are missing or misconfigured and no emulators/AVDs could be discovered.
pub async fn list_emulators() -> Result<Vec<AndroidEmulatorInfo>, String> {
    let codecs = tokio::task::spawn_blocking(host_codecs)
        .await
        .map_err(|e| e.to_string())?;
    let (avds_res, running_res) = tokio::join!(
        android_emulator::list_avds(),
        android_emulator::list_emulators()
    );
    let (installed, running) = resolve_discovery_results(avds_res, running_res)?;

    let mut by_id: BTreeMap<String, AndroidEmulatorInfo> = BTreeMap::new();
    for avd in installed {
        by_id.insert(
            avd.clone(),
            AndroidEmulatorInfo {
                name: avd.replace('_', " "),
                id: avd,
                running: false,
                pid: None,
                serial: None,
                grpc_port: None,
                width: None,
                height: None,
                codecs: codecs.clone(),
            },
        );
    }

    for emu in running {
        let id = emu_id(&emu);
        let name = emu
            .avd_name()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| id.replace('_', " "));
        let (mut width, mut height) = (None, None);
        if let Ok(mut client) = emu.connect(Some(Duration::from_secs(3)), true).await
            && let Ok(resp) = client.protocol_mut().get_display_configurations(()).await
            && let Some(d) = resp
                .into_inner()
                .displays
                .into_iter()
                .find(|d| d.display == 0)
            && d.width > 0
            && d.height > 0
        {
            (width, height) = (Some(d.width), Some(d.height));
        }
        by_id.insert(
            id.clone(),
            AndroidEmulatorInfo {
                id,
                name,
                running: true,
                pid: emu_pid(&emu),
                serial: Some(emu.serial().to_owned()),
                grpc_port: Some(emu.grpc_port()),
                width,
                height,
                codecs: codecs.clone(),
            },
        );
    }

    let mut result: Vec<_> = by_id.into_values().collect();
    result.sort_by(|a, b| b.running.cmp(&a.running).then_with(|| a.name.cmp(&b.name)));
    Ok(result)
}

/// Keep a result alive only for callers sharing this startup. A follower can
/// first poll after completion, and cancellation lets another caller take over.
fn startup_for(avd_id: &str) -> Arc<Startup> {
    let mut starting = STARTING.lock();
    if let Some(pending) = starting.get(avd_id).and_then(Weak::upgrade) {
        return pending;
    }
    starting.retain(|_, pending| pending.strong_count() > 0);
    let pending = Arc::new(Startup::new());
    starting.insert(avd_id.to_owned(), Arc::downgrade(&pending));
    pending
}

/// Start an installed AVD headless (`-no-window`) and wait until its gRPC endpoint is ready.
pub async fn start_emulator(avd_id: String) -> Result<AndroidEmulatorInfo, String> {
    let avd_id = avd_id.trim().to_owned();
    if avd_id.is_empty()
        || !avd_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err("invalid Android AVD identifier".to_owned());
    }
    startup_for(&avd_id)
        .get_or_init(|| start_once(avd_id))
        .await
        .clone()
}

async fn shutdown_spawned_emulator(id: &str, emu: Emulator) {
    if let Ok(mut client) = emu.connect(Some(Duration::from_secs(2)), true).await
        && let Err(err) = client.shutdown(Some(Duration::from_secs(5))).await
    {
        tracing::debug!(emulator_id = %id, %err, "graceful Android Emulator gRPC shutdown failed; falling back to kill");
    }
    if let Err(err) = emu.kill().await {
        tracing::debug!(emulator_id = %id, %err, "Android Emulator process kill completed with non-fatal status");
    }
}

fn take_spawned(id: &str) -> Option<(String, Emulator)> {
    SPAWNED
        .lock()
        .take_matching(id, |emu| emu.avd_id() == Some(id) || emu.serial() == id)
}

async fn start_once(avd_id: String) -> Result<AndroidEmulatorInfo, String> {
    let start_gen = SPAWNED.lock().generation();
    if let Some(info) = list_emulators()
        .await?
        .into_iter()
        .find(|e| e.id == avd_id && e.running)
    {
        return Ok(info);
    }

    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    let mut cfg = EmulatorConfig::new(&avd_id)
        .with_window(false)
        .with_boot_animation(false);
    #[cfg(target_os = "linux")]
    if !std::path::Path::new("/dev/dri").exists() {
        cfg = cfg.with_extra_args(vec!["-gpu".into(), "swiftshader_indirect".into()]);
    }
    let emu = cfg.spawn().await.map_err(|e| {
        #[cfg(target_os = "linux")]
        let kvm_hint = linux_kvm_diagnostic();
        #[cfg(not(target_os = "linux"))]
        let kvm_hint: Option<String> = None;
        format_start_failure(&avd_id, &e.to_string(), kvm_hint.as_deref())
    })?;
    if let Err(e) = emu.connect(Some(Duration::from_secs(45)), true).await {
        let _ = emu.kill().await;
        #[cfg(target_os = "linux")]
        let kvm_hint = linux_kvm_diagnostic();
        #[cfg(not(target_os = "linux"))]
        let kvm_hint: Option<String> = None;
        return Err(format_start_failure(
            &avd_id,
            &format!("gRPC did not become ready: {e}"),
            kvm_hint.as_deref(),
        ));
    }
    let commit = SPAWNED
        .lock()
        .insert_if_current(start_gen, avd_id.clone(), emu);
    match commit {
        Ok(Some(replaced)) => {
            shutdown_spawned_emulator(&avd_id, replaced).await;
        }
        Ok(None) => {}
        Err(emu) => {
            shutdown_spawned_emulator(&avd_id, emu).await;
            return Err(format!(
                "daemon is shutting down; cancelled Android Emulator '{avd_id}' startup"
            ));
        }
    }

    list_emulators()
        .await?
        .into_iter()
        .find(|e| e.id == avd_id)
        .ok_or_else(|| format!("emulator '{avd_id}' started but was not found"))
}

/// Gracefully shut down a running Android Emulator via gRPC, then ensure any
/// DeskFleet-spawned process group/job is terminated.
pub async fn stop_emulator(id: String) -> Result<(), String> {
    let connect_result = connect_by_id(&id).await;
    match connect_result {
        Ok((resolved_id, mut client)) => {
            let shutdown_res = client
                .shutdown(Some(Duration::from_secs(10)))
                .await
                .map_err(|e| format!("failed to stop emulator '{resolved_id}': {e}"));
            let spawned = take_spawned(&resolved_id).or_else(|| take_spawned(&id));
            ROTATION_STEP.lock().remove(&resolved_id);
            match (shutdown_res, spawned) {
                (Ok(()), Some((key, emu))) => {
                    ROTATION_STEP.lock().remove(&key);
                    if let Err(err) = emu.kill().await {
                        tracing::debug!(emulator_id = %key, %err, "post-shutdown emulator kill returned non-fatal status");
                    }
                    Ok(())
                }
                (Ok(()), None) => Ok(()),
                (Err(shutdown_err), Some((key, emu))) => {
                    ROTATION_STEP.lock().remove(&key);
                    emu.kill().await.map_err(|kill_err| {
                        format!("{shutdown_err}; process kill also failed ({kill_err})")
                    })
                }
                (Err(shutdown_err), None) => Err(shutdown_err),
            }
        }
        Err(err) => {
            if let Some((key, emu)) = take_spawned(&id) {
                ROTATION_STEP.lock().remove(&key);
                emu.kill().await.map_err(|kill_err| {
                    format!(
                        "failed to stop emulator '{key}': gRPC connect failed ({err}) and process kill failed ({kill_err})"
                    )
                })
            } else {
                Err(err)
            }
        }
    }
}

/// Stop every DeskFleet-spawned Android Emulator process cleanly on daemon shutdown.
///
/// Returns the number of spawned emulators that were stopped.
pub async fn stop_all_emulators() -> usize {
    let spawned = SPAWNED.lock().drain_for_shutdown();
    if spawned.is_empty() {
        return 0;
    }
    let count = spawned.len();
    {
        let mut rotation = ROTATION_STEP.lock();
        for (id, _) in &spawned {
            rotation.remove(id);
        }
    }
    let mut tasks = tokio::task::JoinSet::new();
    for (id, emu) in spawned {
        tasks.spawn(async move {
            shutdown_spawned_emulator(&id, emu).await;
        });
    }
    while let Some(res) = tasks.join_next().await {
        if let Err(err) = res {
            tracing::warn!(%err, "Android Emulator shutdown task failed");
        }
    }
    count
}

/// Trigger a navigation/hardware action (`back`, `home`, `recents`, `power`, `rotate`).
pub async fn send_emulator_action(id: String, action: String) -> Result<(), String> {
    let (resolved_id, mut client) = connect_by_id(&id).await?;
    if action == "rotate" {
        let current = client
            .protocol_mut()
            .get_screenshot(ImageFormat {
                format: image_format::ImgFormat::Png as i32,
                width: 1,
                height: 1,
                ..Default::default()
            })
            .await
            .ok()
            .and_then(|r| r.into_inner().format)
            .and_then(|f| f.rotation)
            .map(|r| r.rotation as u8)
            .unwrap_or_else(|| *ROTATION_STEP.lock().get(&resolved_id).unwrap_or(&0));
        let next = (current + 1) % 4;
        ROTATION_STEP.lock().insert(resolved_id, next);
        let z = match next {
            1 => -90.0,
            2 => 180.0,
            3 => 90.0,
            _ => 0.0,
        };
        client
            .protocol_mut()
            .set_physical_model(PhysicalModelValue {
                target: physical_model_value::PhysicalType::Rotation as i32,
                value: Some(ParameterValue {
                    data: vec![0.0, 0.0, z],
                }),
                ..Default::default()
            })
            .await
            .map_err(|e| format!("emulator rotate failed: {e}"))?;
        return Ok(());
    }
    let key = match action.as_str() {
        "back" => "GoBack",
        "home" => "GoHome",
        "recents" => "AppSwitch",
        "power" => "Power",
        _ => return Err(format!("unknown emulator action '{action}'")),
    };
    client
        .protocol_mut()
        .send_key(KeyboardEvent {
            event_type: keyboard_event::KeyEventType::Keypress as i32,
            key: key.to_owned(),
            ..Default::default()
        })
        .await
        .map_err(|e| format!("emulator action '{action}' failed: {e}"))?;
    Ok(())
}

type RawRgbaFrame = (u32, u32, Vec<u8>, u64);

struct FrameSlot {
    latest: Mutex<Option<RawRgbaFrame>>,
    error: Mutex<Option<String>>,
    closed: AtomicBool,
}

pub(crate) struct EmulatorCapture {
    slot: Arc<FrameSlot>,
    stop_flag: Arc<AtomicBool>,
    task: Option<tokio::task::JoinHandle<()>>,
    orientation_lease: Option<LiveOrientationLease>,
    uploader: BgraFrameUploader,
    encoder: Option<Encoder>,
    retained: Option<Frame>,
    dims: (u32, u32),
    codec: Codec,
    fps: f64,
    bitrate: BitrateController,
    pending_keyframe: bool,
    last_ts_ns: u64,
    origin: Instant,
}

impl EmulatorCapture {
    pub(crate) fn open(
        emulator_id: &str,
        config: DesktopConfig,
        codec: Codec,
        audio: bool,
        runtime: tokio::runtime::Handle,
    ) -> Result<Self, MediaError> {
        if audio {
            return Err(MediaError::InvalidConfig(
                "Android Emulator audio streaming is not enabled",
            ));
        }
        let (resolved_id, client) = runtime
            .block_on(connect_by_id(emulator_id))
            .map_err(CaptureError::Platform)?;
        let mut proto = client
            .protocol()
            .clone()
            .max_decoding_message_size(MAX_GRPC_FRAME_BYTES);
        let mut stream = runtime
            .block_on(proto.stream_screenshot(ImageFormat {
                format: image_format::ImgFormat::Rgba8888 as i32,
                width: config.max_width.unwrap_or(0),
                height: config.max_height.unwrap_or(0),
                ..Default::default()
            }))
            .map_err(|e| CaptureError::Platform(format!("emulator streamScreenshot failed: {e}")))?
            .into_inner();

        let uploader = BgraFrameUploader::new()?;
        let orientation_lease = LIVE_ORIENTATION.acquire(resolved_id.clone());
        let slot = Arc::new(FrameSlot {
            latest: Mutex::new(None),
            error: Mutex::new(None),
            closed: AtomicBool::new(false),
        });
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (slot_bg, stop_bg, key) = (Arc::clone(&slot), Arc::clone(&stop_flag), resolved_id);

        let task = runtime.spawn(async move {
            let start = Instant::now();
            while !stop_bg.load(Ordering::Acquire) {
                match stream.message().await {
                    Ok(Some(img)) => {
                        let (w, h) = img
                            .format
                            .as_ref()
                            .map(|f| (f.width, f.height))
                            .unwrap_or((0, 0));
                        if w >= 2 && h >= 2 && img.image.len() == (w as usize) * (h as usize) * 4 {
                            LIVE_ORIENTATION.set_landscape(&key, w > h);
                            let ts = if img.timestamp_us > 0 {
                                img.timestamp_us.saturating_mul(1_000)
                            } else {
                                u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX)
                            };
                            *slot_bg.latest.lock() = Some((w, h, img.image, ts));
                        }
                    }
                    Ok(None) => {
                        *slot_bg.error.lock() = Some("Android Emulator stream ended".into());
                        slot_bg.closed.store(true, Ordering::Release);
                        break;
                    }
                    Err(status) => {
                        *slot_bg.error.lock() =
                            Some(format!("Android Emulator stream failed: {status}"));
                        slot_bg.closed.store(true, Ordering::Release);
                        break;
                    }
                }
            }
        });

        let fps = config.fps.clamp(1.0, 60.0);
        let ceiling = config.bitrate_ceiling();
        let budget = CaptureBudget::initial(false, codec == Codec::PyroWave);
        Ok(Self {
            slot,
            stop_flag,
            task: Some(task),
            orientation_lease: Some(orientation_lease),
            uploader,
            encoder: None,
            retained: None,
            dims: (0, 0),
            codec,
            fps,
            bitrate: BitrateController::with_initial(ceiling, budget.video_bps),
            pending_keyframe: true,
            last_ts_ns: 0,
            origin: Instant::now(),
        })
    }

    pub(crate) fn apply_budget(&mut self, budget: CaptureBudget) -> Result<(), MediaError> {
        let Some(target) = self.bitrate.observe_estimate(f64::from(budget.video_bps)) else {
            return Ok(());
        };
        let Some(enc) = self.encoder.as_mut() else {
            return Ok(());
        };
        match enc.set_bitrate(target, self.bitrate.ceiling_bps()) {
            Ok(()) => Ok(()),
            Err(EncoderError::Unsupported(_)) => {
                self.bitrate.disable_live_adaptation();
                (self.encoder, self.dims, self.pending_keyframe) = (None, (0, 0), true);
                Ok(())
            }
            Err(e) => Err(MediaError::VideoEncoder(e)),
        }
    }

    pub(crate) fn poll(
        &mut self,
        keyframe: bool,
        video_paused: bool,
    ) -> Result<CaptureBatch, MediaError> {
        if self.slot.closed.load(Ordering::Acquire) {
            let msg = self
                .slot
                .error
                .lock()
                .clone()
                .unwrap_or_else(|| "Android Emulator stream closed".into());
            return Err(CaptureError::Platform(msg).into());
        }
        self.pending_keyframe |= keyframe;
        let mut packets = Vec::new();
        if !video_paused {
            let next_raw = self.slot.latest.lock().take();
            if let Some((w, h, rgba, ts)) = next_raw {
                let (ew, eh, bgra) = rgba_to_even_bgra(w, h, rgba);
                let ts = self.next_ts(ts);
                let frame = self.uploader.upload(ew, eh, ts, bgra)?;
                self.encode_frame(frame, &mut packets)?;
            } else if self.pending_keyframe
                && let Some(mut frame) = self.retained.take()
            {
                frame.timestamp_ns = self.next_ts(0);
                self.encode_frame(frame, &mut packets)?;
            }
        }
        if let Some(enc) = self.encoder.as_mut() {
            let dur = Duration::from_secs_f64(1.0 / self.fps);
            for pkt in enc.poll_output().map_err(MediaError::VideoEncoder)? {
                packets.push(Packet::Video(
                    pkt.data.into(),
                    dur,
                    pkt.timestamp_ns,
                    pkt.is_keyframe,
                ));
            }
        }
        if packets.is_empty() {
            std::thread::sleep(Duration::from_millis(8));
        }
        Ok(CaptureBatch {
            packets,
            encoder_started: self.encoder.is_some(),
        })
    }

    fn next_ts(&mut self, suggested: u64) -> u64 {
        let elapsed = u64::try_from(self.origin.elapsed().as_nanos()).unwrap_or(u64::MAX);
        self.last_ts_ns = if suggested > self.last_ts_ns {
            suggested
        } else {
            elapsed.max(self.last_ts_ns.saturating_add(1_000_000))
        };
        self.last_ts_ns
    }

    fn encode_frame(&mut self, frame: Frame, packets: &mut Vec<Packet>) -> Result<(), MediaError> {
        let dims = (frame.width, frame.height);
        if self.dims != dims || self.encoder.is_none() {
            self.encoder = Some(
                Encoder::new(&EncoderConfig {
                    width: dims.0,
                    height: dims.1,
                    fps: self.fps,
                    codec: self.codec,
                    bitrate_bps: self.bitrate.encoder_open_bitrate_bps(),
                    max_bitrate_bps: self.bitrate.ceiling_bps(),
                    h264_profile: H264Profile::ConstrainedBaseline,
                    ..EncoderConfig::default()
                })
                .map_err(MediaError::VideoEncoder)?,
            );
            (self.dims, self.pending_keyframe) = (dims, true);
        }
        let enc = self.encoder.as_mut().expect("encoder initialized");
        if std::mem::take(&mut self.pending_keyframe) {
            enc.request_keyframe();
        }
        let dur = Duration::from_secs_f64(1.0 / self.fps);
        for pkt in enc.encode(&frame).map_err(MediaError::VideoEncoder)? {
            packets.push(Packet::Video(
                pkt.data.into(),
                dur,
                pkt.timestamp_ns,
                pkt.is_keyframe,
            ));
        }
        self.retained = Some(frame);
        Ok(())
    }

    pub(crate) fn stop(mut self) -> Result<(), MediaError> {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(task) = self.task.take() {
            task.abort();
        }
        (self.encoder, self.retained) = (None, None);
        self.orientation_lease.take();
        Ok(())
    }
}

impl Drop for EmulatorCapture {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(task) = self.task.take() {
            task.abort();
        }
        self.orientation_lease.take();
    }
}

fn rgba_to_even_bgra(width: u32, height: u32, mut rgba: Vec<u8>) -> (u32, u32, Vec<u8>) {
    let (ew, eh) = ((width & !1).max(2), (height & !1).max(2));
    if (ew, eh) == (width, height) {
        rgba.as_chunks_mut::<4>()
            .0
            .iter_mut()
            .for_each(|px| px.swap(0, 2));
        return (ew, eh, rgba);
    }
    let (src_s, dst_s) = ((width as usize) * 4, (ew as usize) * 4);
    let mut out = vec![0u8; dst_s * (eh as usize)];
    for y in 0..eh as usize {
        for (s, d) in rgba[y * src_s..y * src_s + dst_s]
            .as_chunks::<4>()
            .0
            .iter()
            .zip(
                out[y * dst_s..(y + 1) * dst_s]
                    .as_chunks_mut::<4>()
                    .0
                    .iter_mut(),
            )
        {
            *d = [s[2], s[1], s[0], s[3]];
        }
    }
    (ew, eh, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_capture(emulator_id: &str) -> EmulatorCapture {
        let budget = CaptureBudget::initial(false, false);
        EmulatorCapture {
            slot: Arc::new(FrameSlot {
                latest: Mutex::new(None),
                error: Mutex::new(None),
                closed: AtomicBool::new(false),
            }),
            stop_flag: Arc::new(AtomicBool::new(false)),
            task: None,
            orientation_lease: Some(LIVE_ORIENTATION.acquire(emulator_id.to_owned())),
            uploader: BgraFrameUploader::new().expect("test uploader"),
            encoder: None,
            retained: None,
            dims: (0, 0),
            codec: Codec::H264,
            fps: 30.0,
            bitrate: BitrateController::with_initial(2_000_000, budget.video_bps),
            pending_keyframe: true,
            last_ts_ns: 0,
            origin: Instant::now(),
        }
    }

    #[test]
    fn spawned_registry_rejects_commit_after_shutdown_generation_advances() {
        let mut registry: SpawnedRegistry<&str> = SpawnedRegistry::default();
        let start_gen = registry.generation();

        assert!(registry.drain_for_shutdown().is_empty());
        assert_eq!(registry.generation(), start_gen + 1);

        let err = registry
            .insert_if_current(start_gen, "Pixel_API35".into(), "handle-1")
            .expect_err("commit after shutdown must return handle for cleanup");
        assert_eq!(err, "handle-1");
        assert!(registry.drain_for_shutdown().is_empty());
    }

    #[test]
    fn spawned_registry_drains_committed_emulators_on_shutdown() {
        let mut registry: SpawnedRegistry<&str> = SpawnedRegistry::default();
        let start_gen = registry.generation();

        assert_eq!(
            registry.insert_if_current(start_gen, "Pixel_API35".into(), "handle-1"),
            Ok(None)
        );
        let drained = registry.drain_for_shutdown();
        assert_eq!(drained, vec![("Pixel_API35".to_owned(), "handle-1")]);
        assert!(registry.drain_for_shutdown().is_empty());
    }

    #[test]
    fn format_start_failure_includes_kvm_hint_only_when_present() {
        let plain = format_start_failure("Pixel_API35", "spawn failed", None);
        assert_eq!(
            plain,
            "failed to start Android Emulator 'Pixel_API35': spawn failed"
        );

        let with_kvm = format_start_failure(
            "Pixel_API35",
            "spawn failed",
            Some("Linux KVM acceleration is unavailable (/dev/kvm: Permission denied)"),
        );
        assert!(with_kvm.contains("/dev/kvm"));
        assert!(with_kvm.contains("spawn failed"));
    }

    #[test]
    fn resolve_discovery_surfaces_sdk_errors_but_treats_no_avds_as_empty() {
        // Genuine empty state: SDK works, 0 AVDs, 0 running emulators.
        let empty = resolve_discovery_results::<()>(Err(EmulatorError::NoAvdsFound), Ok(vec![]));
        assert_eq!(empty.unwrap(), (vec![], vec![]));

        // Missing SDK is surfaced as an actionable error.
        let missing_sdk = resolve_discovery_results::<()>(
            Err(EmulatorError::AndroidHomeNotFound),
            Err(EmulatorError::AndroidHomeNotFound),
        )
        .unwrap_err();
        assert!(missing_sdk.contains("ANDROID_HOME"));

        // Missing emulator binary is surfaced even if ADB succeeds with no running emulators.
        let missing_bin = resolve_discovery_results::<()>(
            Err(EmulatorError::EmulatorToolNotFound(
                "/bad/emulator/emulator".into(),
            )),
            Ok(vec![]),
        )
        .unwrap_err();
        assert!(missing_bin.contains("/bad/emulator/emulator"));

        // ADB failure with no AVDs is surfaced instead of swallowed.
        let adb_err = resolve_discovery_results::<()>(
            Err(EmulatorError::NoAvdsFound),
            Err(EmulatorError::AdbError("adb server unreachable".into())),
        )
        .unwrap_err();
        assert!(adb_err.contains("ADB"));

        // Running emulators are still returned if AVD listing fails.
        let partial_running = resolve_discovery_results(
            Err(EmulatorError::EmulatorToolNotFound("/missing".into())),
            Ok(vec!["running-1"]),
        )
        .unwrap();
        assert_eq!(partial_running, (vec![], vec!["running-1"]));
    }

    #[test]
    fn multi_viewer_stop_preserves_live_landscape_for_remaining_viewer() {
        let id = "repro-multi-viewer-emu";
        let cap1 = test_capture(id);
        let cap2 = test_capture(id);
        LIVE_ORIENTATION.set_landscape(id, true);

        cap1.stop().unwrap();
        assert_eq!(
            LIVE_ORIENTATION.is_landscape(id),
            Some(true),
            "stopping viewer 1 clobbered LIVE_ORIENTATION while viewer 2 is still active"
        );

        drop(cap2);
        assert_eq!(
            LIVE_ORIENTATION.is_landscape(id),
            None,
            "dropping last viewer must clear LIVE_ORIENTATION"
        );

        // A late frame write after the last viewer leaves must not resurrect stale state.
        LIVE_ORIENTATION.set_landscape(id, true);
        assert_eq!(LIVE_ORIENTATION.is_landscape(id), None);
    }

    #[test]
    fn drop_without_stop_cleans_up_live_landscape() {
        let id = "repro-drop-cleanup-emu";
        {
            let _cap = test_capture(id);
            LIVE_ORIENTATION.set_landscape(id, true);
            assert_eq!(LIVE_ORIENTATION.is_landscape(id), Some(true));
        }
        assert_eq!(
            LIVE_ORIENTATION.is_landscape(id),
            None,
            "dropping EmulatorCapture without stop() leaked stale LIVE_ORIENTATION entry"
        );
    }

    #[tokio::test]
    async fn stop_all_emulators_is_noop_when_none_spawned_and_advances_generation() {
        let before = SPAWNED.lock().generation();
        let stopped = stop_all_emulators().await;
        assert_eq!(stopped, 0);
        assert!(SPAWNED.lock().generation() > before);
    }

    #[tokio::test]
    async fn concurrent_startup_retains_result_for_a_late_waiter_then_allows_retry() {
        let leader = startup_for("late-waiter");
        let follower = startup_for("late-waiter");
        leader.set(Err("boot failed".into())).unwrap();
        drop(leader);
        let result = follower
            .get_or_init(|| async { panic!("a follower must not launch the AVD again") })
            .await;
        assert_eq!(result.as_ref().unwrap_err(), "boot failed");
        drop(follower);
        assert!(!startup_for("late-waiter").initialized());
    }

    #[test]
    fn converts_rgba_to_even_bgra() {
        let rgba = vec![
            1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255, 13, 14, 15, 255, 16, 17, 18,
            255, 19, 20, 21, 255, 22, 23, 24, 255, 25, 26, 27, 255,
        ];
        assert_eq!(
            rgba_to_even_bgra(3, 3, rgba),
            (
                2,
                2,
                vec![3, 2, 1, 255, 6, 5, 4, 255, 12, 11, 10, 255, 15, 14, 13, 255]
            )
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_emulator_grpc_smoke_and_hardware_encode() {
        let running = list_emulators()
            .await
            .unwrap()
            .into_iter()
            .find(|e| e.running)
            .expect("expected a running Android Emulator");
        let runtime = tokio::runtime::Handle::current();
        let bytes = tokio::task::spawn_blocking(move || {
            let cfg = DesktopConfig {
                display_id: 0,
                emulator_id: Some(running.id.clone()),
                fps: 30.0,
                bitrate_bps: 2_000_000,
                max_bitrate_bps: 0,
                max_width: Some(720),
                max_height: Some(1280),
            };
            let mut cap =
                EmulatorCapture::open(&running.id, cfg, Codec::H264, false, runtime).unwrap();
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut total = 0usize;
            while Instant::now() < deadline && total == 0 {
                for pkt in cap.poll(true, false).unwrap().packets {
                    if let Packet::Video(data, _, _, _) = pkt {
                        total += data.len();
                    }
                }
            }
            cap.stop().unwrap();
            total
        })
        .await
        .unwrap();
        assert!(bytes > 0);
    }
}
