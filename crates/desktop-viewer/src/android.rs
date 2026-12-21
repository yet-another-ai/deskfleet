//! Android JNI bridge, surface lifecycle, and shallow-FIFO presentation worker.

#![allow(unsafe_code)]

use parking_lot::Mutex;
use std::io;
use std::sync::{Arc, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use deskfleet_input::InputEvent;
#[cfg(target_os = "android")]
use jni::objects::{JClass, JObject, JString, JValue};
#[cfg(target_os = "android")]
use jni::sys::{jdouble, jint, jstring};
#[cfg(target_os = "android")]
use jni::{EnvUnowned, jni_sig, jni_str};
#[cfg(target_os = "android")]
use ndk::native_window::NativeWindow;
use serde_json::json;
use tokio::sync::{mpsc, watch};

use crate::input::TouchInput;
use crate::input_queue;
use crate::protocol::{self, Command};
#[cfg(any(target_os = "ios", target_env = "ohos"))]
use crate::renderer::NativeWindow;
use crate::renderer::{PhysicalSize, Renderer};
use crate::rotation::{VideoRotation, forward_point, rotated_dimensions};
use crate::session::{self, Frames};
use crate::zoom::{self, Zoom};
use crate::{Error, WindowEvent};
#[cfg(any(target_os = "android", target_os = "ios"))]
use deskfleet_native::rtc::mobile_ports;

#[derive(Clone)]
pub(crate) struct AndroidNotifier {
    tx: mpsc::UnboundedSender<RenderCommand>,
}

impl AndroidNotifier {
    pub(crate) fn send_event(&self, event: WindowEvent) -> Result<(), Error> {
        self.tx
            .send(RenderCommand::Window(event))
            .map_err(|_| "Android render worker closed".into())
    }
}

pub(crate) fn send_pointer(phase: crate::input::PointerPhase, position: (f64, f64)) {
    send_render(RenderCommand::Pointer { phase, position });
}

#[cfg(target_env = "ohos")]
pub(crate) fn attach_surface(window: NativeWindow, width: u32, height: u32) {
    send_render(RenderCommand::SurfaceAttached {
        window,
        width,
        height,
    });
}

#[cfg(target_env = "ohos")]
pub(crate) fn resize_surface(width: u32, height: u32) {
    send_render(RenderCommand::SurfaceResized { width, height });
}

#[cfg(target_env = "ohos")]
pub(crate) fn destroy_surface() {
    send_render(RenderCommand::SurfaceDestroyed);
}

#[cfg(target_env = "ohos")]
pub(crate) fn send_touch(kind: i32, x: f64, y: f64, dx: f64, dy: f64) {
    send_render(RenderCommand::Touch { kind, x, y, dx, dy });
}

pub(crate) fn set_rotation(rotation: VideoRotation) {
    send_render(RenderCommand::SetRotation(rotation));
}

enum RenderCommand {
    Pointer {
        phase: crate::input::PointerPhase,
        position: (f64, f64),
    },
    Window(WindowEvent),
    SurfaceAttached {
        window: NativeWindow,
        width: u32,
        height: u32,
    },
    SurfaceResized {
        width: u32,
        height: u32,
    },
    SurfaceDestroyed,
    ViewInput(Vec<InputEvent>),
    Touch {
        kind: i32,
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    SetRotation(VideoRotation),
    Stop,
}

struct ActiveSession {
    commands_tx: mpsc::Sender<Command>,
    render_tx: mpsc::UnboundedSender<RenderCommand>,
    shutdown: watch::Sender<bool>,
    render_thread: Option<JoinHandle<()>>,
    runtime_thread: Option<JoinHandle<()>>,
    #[cfg(target_os = "ios")]
    clipboard: crate::ios_clipboard_delivery::Target,
}

static ACTIVE: OnceLock<Mutex<Option<ActiveSession>>> = OnceLock::new();

fn active_slot() -> &'static Mutex<Option<ActiveSession>> {
    ACTIVE.get_or_init(|| Mutex::new(None))
}

impl ActiveSession {
    fn stop(&mut self) {
        #[cfg(target_os = "ios")]
        self.clipboard.close();
        self.shutdown.send_replace(true);
        let _ = self.commands_tx.try_send(Command::Close);
        let _ = self.render_tx.send(RenderCommand::Stop);
        if let Some(handle) = self.render_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.runtime_thread.take() {
            let _ = handle.join();
        }
        protocol::set_emitter(None);
    }
}

struct AndroidViewer {
    frames: Frames,
    input: input_queue::Sender,
    shutdown: watch::Sender<bool>,
    renderer: Option<Renderer>,
    control: bool,
    touch: TouchInput,
    zoom: Zoom,
    rotation: VideoRotation,
    /// The rotated display size the zoom applies to; a new size starts unzoomed.
    zoom_video: (u32, u32),
    redraw: bool,
    submitted: u64,
    gpu_submitted: u64,
    last_stats: Instant,
    last_ready_age_ms: f64,
}

impl AndroidViewer {
    fn new(frames: Frames, input: input_queue::Sender, shutdown: watch::Sender<bool>) -> Self {
        Self {
            frames,
            input,
            shutdown,
            renderer: None,
            control: false,
            touch: TouchInput::default(),
            zoom: Zoom::default(),
            rotation: VideoRotation::Deg0,
            zoom_video: (0, 0),
            redraw: true,
            submitted: 0,
            gpu_submitted: 0,
            last_stats: Instant::now(),
            last_ready_age_ms: 0.,
        }
    }

    fn run(mut self, mut rx: mpsc::UnboundedReceiver<RenderCommand>) {
        loop {
            let cmd = if self.needs_render() {
                match rx.try_recv() {
                    Ok(cmd) => Some(cmd),
                    Err(mpsc::error::TryRecvError::Empty) => None,
                    Err(mpsc::error::TryRecvError::Disconnected) => break,
                }
            } else {
                rx.blocking_recv()
            };

            let res = match cmd {
                Some(cmd) => self.handle(cmd),
                None => self.render().map(|()| false),
            };
            match res {
                Ok(true) => break,
                Ok(false) => {}
                Err(error) => {
                    let _ = protocol::emit(json!({"type":"error", "error":error.to_string()}));
                    self.shutdown.send_replace(true);
                    break;
                }
            }
        }
    }

    fn needs_render(&self) -> bool {
        self.renderer.is_some() && (self.redraw || !self.frames.lock().is_empty())
    }

    fn handle(&mut self, cmd: RenderCommand) -> Result<bool, Error> {
        match cmd {
            RenderCommand::Window(WindowEvent::Start { title, control, .. }) => {
                tracing::info!(%title, control, "Android viewer started");
                self.control = false;
                self.touch = TouchInput::default();
                self.touch.set_rotation(self.rotation);
                self.submitted = 0;
                self.gpu_submitted = 0;
                self.last_ready_age_ms = 0.;
                self.last_stats = Instant::now();
                self.set_zoom(Zoom::default());
            }
            RenderCommand::Window(WindowEvent::InputEnabled(enabled)) => {
                if !enabled {
                    self.touch.clear_pointer_buttons();
                }
                self.control = enabled;
            }
            RenderCommand::Window(WindowEvent::FrameReady) => {}
            RenderCommand::SurfaceAttached {
                window,
                width,
                height,
            } => {
                let size = PhysicalSize::new(width.max(1), height.max(1));
                let renderer = pollster::block_on(Renderer::new(window, size))?;
                self.frames.set_gpu_target(Some(renderer.gpu_target()));
                self.renderer = Some(renderer);
                self.redraw = true;
            }
            RenderCommand::SurfaceResized { width, height } => {
                if let Some(renderer) = &mut self.renderer {
                    renderer.resize(PhysicalSize::new(width, height));
                    self.redraw = true;
                }
            }
            RenderCommand::Pointer { phase, position } => {
                if self.control {
                    let viewport = self.layout().map_or((0., 0., 0., 0.), |(surface, fit, _)| {
                        self.zoom.rect(surface, fit)
                    });
                    for event in self.touch.pointer(phase, position, viewport) {
                        self.input.send(event)?;
                    }
                }
            }
            RenderCommand::SurfaceDestroyed => {
                self.touch.clear_pointer_buttons();
                let _ = self.input.send(InputEvent::ReleaseAll);
                self.frames.set_gpu_target(None);
                self.renderer = None;
            }
            RenderCommand::ViewInput(events) => {
                let release = events.first() == Some(&InputEvent::ReleaseAll);
                if release {
                    self.touch.clear_pointer_buttons();
                }
                if self.control || (release && events.len() == 1) {
                    self.input.send_sequence(events)?;
                }
            }
            RenderCommand::Touch { kind: 7, .. } => {
                let _ = protocol::emit(json!({"type":"closeRequested"}));
                let _ = self.input.send(InputEvent::ReleaseAll);
                self.shutdown.send_replace(true);
                return Ok(true);
            }
            // Zoom is local presentation, so it works without input control.
            RenderCommand::Touch {
                kind: kind @ 15..=17,
                x,
                y,
                dx,
                ..
            } => self.handle_zoom(kind, (x, y), dx),
            RenderCommand::Touch { kind, x, y, dx, dy }
                if self.control || kind == 6 || kind == 14 =>
            {
                self.handle_touch(kind, (x, y), (dx, dy))?;
            }
            RenderCommand::Touch { .. } => {}
            RenderCommand::SetRotation(rotation) => {
                if self.rotation != rotation {
                    self.rotation = rotation;
                    self.touch.set_rotation(rotation);
                    self.set_zoom(Zoom::default());
                    self.redraw = true;
                }
            }
            RenderCommand::Stop => return Ok(true),
        }
        Ok(false)
    }

    /// The surface size, contain-fitted video rect, and viewport limit, once
    /// a surface shows video.
    fn layout(&self) -> Option<((f64, f64), zoom::Rect, f64)> {
        let renderer = self.renderer.as_ref()?;
        if renderer.video_size.0 == 0 || renderer.video_size.1 == 0 {
            return None;
        }
        let size = renderer.surface_size();
        let display_size = rotated_dimensions(renderer.video_size, self.rotation);
        Some((
            (f64::from(size.width), f64::from(size.height)),
            crate::renderer::viewport(size, display_size),
            renderer.max_viewport(),
        ))
    }

    fn set_zoom(&mut self, zoom: Zoom) {
        if zoom != self.zoom {
            self.zoom = zoom;
            self.redraw = true;
        }
        zoom::publish(self.zoom.scale());
    }

    /// Kind 15 is one pinch step: focal point in surface pixels and the
    /// incremental scale ratio. Kind 16 ends the pinch; 17 resets zoom.
    fn handle_zoom(&mut self, kind: i32, focal: (f64, f64), ratio: f64) {
        let mut zoom = self.zoom;
        match (kind, self.layout()) {
            (15, Some((surface, fit, limit))) => zoom.pinch(focal, ratio, surface, fit, limit),
            (15, None) => {}
            (16, _) => zoom.end(),
            _ => zoom.reset(),
        }
        self.set_zoom(zoom);
    }

    fn handle_touch(&mut self, kind: i32, pos: (f64, f64), delta: (f64, f64)) -> Result<(), Error> {
        let layout = self.layout();
        let viewport = layout.map_or((0., 0., 0., 0.), |(surface, fit, _)| {
            self.zoom.rect(surface, fit)
        });
        for event in self.touch.events(kind, pos, delta, viewport) {
            self.input.send(event)?;
        }
        // A trackpad cursor moved past the zoomed edge pans the view after it.
        if let (8, Some((surface, fit, _))) = (kind, layout) {
            let mut zoom = self.zoom;
            zoom.reveal(
                forward_point(self.touch.cursor(), self.rotation),
                surface,
                fit,
            );
            self.set_zoom(zoom);
        }
        Ok(())
    }

    fn render(&mut self) -> Result<(), Error> {
        let Some(renderer) = &mut self.renderer else {
            return Ok(());
        };
        if !self.redraw && self.frames.lock().is_empty() {
            return Ok(());
        }
        let Some(output) = renderer.acquire()? else {
            std::thread::sleep(Duration::from_millis(2));
            return Ok(());
        };
        let frame = self.frames.lock().pop();
        let prepared = if let Some(frame) = frame
            && renderer.prepare(&frame)?
        {
            Some((
                frame.ready_at,
                matches!(frame.pixels, crate::FramePixels::Wgpu { .. }),
            ))
        } else {
            None
        };
        let display_size = rotated_dimensions(renderer.video_size, self.rotation);
        if display_size != self.zoom_video {
            self.zoom_video = display_size;
            self.zoom = Zoom::default();
            zoom::publish(1.);
        }
        renderer.draw(output, &self.zoom, self.rotation)?;
        if let Some((ready_at, gpu)) = prepared {
            self.frames.submitted(ready_at);
            self.last_ready_age_ms = ready_at.elapsed().as_secs_f64() * 1000.;
            self.submitted += 1;
            self.gpu_submitted += u64::from(gpu);
        }
        self.redraw = false;
        if self.last_stats.elapsed() >= Duration::from_secs(1) {
            let frames = self.frames.lock();
            let (width, height) = renderer.video_size;
            protocol::emit(json!({
                "type":"stats",
                "decodedFrames":frames.received + frames.coalesced,
                "coalescedFrames":frames.coalesced,
                "submittedFrames":self.submitted,
                "gpuSubmittedFrames":self.gpu_submitted,
                "droppedFrames":frames.dropped,
                "width":width,
                "height":height,
                "maxCandidates":frames.max_candidates,
                "readyToSubmitMs":self.last_ready_age_ms,
                "presentationMode":"fifo-hint",
            }))?;
            self.last_stats = Instant::now();
        }
        Ok(())
    }
}

fn send_render(cmd: RenderCommand) {
    if let Some(active) = active_slot().lock().as_ref()
        && active.render_tx.send(cmd).is_err()
    {
        tracing::warn!("failed to deliver render command: render worker closed");
    }
}

pub(crate) fn start_session(emitter: Box<dyn Fn(String) -> io::Result<()> + Send + Sync>) {
    let previous = active_slot().lock().take();
    if let Some(mut previous) = previous {
        previous.stop();
    }
    protocol::set_emitter(Some(emitter));

    let frames = Frames::default();
    let (commands_tx, commands) = mpsc::channel(32);
    let (input, inputs) = input_queue::channel();
    let (shutdown, shutdown_rx) = watch::channel(false);
    let (render_tx, render_rx) = mpsc::unbounded_channel();
    #[cfg(target_os = "ios")]
    let clipboard = crate::ios_clipboard_delivery::Target::default();
    let notifier = AndroidNotifier {
        tx: render_tx.clone(),
    };

    let render_frames = Arc::clone(&frames);
    let render_shutdown = shutdown.clone();
    let render_thread = match std::thread::Builder::new()
        .name("android viewer render".into())
        .spawn(move || AndroidViewer::new(render_frames, input, render_shutdown).run(render_rx))
    {
        Ok(thread) => thread,
        Err(error) => {
            #[cfg(target_os = "ios")]
            clipboard.close();
            let _ = protocol::emit(json!({
                "type": "error",
                "error": format!("failed to spawn render thread: {error}"),
            }));
            protocol::set_emitter(None);
            return;
        }
    };

    let runtime_shutdown = shutdown.clone();
    let runtime_render_tx = render_tx.clone();
    #[cfg(target_os = "ios")]
    let runtime_clipboard = clipboard.clone();
    let runtime_thread = match std::thread::Builder::new()
        .name("android viewer session".into())
        .spawn(move || {
            let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            else {
                #[cfg(target_os = "ios")]
                runtime_clipboard.close();
                let _ = protocol::emit(
                    json!({"type":"error", "error":"failed to create Tokio runtime"}),
                );
                return;
            };
            if let Err(error) = runtime.block_on(session::run(
                commands,
                inputs,
                frames,
                notifier,
                shutdown_rx,
            )) {
                let _ = protocol::emit(json!({"type":"error", "error":error.to_string()}));
            }
            #[cfg(target_os = "ios")]
            runtime_clipboard.close();
            runtime_shutdown.send_replace(true);
            let _ = runtime_render_tx.send(RenderCommand::Stop);
            runtime.shutdown_timeout(Duration::from_secs(2));
            let _ = protocol::emit(json!({"type":"closed"}));
        }) {
        Ok(thread) => thread,
        Err(error) => {
            #[cfg(target_os = "ios")]
            clipboard.close();
            shutdown.send_replace(true);
            let _ = render_tx.send(RenderCommand::Stop);
            let _ = render_thread.join();
            let _ = protocol::emit(json!({
                "type": "error",
                "error": format!("failed to spawn session thread: {error}"),
            }));
            protocol::set_emitter(None);
            return;
        }
    };

    *active_slot().lock() = Some(ActiveSession {
        commands_tx,
        render_tx,
        shutdown,
        render_thread: Some(render_thread),
        runtime_thread: Some(runtime_thread),
        #[cfg(target_os = "ios")]
        clipboard,
    });
}

pub(crate) fn send_view_input(events: Vec<InputEvent>) {
    // Use the same ordered queue as the pointer, including modifier + click.
    send_render(RenderCommand::ViewInput(events));
}

pub(crate) fn send_command(raw: &str) {
    match serde_json::from_str::<Command>(raw) {
        #[cfg(any(target_os = "android", target_env = "ohos"))]
        Ok(Command::Input {
            event: InputEvent::ReleaseAll,
        }) => {
            send_render(RenderCommand::Touch {
                kind: 6,
                x: 0.,
                y: 0.,
                dx: 0.,
                dy: 0.,
            });
        }
        Ok(Command::Input { event }) => send_view_input(vec![event]),
        // The mobile host submits its pasteboard read just before the key or
        // button. Both must reach the same render FIFO in that order.
        Ok(Command::Clipboard { text }) => {
            if let Some(text) = crate::clipboard::sanitize(&text) {
                send_view_input(vec![InputEvent::Clipboard { text }]);
            }
        }
        Ok(Command::Text {
            text,
            paste_code,
            paste_shift,
        }) => {
            send_view_input(crate::input_text::mobile_commit_events(
                text,
                paste_code,
                paste_shift,
            ));
        }
        Ok(command) => {
            #[cfg(target_os = "ios")]
            let mut command = command;
            let target = active_slot().lock().as_ref().map(|s| {
                #[cfg(target_os = "ios")]
                match &mut command {
                    Command::Start { clipboard, .. } => {
                        *clipboard = Some(s.clipboard.start_peer());
                    }
                    Command::Stop => s.clipboard.stop_peer(),
                    Command::Close => s.clipboard.close(),
                    _ => {}
                }
                (s.commands_tx.clone(), *s.shutdown.borrow())
            });
            if let Some((tx, shutting_down)) = target {
                let is_teardown =
                    shutting_down || matches!(command, Command::Stop | Command::Close);
                if tx.blocking_send(command).is_err() {
                    tracing::warn!("failed to deliver viewer command: session worker closed");
                    if !is_teardown {
                        let _ = protocol::emit(json!({
                            "type": "error",
                            "error": "viewer session worker closed",
                        }));
                    }
                }
            }
        }
        Err(error) => {
            let _ = protocol::emit(json!({"type":"error", "error":error.to_string()}));
        }
    }
}

pub(crate) fn stop_session() {
    let session = active_slot().lock().take();
    if let Some(mut session) = session {
        session.stop();
    }
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeStart<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    callback: JObject<'local>,
) {
    unowned_env
        .with_env(|env| -> Result<(), jni::errors::Error> {
            let vm = env.get_java_vm()?;
            let callback_ref = env.new_global_ref(callback)?;
            start_session(Box::new(move |payload: String| {
                vm.attach_current_thread(|env| -> Result<(), jni::errors::Error> {
                    let jstr = JString::from_str(env, &payload)?;
                    env.call_method(
                        &callback_ref,
                        jni_str!("onViewerEvent"),
                        jni_sig!("(Ljava/lang/String;)V"),
                        &[JValue::Object(jstr.as_ref())],
                    )?;
                    Ok(())
                })
                .map_err(|error| io::Error::other(error.to_string()))
            }));
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeSendCommand<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    command_json: JString<'local>,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            send_command(&command_json.to_string());
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeStop<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    stop_session();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeSurfaceCreated<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    surface: JObject<'local>,
    width: jint,
    height: jint,
) {
    unowned_env
        .with_env(|env| -> Result<(), jni::errors::Error> {
            if !surface.is_null() {
                // SAFETY: `env.get_raw()` is the active JNIEnv pointer and `surface` is a live `Surface`.
                let window = unsafe {
                    NativeWindow::from_surface(env.get_raw().cast(), surface.as_raw().cast())
                };
                if let Some(window) = window {
                    send_render(RenderCommand::SurfaceAttached {
                        window,
                        width: u32::try_from(width.max(1)).unwrap_or(1),
                        height: u32::try_from(height.max(1)).unwrap_or(1),
                    });
                } else {
                    tracing::warn!("NativeWindow::from_surface returned null for Android surface");
                    let _ = protocol::emit(json!({
                        "type": "error",
                        "error": "failed to acquire Android native window from surface",
                    }));
                }
            }
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeSurfaceChanged<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    width: jint,
    height: jint,
) {
    send_render(RenderCommand::SurfaceResized {
        width: u32::try_from(width.max(0)).unwrap_or(0),
        height: u32::try_from(height.max(0)).unwrap_or(0),
    });
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeSurfaceDestroyed<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    send_render(RenderCommand::SurfaceDestroyed);
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeTouch<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    kind: jint,
    x: jdouble,
    y: jdouble,
    dx: jdouble,
    dy: jdouble,
) {
    send_render(RenderCommand::Touch { kind, x, y, dx, dy });
}

fn format_nat_response(result: Result<deskfleet_native::nat::NatTestResult, String>) -> String {
    match result {
        Ok(res) => json!({
            "result": {
                "server": res.server.to_string(),
                "localAddress": res.local_address.to_string(),
                "publicAddress": res.public_address.map(|address| address.to_string()),
                "mapping": res.mapping.as_str(),
                "filtering": res.filtering.as_str(),
                "status": res.status.as_str(),
                "durationMs": u32::try_from(res.duration.as_millis()).unwrap_or(u32::MAX),
            }
        })
        .to_string(),
        Err(error) => json!({ "error": error }).to_string(),
    }
}

pub(crate) fn test_nat_json(server: &str) -> String {
    let result = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())
        .and_then(|runtime| {
            runtime
                .block_on(deskfleet_native::nat::test_nat(server))
                .map_err(|error| error.to_string())
        });
    format_nat_response(result)
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeTestNat<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    server: JString<'local>,
) -> jstring {
    unowned_env
        .with_env(|env| -> Result<jstring, jni::errors::Error> {
            let payload = test_nat_json(&server.to_string());
            let jstr = JString::from_str(env, &payload)?;
            Ok(jstr.into_raw())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativePortsInit<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    callback: JObject<'local>,
) {
    unowned_env
        .with_env(|env| -> Result<(), jni::errors::Error> {
            let vm = env.get_java_vm()?;
            let callback_class = env.get_object_class(&callback)?;
            env.get_method_id(
                &callback_class,
                jni_str!("onPortsEvent"),
                jni_sig!("(Ljava/lang/String;)V"),
            )?;
            let callback_ref = env.new_global_ref(callback)?;
            mobile_ports::set_event_emitter(Some(Arc::new(move |payload: String| {
                if let Err(error) =
                    vm.attach_current_thread(|env| -> Result<(), jni::errors::Error> {
                        let jstr = JString::from_str(env, &payload)?;
                        env.call_method(
                            &callback_ref,
                            jni_str!("onPortsEvent"),
                            jni_sig!("(Ljava/lang/String;)V"),
                            &[JValue::Object(jstr.as_ref())],
                        )?;
                        Ok(())
                    })
                {
                    tracing::error!(%error, "Android port forwarding callback failed");
                }
            })));
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativePortsCall<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    request_json: JString<'local>,
) -> jstring {
    unowned_env
        .with_env(|env| -> Result<jstring, jni::errors::Error> {
            let payload = mobile_ports::handle_command(&request_json.to_string());
            let jstr = JString::from_str(env, &payload)?;
            Ok(jstr.into_raw())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>()
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativePortsCloseAll<
    'local,
>(
    _unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
) {
    mobile_ports::set_event_emitter(None);
    mobile_ports::close_all();
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn deskfleet_ios_start(
    on_event: Option<unsafe extern "C" fn(*const std::ffi::c_char)>,
) {
    let Some(on_event) = on_event else { return };
    start_session(Box::new(move |payload| {
        if let Ok(cstr) = std::ffi::CString::new(payload) {
            // SAFETY: `cstr` is a valid NUL-terminated string for the duration of this call.
            unsafe { on_event(cstr.as_ptr()) };
        }
        Ok(())
    }));
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_send_command(command_json: *const std::ffi::c_char) {
    if !command_json.is_null() {
        // SAFETY: Caller guarantees `command_json` is a valid NUL-terminated UTF-8 string.
        if let Ok(cmd) = unsafe { std::ffi::CStr::from_ptr(command_json) }.to_str() {
            send_command(cmd);
        }
    }
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn deskfleet_ios_stop() {
    stop_session();
}

#[cfg(target_os = "ios")]
pub(crate) fn attach_video_layer(
    layer: objc2::rc::Retained<objc2_quartz_core::CAMetalLayer>,
    width: u32,
    height: u32,
) {
    send_render(RenderCommand::SurfaceAttached {
        window: NativeWindow::from_layer(layer),
        width,
        height,
    });
}

#[cfg(target_os = "ios")]
pub(crate) fn resize_video_layer(width: u32, height: u32) {
    send_render(RenderCommand::SurfaceResized { width, height });
}

#[cfg(target_os = "ios")]
pub(crate) fn detach_video_layer() {
    send_render(RenderCommand::SurfaceDestroyed);
}

#[cfg(target_os = "ios")]
pub(crate) fn send_touch(kind: i32, x: f64, y: f64, dx: f64, dy: f64) {
    send_render(RenderCommand::Touch { kind, x, y, dx, dy });
}

/// Capture once when creating a VideoView; old views retain their original scope.
#[cfg(target_os = "ios")]
pub(crate) fn clipboard_target() -> Option<crate::ios_clipboard_delivery::Target> {
    active_slot()
        .lock()
        .as_ref()
        .map(|session| session.clipboard.clone())
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_test_nat(
    server: *const std::ffi::c_char,
) -> *mut std::ffi::c_char {
    let server = if server.is_null() {
        Err("Missing STUN server".to_owned())
    } else {
        // SAFETY: Caller guarantees `server` is a valid NUL-terminated UTF-8 string.
        unsafe { std::ffi::CStr::from_ptr(server) }
            .to_str()
            .map_err(|error| error.to_string())
    };
    let payload = match server {
        Ok(server) => test_nat_json(server),
        Err(error) => format_nat_response(Err(error)),
    };
    std::ffi::CString::new(payload).map_or(std::ptr::null_mut(), std::ffi::CString::into_raw)
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn deskfleet_ios_ports_init(
    on_event: Option<unsafe extern "C" fn(*const std::ffi::c_char)>,
) {
    let Some(on_event) = on_event else {
        mobile_ports::set_event_emitter(None);
        return;
    };
    mobile_ports::set_event_emitter(Some(Arc::new(move |payload| {
        if let Ok(cstr) = std::ffi::CString::new(payload) {
            // SAFETY: `cstr` is a valid NUL-terminated string for the duration of this call.
            unsafe { on_event(cstr.as_ptr()) };
        }
    })));
}

/// # Safety
/// `request_json` must be either null or a valid NUL-terminated UTF-8 string.
/// The returned pointer, when non-null, must be freed via `deskfleet_ios_string_free`.
#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_ports_call(
    request_json: *const std::ffi::c_char,
) -> *mut std::ffi::c_char {
    let payload = if request_json.is_null() {
        json!({ "error": "Missing port forwarding request" }).to_string()
    } else {
        // SAFETY: Caller guarantees `request_json` is a valid NUL-terminated UTF-8 string.
        match unsafe { std::ffi::CStr::from_ptr(request_json) }.to_str() {
            Ok(raw) => mobile_ports::handle_command(raw),
            Err(error) => json!({ "error": error.to_string() }).to_string(),
        }
    };
    std::ffi::CString::new(payload).map_or(std::ptr::null_mut(), std::ffi::CString::into_raw)
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub extern "C" fn deskfleet_ios_ports_close_all() {
    mobile_ports::close_all();
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_string_free(ptr: *mut std::ffi::c_char) {
    if !ptr.is_null() {
        // SAFETY: `ptr` was allocated by `CString::into_raw` in `deskfleet_ios_test_nat` or `deskfleet_ios_ports_call`.
        unsafe { drop(std::ffi::CString::from_raw(ptr)) };
    }
}
