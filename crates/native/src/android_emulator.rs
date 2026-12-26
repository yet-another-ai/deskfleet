//! Host-side Android Emulator discovery, lifecycle, streaming, and input via `android-emulator`.
//!
//! Frames come from `EmulatorController/streamScreenshot`, upload to a GPU surface via
//! [`BgraFrameUploader`], and encode with DeskFleet's host hardware encoder.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Weak};
use std::time::{Duration, Instant};

use android_emulator::proto::{
    ClipData, ImageFormat, KeyboardEvent, ParameterValue, PhysicalModelValue, Touch, TouchEvent,
    WheelEvent, image_format, keyboard_event, physical_model_value,
};
use android_emulator::{Emulator, EmulatorClient, EmulatorConfig};
use deskfleet_capture::{BgraFrameUploader, CaptureError, Frame};
use deskfleet_encoder::{Codec, Encoder, EncoderConfig, EncoderError, H264Profile};
use deskfleet_input::{Backend, InputError};
use parking_lot::Mutex;
use tokio::sync::OnceCell;

use crate::media::{
    DesktopConfig, MediaError, Packet, budget::CaptureBudget, pipeline::CaptureBatch,
};
use crate::rtc::BitrateController;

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

/// Keeps DeskFleet-spawned emulator handles alive until explicitly stopped.
static SPAWNED: LazyLock<Mutex<HashMap<String, Emulator>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
type Startup = OnceCell<Result<AndroidEmulatorInfo, String>>;
static STARTING: LazyLock<Mutex<HashMap<String, Weak<Startup>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ROTATION_STEP: LazyLock<Mutex<HashMap<String, u8>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static LIVE_LANDSCAPE: LazyLock<Mutex<HashMap<String, bool>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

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
pub async fn list_emulators() -> Result<Vec<AndroidEmulatorInfo>, String> {
    let codecs = tokio::task::spawn_blocking(host_codecs)
        .await
        .map_err(|e| e.to_string())?;
    let installed = android_emulator::list_avds().await.unwrap_or_default();
    let running = android_emulator::list_emulators().await.unwrap_or_default();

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

async fn start_once(avd_id: String) -> Result<AndroidEmulatorInfo, String> {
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
    let emu = cfg
        .spawn()
        .await
        .map_err(|e| format!("failed to start Android Emulator '{avd_id}': {e}"))?;
    let _ = emu
        .connect(Some(Duration::from_secs(45)), true)
        .await
        .map_err(|e| format!("emulator '{avd_id}' gRPC did not become ready: {e}"))?;
    SPAWNED.lock().insert(avd_id.clone(), emu);

    list_emulators()
        .await?
        .into_iter()
        .find(|e| e.id == avd_id)
        .ok_or_else(|| format!("emulator '{avd_id}' started but was not found"))
}

/// Gracefully shut down a running Android Emulator via gRPC.
pub async fn stop_emulator(id: String) -> Result<(), String> {
    let (resolved_id, mut client) = connect_by_id(&id).await?;
    client
        .shutdown(Some(Duration::from_secs(10)))
        .await
        .map_err(|e| format!("failed to stop emulator '{resolved_id}': {e}"))?;
    SPAWNED.lock().remove(&resolved_id);
    ROTATION_STEP.lock().remove(&resolved_id);
    Ok(())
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
    emulator_id: String,
    slot: Arc<FrameSlot>,
    stop_flag: Arc<AtomicBool>,
    task: Option<tokio::task::JoinHandle<()>>,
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
        let slot = Arc::new(FrameSlot {
            latest: Mutex::new(None),
            error: Mutex::new(None),
            closed: AtomicBool::new(false),
        });
        let stop_flag = Arc::new(AtomicBool::new(false));
        let (slot_bg, stop_bg, key) = (
            Arc::clone(&slot),
            Arc::clone(&stop_flag),
            resolved_id.clone(),
        );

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
                            LIVE_LANDSCAPE.lock().insert(key.clone(), w > h);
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
            emulator_id: resolved_id,
            slot,
            stop_flag,
            task: Some(task),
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
        LIVE_LANDSCAPE.lock().remove(&self.emulator_id);
        Ok(())
    }
}

impl Drop for EmulatorCapture {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::Release);
        if let Some(task) = self.task.take() {
            task.abort();
        }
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

pub(crate) struct EmulatorInput {
    emulator_id: String,
    runtime: tokio::runtime::Handle,
    client: EmulatorClient,
    fallback_dims: (u32, u32),
    x: f64,
    y: f64,
    down: bool,
    last_clipboard: Option<String>,
}

