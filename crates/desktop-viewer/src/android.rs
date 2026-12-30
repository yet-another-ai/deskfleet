//! Android JNI bridge, surface lifecycle, and shallow-FIFO presentation worker.

#![allow(unsafe_code)]

#[cfg(target_os = "android")]
use std::io;
#[cfg(any(target_os = "android", target_os = "ios"))]
use std::sync::Arc;
use std::time::{Duration, Instant};

use deskfleet_input::InputEvent;
#[cfg(any(target_os = "android", target_os = "ios"))]
use deskfleet_native::rtc::mobile_runtime;
#[cfg(target_os = "android")]
use jni::objects::{JClass, JObject, JString, JValue};
#[cfg(target_os = "android")]
use jni::sys::{jboolean, jdouble, jint, jlong, jstring};
#[cfg(target_os = "android")]
use jni::{EnvUnowned, jni_sig, jni_str};
#[cfg(target_os = "android")]
use ndk::native_window::NativeWindow;
use serde_json::json;
use tokio::sync::watch;

use crate::input::TouchInput;
use crate::mobile_session::RenderEvents;
#[cfg(any(target_os = "ios", target_env = "ohos"))]
use crate::renderer::NativeWindow;
use crate::renderer::{PhysicalSize, Renderer};
use crate::rotation::{VideoRotation, forward_point, rotated_dimensions};
use crate::session::Frames;
use crate::touch_gesture::{GestureAction, TouchConfig, TouchContact, TouchFrame, TouchGesture};
use crate::zoom::{self, Zoom};
use crate::{Error, WindowEvent};
use crate::{input_queue, mobile_render};
#[cfg(any(target_os = "android", target_os = "ios"))]
use deskfleet_native::rtc::mobile_ports;

mod lifecycle;
#[cfg(target_os = "ios")]
pub(crate) use lifecycle::clipboard_target_for;
#[cfg(target_os = "android")]
use lifecycle::emit_error;
pub(crate) use lifecycle::{
    send_command, send_render, send_view_input, start_session, stop_session,
};

#[derive(Clone)]
pub(crate) struct AndroidNotifier {
    tx: mobile_render::Sender<NativeWindow>,
    shutdown: watch::Sender<bool>,
}

impl AndroidNotifier {
    pub(crate) fn send_event(&self, event: WindowEvent) -> Result<(), Error> {
        self.tx
            .send(RenderCommand::Window(event))
            .map_err(|message| {
                self.shutdown.send_replace(true);
                message.into()
            })
    }
}

pub(crate) const DEFAULT_SESSION_ID: &str = "default";

pub(crate) fn send_pointer(
    session_id: &str,
    phase: crate::input::PointerPhase,
    position: (f64, f64),
) {
    send_render(session_id, RenderCommand::Pointer { phase, position });
}

#[cfg(target_env = "ohos")]
pub(crate) fn attach_surface(
    session_id: &str,
    window: NativeWindow,
    width: u32,
    height: u32,
    surface_id: u64,
) {
    send_render(
        session_id,
        RenderCommand::SurfaceAttached {
            window,
            width,
            height,
            surface_id,
        },
    );
}

#[cfg(target_env = "ohos")]
pub(crate) fn resize_surface(session_id: &str, width: u32, height: u32) {
    send_render(session_id, RenderCommand::SurfaceResized { width, height });
}

#[cfg(target_env = "ohos")]
pub(crate) fn destroy_surface(session_id: &str, surface_id: u64) {
    send_render(
        session_id,
        RenderCommand::SurfaceDestroyed(Some(surface_id)),
    );
}

#[cfg(target_env = "ohos")]
pub(crate) fn send_touch(session_id: &str, kind: i32, x: f64, y: f64, dx: f64, dy: f64) {
    send_render(session_id, RenderCommand::Touch { kind, x, y, dx, dy });
}

pub(crate) fn send_touch_frame(
    session_id: &str,
    cancelled: bool,
    flags: u32,
    density: f64,
    contacts: [TouchContact; 3],
    count: u8,
) {
    send_render(
        session_id,
        RenderCommand::TouchFrame {
            contacts,
            count: count.min(3),
            cancelled,
            density,
            flags,
        },
    );
}

pub(crate) fn reset_touch_gestures(session_id: &str) {
    send_render(session_id, RenderCommand::TouchReset);
}

pub(crate) fn set_rotation(session_id: &str, rotation: VideoRotation) {
    send_render(session_id, RenderCommand::SetRotation(rotation));
}

pub(crate) type RenderCommand = mobile_render::Command<NativeWindow>;

struct AndroidViewer {
    session_id: String,
    frames: Frames,
    input: input_queue::Sender,
    shutdown: watch::Sender<bool>,
    events: RenderEvents,
    renderer: Option<Renderer>,
    active_surface_id: u64,
    control: bool,
    touch: TouchInput,
    gestures: TouchGesture,
    zoom: Zoom,
    rotation: VideoRotation,
    /// The rotated display size the zoom applies to; a new size starts unzoomed.
    zoom_video: (u32, u32),
    redraw: bool,
    submitted: u64,
    gpu_submitted: u64,
    last_stats: Instant,
    last_ready_age_ms: f64,
    #[cfg(target_os = "ios")]
    clipboard: crate::ios_clipboard_delivery::Target,
}

impl Drop for AndroidViewer {
    fn drop(&mut self) {
        // Also wake an idle peer if the render thread unwinds before another frame.
        self.shutdown.send_replace(true);
        zoom::release(&self.session_id);
    }
}

impl AndroidViewer {
    fn new(
        session_id: String,
        frames: Frames,
        input: input_queue::Sender,
        shutdown: watch::Sender<bool>,
        events: RenderEvents,
        #[cfg(target_os = "ios")] clipboard: crate::ios_clipboard_delivery::Target,
    ) -> Self {
        zoom::bind(&session_id);
        Self {
            session_id,
            frames,
            input,
            shutdown,
            events,
            renderer: None,
            active_surface_id: 0,
            control: false,
            touch: TouchInput::default(),
            gestures: TouchGesture::default(),
            zoom: Zoom::default(),
            rotation: VideoRotation::Deg0,
            zoom_video: (0, 0),
            redraw: true,
            submitted: 0,
            gpu_submitted: 0,
            last_stats: Instant::now(),
            last_ready_age_ms: 0.,
            #[cfg(target_os = "ios")]
            clipboard,
        }
    }

    async fn run(
        mut self,
        mut rx: mobile_render::Receiver<NativeWindow>,
        mut shutdown: watch::Receiver<bool>,
    ) {
        while !*shutdown.borrow() {
            let res = tokio::select! {
                // Teardown can interrupt a pending GPU request or retry timer.
                biased;
                _ = shutdown.changed() => break,
                result = self.step(&mut rx) => result,
            };
            let res = res.and_then(|stop| {
                if !stop
                    && self
                        .gestures
                        .next_deadline()
                        .is_some_and(|deadline| Instant::now() >= deadline)
                {
                    self.tick_gestures()?;
                }
                Ok(stop)
            });
            match res {
                Ok(true) => break,
                Ok(false) => {}
                Err(error) => {
                    self.events
                        .finish(json!({"type":"error", "error":error.to_string()}));
                    break;
                }
            }
        }
    }