impl EmulatorInput {
    pub(crate) fn open(
        emulator_id: &str,
        runtime: tokio::runtime::Handle,
    ) -> Result<Self, InputError> {
        let (resolved_id, mut client) = runtime
            .block_on(connect_by_id(emulator_id))
            .map_err(InputError::Platform)?;
        let fallback_dims = runtime
            .block_on(client.protocol_mut().get_display_configurations(()))
            .ok()
            .and_then(|r| {
                r.into_inner()
                    .displays
                    .into_iter()
                    .find(|d| d.display == 0)
                    .map(|d| (d.width.max(2), d.height.max(2)))
            })
            .unwrap_or((1080, 2400));
        let last_clipboard = runtime
            .block_on(client.protocol_mut().get_clipboard(()))
            .ok()
            .map(|r| r.into_inner().text);
        Ok(Self {
            emulator_id: resolved_id,
            runtime,
            client,
            fallback_dims,
            x: 0.5,
            y: 0.5,
            down: false,
            last_clipboard,
        })
    }

    fn send_touch(&mut self, pressed: bool) -> Result<(), InputError> {
        let (fw, fh) = self.fallback_dims;
        let (w, h) = match LIVE_LANDSCAPE.lock().get(&self.emulator_id).copied() {
            Some(landscape) if landscape != (fw > fh) => (fh, fw),
            _ => (fw, fh),
        };
        let (x, y) = (
            (self.x.clamp(0.0, 1.0) * f64::from(w.saturating_sub(1))).round() as i32,
            (self.y.clamp(0.0, 1.0) * f64::from(h.saturating_sub(1))).round() as i32,
        );
        let req = TouchEvent {
            touches: vec![Touch {
                x,
                y,
                identifier: 0,
                pressure: if pressed { 1024 } else { 0 },
                touch_major: if pressed { 12 } else { 0 },
                touch_minor: if pressed { 12 } else { 0 },
                ..Default::default()
            }],
            display: 0,
        };
        self.runtime
            .block_on(self.client.protocol_mut().send_touch(req))
            .map(|_| ())
            .map_err(|e| InputError::Platform(e.to_string()))
    }

    fn send_phone_key(&mut self, key: &str, pressed: bool) -> Result<(), InputError> {
        let req = KeyboardEvent {
            event_type: if pressed { 0 } else { 1 },
            key: key.to_owned(),
            ..Default::default()
        };
        self.runtime
            .block_on(self.client.protocol_mut().send_key(req))
            .map(|_| ())
            .map_err(|e| InputError::Platform(e.to_string()))
    }
}

impl Backend for EmulatorInput {
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<(), InputError> {
        (self.x, self.y) = (x, y);
        if self.down {
            self.send_touch(true)
        } else {
            Ok(())
        }
    }

    fn button(&mut self, button: u8, pressed: bool) -> Result<(), InputError> {
        match button {
            0 => {
                self.down = pressed;
                self.send_touch(pressed)
            }
            1 => self.send_phone_key("GoHome", pressed),
            2 | 3 => self.send_phone_key("GoBack", pressed),
            4 => self.send_phone_key("AppSwitch", pressed),
            _ => Ok(()),
        }
    }

    fn wheel(&mut self, dx: f64, dy: f64) -> Result<(), InputError> {
        let (wdx, wdy) = (
            (-dx * 1.2).round().clamp(-2400.0, 2400.0) as i32,
            (-dy * 1.2).round().clamp(-2400.0, 2400.0) as i32,
        );
        if wdx == 0 && wdy == 0 {
            return Ok(());
        }
        self.runtime
            .block_on(
                self.client
                    .protocol_mut()
                    .inject_wheel(tokio_stream::once(WheelEvent {
                        dx: wdx,
                        dy: wdy,
                        display: 0,
                    })),
            )
            .map(|_| ())
            .map_err(|e| InputError::Platform(e.to_string()))
    }

    fn key(&mut self, code: &str, pressed: bool, _repeat: bool) -> Result<(), InputError> {
        let evdev = deskfleet_input::evdev_key_code(code).ok_or(InputError::UnsupportedKey)?;
        let req = KeyboardEvent {
            code_type: keyboard_event::KeyCodeType::Evdev as i32,
            event_type: if pressed { 0 } else { 1 },
            key_code: evdev as i32,
            ..Default::default()
        };
        self.runtime
            .block_on(self.client.protocol_mut().send_key(req))
            .map(|_| ())
            .map_err(|e| InputError::Platform(e.to_string()))
    }

    fn set_clipboard(&mut self, text: &str) -> Result<(), InputError> {
        self.last_clipboard = Some(text.to_owned());
        self.runtime
            .block_on(self.client.protocol_mut().set_clipboard(ClipData {
                text: text.to_owned(),
            }))
            .map(|_| ())
            .map_err(|e| InputError::Platform(e.to_string()))
    }

    fn poll_clipboard(&mut self) -> Result<Option<String>, InputError> {
        let text = self
            .runtime
            .block_on(self.client.protocol_mut().get_clipboard(()))
            .map_err(|e| InputError::Platform(e.to_string()))?
            .into_inner()
            .text;
        if text.is_empty()
            || text.len() > deskfleet_input::MAX_CLIPBOARD_BYTES
            || self.last_clipboard.as_deref() == Some(text.as_str())
        {
            return Ok(None);
        }
        self.last_clipboard = Some(text.clone());
        Ok(Some(text))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