    async fn step(
        &mut self,
        rx: &mut mobile_render::Receiver<NativeWindow>,
    ) -> Result<bool, Error> {
        let deadline = self.gestures.next_deadline();
        let timer = async {
            if let Some(deadline) = deadline {
                tokio::time::sleep_until(deadline.into()).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            // Apply pending surface changes before drawing another frame.
            biased;
            command = rx.recv() => match command {
                Some(command) => self.handle(command).await,
                None => Ok(true),
            },
            _ = timer => Ok(false),
            () = std::future::ready(()), if self.needs_render() => self.render().await.map(|()| false),
        }
    }

    fn needs_render(&self) -> bool {
        self.renderer.as_ref().is_some_and(Renderer::has_surface)
            && (self.redraw || !self.frames.lock().is_empty())
    }

    async fn handle(&mut self, cmd: RenderCommand) -> Result<bool, Error> {
        match cmd {
            RenderCommand::Window(WindowEvent::Start { title, control, .. }) => {
                tracing::info!(%title, control, "Android viewer started");
                self.control = false;
                self.touch = TouchInput::default();
                self.touch.set_rotation(self.rotation);
                self.gestures = TouchGesture::default();
                self.submitted = 0;
                self.gpu_submitted = 0;
                self.last_ready_age_ms = 0.;
                self.last_stats = Instant::now();
                self.set_zoom(Zoom::default());
            }
            RenderCommand::Window(WindowEvent::InputEnabled(enabled)) => {
                if !enabled {
                    self.touch.clear_pointer_buttons();
                    let actions = self.gestures.reset();
                    self.apply_gesture_actions(actions)?;
                }
                self.control = enabled;
            }
            RenderCommand::Window(WindowEvent::FrameReady) => {}
            RenderCommand::SurfaceAttached {
                window,
                width,
                height,
                surface_id,
            } => {
                let size = PhysicalSize::new(width.max(1), height.max(1));
                if let Some(renderer) = &mut self.renderer {
                    renderer.attach_surface(window, size)?;
                } else {
                    let renderer = Renderer::new(window, size).await?;
                    self.frames.set_gpu_target(Some(renderer.gpu_target()));
                    self.renderer = Some(renderer);
                }
                self.active_surface_id = surface_id;
                self.frames.set_surface_attached(true);
                zoom::publish(&self.session_id, self.zoom.scale());
                self.redraw = true;
            }
            RenderCommand::SurfaceResized { width, height } => {
                if let Some(renderer) = &mut self.renderer {
                    renderer.resize(PhysicalSize::new(width, height));
                    self.redraw = true;
                }
                // Keyboard or inset changes shrink the surface; keep the remote
                // cursor (and focused field under it) inside the remaining view.
                self.reveal_cursor();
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
            RenderCommand::SurfaceDestroyed(expected_id) => {
                if expected_id.is_none_or(|id| id == self.active_surface_id) {
                    self.touch.clear_pointer_buttons();
                    self.gestures = TouchGesture::default();
                    let _ = self.input.send(InputEvent::ReleaseAll);
                    self.frames.set_surface_attached(false);
                    if let Some(renderer) = &mut self.renderer {
                        renderer.detach_surface();
                    }
                }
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
                self.events.finish(json!({"type":"closeRequested"}));
                let _ = self.input.send(InputEvent::ReleaseAll);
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
                if kind == 6 || kind == 14 {
                    self.gestures = TouchGesture::default();
                }
                self.handle_touch(kind, (x, y), (dx, dy))?;
            }
            RenderCommand::Touch { .. } => {}
            RenderCommand::TouchFrame {
                contacts,
                count,
                cancelled,
                density,
                flags,
            } => {
                let slice = &contacts[..usize::from(count.min(3))];
                let actions = self.gestures.update(TouchFrame {
                    contacts: slice,
                    cancelled,
                    density,
                    config: TouchConfig::from_flags(flags),
                    control: self.control,
                    zoomed: self.zoom.scale() > 1.,
                    now: Instant::now(),
                });
                self.apply_gesture_actions(actions)?;
            }
            RenderCommand::TouchReset => {
                let actions = self.gestures.reset();
                self.apply_gesture_actions(actions)?;
            }
            RenderCommand::SetRotation(rotation) => {
                if self.rotation != rotation {
                    self.rotation = rotation;
                    self.touch.set_rotation(rotation);
                    self.set_zoom(Zoom::default());
                    self.redraw = true;
                }
            }
            RenderCommand::ResetInput => {
                self.touch.clear_pointer_buttons();
                self.gestures = TouchGesture::default();
                self.input.send(InputEvent::ReleaseAll)?;
            }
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
        zoom::publish(&self.session_id, self.zoom.scale());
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

    fn handle_pan(&mut self, delta: (f64, f64)) {
        if let Some((surface, fit, _)) = self.layout() {
            let mut zoom = self.zoom;
            zoom.pan(delta, surface, fit);
            self.set_zoom(zoom);
        }
    }

    fn tick_gestures(&mut self) -> Result<(), Error> {
        let actions = self.gestures.tick(Instant::now(), self.control);
        self.apply_gesture_actions(actions)
    }

    fn apply_gesture_actions(&mut self, actions: Vec<GestureAction>) -> Result<(), Error> {
        for action in actions {
            match action {
                GestureAction::Input { kind, pos, delta } => {
                    if self.control {
                        self.handle_touch(kind, pos, delta)?;
                    }
                }
                GestureAction::RightClick { kind, pos } => {
                    if self.control {
                        #[cfg(target_os = "ios")]
                        self.clipboard.request_paste_clipboard();
                        self.handle_touch(kind, pos, (0., 0.))?;
                    }
                }
                GestureAction::Pinch { focal, ratio } => self.handle_zoom(15, focal, ratio),
                GestureAction::PinchEnd => self.handle_zoom(16, (0., 0.), 0.),
                GestureAction::Pan { delta } => self.handle_pan(delta),
            }
        }
        Ok(())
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
        if kind == 8 {
            self.reveal_cursor();
        }
        Ok(())
    }

    fn reveal_cursor(&mut self) {
        if let Some((surface, fit, _)) = self.layout() {
            let mut zoom = self.zoom;
            zoom.reveal(
                forward_point(self.touch.cursor(), self.rotation),
                surface,
                fit,
            );
            self.set_zoom(zoom);
        }
    }

    async fn render(&mut self) -> Result<(), Error> {
        let Some(renderer) = &mut self.renderer else {
            return Ok(());
        };
        if !self.redraw && self.frames.lock().is_empty() {
            return Ok(());
        }
        let Some(output) = renderer.acquire()? else {
            tokio::time::sleep(Duration::from_millis(2)).await;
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
            zoom::publish(&self.session_id, 1.);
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
            self.events.stats(json!({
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
            }));
            self.last_stats = Instant::now();
        }
        Ok(())
    }
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeStart<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    callback: JObject<'local>,
) {
    unowned_env
        .with_env(|env| -> Result<(), jni::errors::Error> {
            let id = session_id.to_string();
            let callback_id = id.clone();
            let vm = env.get_java_vm()?;
            let callback_ref = env.new_global_ref(callback)?;
            start_session(
                id,
                Box::new(move |payload: String| {
                    vm.attach_current_thread(|env| -> Result<(), jni::errors::Error> {
                        let j_session_id = JString::from_str(env, &callback_id)?;
                        let j_payload = JString::from_str(env, &payload)?;
                        env.call_method(
                            &callback_ref,
                            jni_str!("onViewerEvent"),
                            jni_sig!("(Ljava/lang/String;Ljava/lang/String;)V"),
                            &[
                                JValue::Object(j_session_id.as_ref()),
                                JValue::Object(j_payload.as_ref()),
                            ],
                        )?;
                        Ok(())
                    })
                    .map_err(|error| io::Error::other(error.to_string()))
                }),
            );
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
    session_id: JString<'local>,
    command_json: JString<'local>,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            send_command(&session_id.to_string(), &command_json.to_string());
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeStop<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            stop_session(&session_id.to_string());
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeSurfaceCreated<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    surface: JObject<'local>,
    width: jint,
    height: jint,
    surface_id: jlong,
) {
    unowned_env
        .with_env(|env| -> Result<(), jni::errors::Error> {
            let id = session_id.to_string();
            if !surface.is_null() {
                // SAFETY: `env.get_raw()` is the active JNIEnv pointer and `surface` is a live `Surface`.
                let window = unsafe {
                    NativeWindow::from_surface(env.get_raw().cast(), surface.as_raw().cast())
                };
                if let Some(window) = window {
                    send_render(
                        &id,
                        RenderCommand::SurfaceAttached {
                            window,
                            width: u32::try_from(width.max(1)).unwrap_or(1),
                            height: u32::try_from(height.max(1)).unwrap_or(1),
                            surface_id: surface_id.cast_unsigned(),
                        },
                    );
                } else {
                    tracing::warn!("NativeWindow::from_surface returned null for Android surface");
                    emit_error(&id, "failed to acquire Android native window from surface");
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
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    width: jint,
    height: jint,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            send_render(
                &session_id.to_string(),
                RenderCommand::SurfaceResized {
                    width: u32::try_from(width.max(0)).unwrap_or(0),
                    height: u32::try_from(height.max(0)).unwrap_or(0),
                },
            );
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeSurfaceDestroyed<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    surface_id: jlong,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            send_render(
                &session_id.to_string(),
                RenderCommand::SurfaceDestroyed(Some(surface_id.cast_unsigned())),
            );
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeTouch<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    kind: jint,
    x: jdouble,
    y: jdouble,
    dx: jdouble,
    dy: jdouble,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            send_render(
                &session_id.to_string(),
                RenderCommand::Touch { kind, x, y, dx, dy },
            );
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeTouchFrame<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
    cancelled: jboolean,
    flags: jint,
    density: jdouble,
    count: jint,
    id0: jlong,
    x0: jdouble,
    y0: jdouble,
    id1: jlong,
    x1: jdouble,
    y1: jdouble,
    id2: jlong,
    x2: jdouble,
    y2: jdouble,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            send_touch_frame(
                &session_id.to_string(),
                cancelled,
                flags as u32,
                density,
                [
                    TouchContact {
                        id: id0,
                        x: x0,
                        y: y0,
                    },
                    TouchContact {
                        id: id1,
                        x: x1,
                        y: y1,
                    },
                    TouchContact {
                        id: id2,
                        x: x2,
                        y: y2,
                    },
                ],
                u8::try_from(count.clamp(0, 3)).unwrap_or(0),
            );
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

#[cfg(target_os = "android")]
#[unsafe(no_mangle)]
pub extern "system" fn Java_io_github_yet_1another_1ai_deskfleet_nativedesktop_DeskFleetBridge_nativeTouchReset<
    'local,
>(
    mut unowned_env: EnvUnowned<'local>,
    _class: JClass<'local>,
    session_id: JString<'local>,
) {
    unowned_env
        .with_env(|_env| -> Result<(), jni::errors::Error> {
            reset_touch_gestures(&session_id.to_string());
            Ok(())
        })
        .resolve::<jni::errors::ThrowRuntimeExAndDefault>();
}

pub(crate) fn format_nat_response(
    result: Result<deskfleet_native::nat::NatTestResult, String>,
) -> String {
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

#[cfg(any(target_os = "android", target_os = "ios"))]
fn test_nat_json(server: &str) -> String {
    let result = mobile_runtime().and_then(|runtime| {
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
pub(crate) unsafe fn cstr_arg<'a>(ptr: *const std::ffi::c_char) -> Option<&'a str> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: Caller guarantees `ptr` is a valid NUL-terminated string for the duration of the call.
    unsafe { std::ffi::CStr::from_ptr(ptr) }.to_str().ok()
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_start(
    session_id: *const std::ffi::c_char,
    on_event: Option<unsafe extern "C" fn(*const std::ffi::c_char, *const std::ffi::c_char)>,
) {
    // SAFETY: Caller keeps `session_id` valid for this call.
    let (Some(id), Some(on_event)) = (unsafe { cstr_arg(session_id) }, on_event) else {
        return;
    };
    let Ok(id_cstr) = std::ffi::CString::new(id) else {
        return;
    };
    start_session(
        id.to_owned(),
        Box::new(move |payload| {
            if let Ok(cstr) = std::ffi::CString::new(payload) {
                // SAFETY: Both CStrings remain valid NUL-terminated buffers for the synchronous callback.
                unsafe { on_event(id_cstr.as_ptr(), cstr.as_ptr()) };
            }
            Ok(())
        }),
    );
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_send_command(
    session_id: *const std::ffi::c_char,
    command_json: *const std::ffi::c_char,
) {
    // SAFETY: Caller keeps both C string arguments valid for this call.
    if let (Some(id), Some(cmd)) = unsafe { (cstr_arg(session_id), cstr_arg(command_json)) } {
        send_command(id, cmd);
    }
}

#[cfg(target_os = "ios")]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn deskfleet_ios_stop(session_id: *const std::ffi::c_char) {
    // SAFETY: Caller keeps `session_id` valid for this call.
    if let Some(id) = unsafe { cstr_arg(session_id) } {
        stop_session(id);
    }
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
