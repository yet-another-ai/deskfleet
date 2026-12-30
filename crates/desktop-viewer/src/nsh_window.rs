//! GPUI hosts the remote video and the shared NSH TSX control surface.

use std::cell::RefCell;
use std::rc::Rc;

use deskfleet_input::InputEvent;
use gpui::{
    AppContext, Bounds, Context, DispatchPhase, FocusHandle, InteractiveElement, IntoElement,
    KeyDownEvent, KeyUpEvent, MouseDownEvent, MouseExitEvent, MouseMoveEvent, MouseUpEvent,
    ParentElement, Pixels, Point, Render, ScrollEvent, Styled, Subscription, Window, WindowBounds,
    WindowOptions, canvas, div, px, size,
};
use serde_json::json;
use tokio::sync::watch;

#[path = "nsh_window_actions.rs"]
mod actions;

use crate::clipboard::ClipboardSync;
use crate::gpui_input::Input;
use crate::host::{Host, View};
use crate::input_queue;
use crate::nsh_chrome::{Chrome, ChromeHit};
use crate::nsh_keyboard_focus::KeyboardFocus;
use crate::nsh_session_state::SessionState;
use crate::nsh_toolbar::{self, Toolbar, ToolbarAction, ToolbarState};
use crate::nsh_video::{Video, video_bounds};
use crate::physical_input::PhysicalInput;
use crate::protocol::Status;
use crate::window_branding::{self, WindowIcon};
use crate::{Error, WindowEvent, WindowNotifier, protocol};

pub(crate) fn run() -> Result<(), Error> {
    let icon = window_branding::icon()?;
    // FrameReady is emitted only when the two-candidate queue becomes nonempty.
    // The channel carries wakeups/control events, never decoded pixels.
    let (sender, events) = async_channel::bounded(128);
    let host = Host::start(WindowNotifier(sender))?;
    let view = host.view.clone();
    let error = Rc::new(RefCell::new(None));
    let window_error = error.clone();
    nsh_toolbar::ensure_ui_sets();
    gpui_platform::application().run(move |cx| {
        cx.set_app_identity(window_branding::APP_ID, "DeskFleet");
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
        let open_error = window_error.clone();
        let opening = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                    None,
                    size(px(960.), px(640.)),
                    cx,
                ))),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some(window_branding::title("", None).into()),
                    ..Default::default()
                }),
                window_decorations: Some(gpui::WindowDecorations::Server),
                app_id: Some(window_branding::APP_ID.into()),
                icon,
                window_min_size: Some(size(px(460.), px(200.))),
                inactive_frame_interval: None,
                ..Default::default()
            },
            move |window, cx| {
                cx.new(|cx| Viewer::new(view, events, window_error.clone(), window, cx))
            },
        );
        // gpui-fast 0.1.22 opens windows asynchronously.
        cx.spawn(async move |cx| {
            if let Err(reason) = opening.await {
                *open_error.borrow_mut() = Some(reason.to_string());
                cx.update(|cx| cx.quit());
            }
        })
        .detach();
        cx.activate(true);
    });
    let session = host.finish();
    if let Some(error) = error.take() {
        return Err(error.into());
    }
    session
}

struct Viewer {
    title: String,
    video: Rc<RefCell<Video>>,
    input: input_queue::Sender,
    shutdown: watch::Sender<bool>,
    sink: protocol::Sink,
    controls: Input,
    clipboard: ClipboardSync,
    physical: Option<PhysicalInput>,
    toolbar: Toolbar,
    toolbar_state: ToolbarState,
    session_state: SessionState,
    keyboard_focus: KeyboardFocus,
    local_pointer: bool,
    video_focused: bool,
    focus: FocusHandle,
    error: Rc<RefCell<Option<String>>>,
    _subscriptions: Vec<Subscription>,
    _icon: Option<WindowIcon>,
}

impl Viewer {
    fn new(
        view: View,
        events: async_channel::Receiver<WindowEvent>,
        error: Rc<RefCell<Option<String>>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let View {
            frames,
            input,
            shutdown,
            sink,
        } = view;
        let icon = match WindowIcon::new(window) {
            Ok(icon) => Some(icon),
            Err(error) => {
                tracing::warn!(%error, "cannot set the native viewer icon");
                None
            }
        };
        let (actions_tx, actions) = async_channel::bounded(64);
        let (regions_tx, regions) = async_channel::bounded(64);
        let on_action_overflow = shutdown.clone();
        let on_region_overflow = shutdown.clone();
        let toolbar_state = ToolbarState::default();
        let toolbar = Toolbar::new(
            window,
            cx,
            toolbar_state.clone(),
            move |action| {
                if actions_tx.try_send(action).is_err() {
                    tracing::warn!("viewer toolbar action queue full");
                    on_action_overflow.send_replace(true);
                }
            },
            move |capturing| {
                if regions_tx.try_send(capturing).is_err() {
                    tracing::warn!("viewer toolbar region queue full");
                    on_region_overflow.send_replace(true);
                }
            },
        );
        let (key_wake, keys) = async_channel::bounded(1);
        let physical = match PhysicalInput::new(window, move || {
            let _ = key_wake.try_send(());
        }) {
            Ok(physical) => Some(physical),
            Err(error) => {
                let weak = cx.weak_entity();
                window.defer(cx, move |window, cx| {
                    let _ =
                        weak.update(cx, |viewer: &mut Viewer, cx| viewer.fail(error, window, cx));
                });
                None
            }
        };
        cx.spawn_in(window, async move |viewer, cx| {
            while keys.recv().await.is_ok() {
                if viewer
                    .update_in(cx, |viewer, window, cx| viewer.keys(window, cx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        cx.spawn_in(window, async move |viewer, cx| {
            loop {
                let Ok(event) = events.recv().await else {
                    let _ = viewer.update_in(cx, |viewer, window, cx| {
                        if !*viewer.shutdown.borrow() {
                            viewer.fail("viewer event queue closed", window, cx);
                        }
                    });
                    break;
                };
                if viewer
                    .update_in(cx, |viewer, window, cx| viewer.event(event, window, cx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        cx.spawn_in(window, async move |viewer, cx| {
            while let Ok(action) = actions.recv().await {
                if viewer
                    .update_in(cx, |viewer, window, cx| viewer.action(action, window, cx))
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        cx.spawn_in(window, async move |viewer, cx| {
            let mut was_capturing = true;
            while let Ok(capturing) = regions.recv().await {
                let prev = was_capturing;
                was_capturing = capturing;
                if viewer
                    .update_in(cx, |viewer, window, cx| {
                        viewer.region_changed(prev, capturing, window, cx);
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        let weak = cx.weak_entity();
        window.on_window_should_close(cx, move |window, cx| {
            let _ = weak.update(cx, |viewer, cx| viewer.close(true, window, cx));
            true
        });
        let subscriptions = vec![
            cx.observe_window_activation(window, |viewer, window, cx| {
                if !window.is_window_active() {
                    viewer.keyboard_focus.blur();
                    viewer.local_pointer = false;
                    viewer.release(window, cx);
                    if let Some(physical) = &viewer.physical {
                        physical.focus_lost();
                    }
                } else {
                    viewer.sync_input(window, cx);
                    viewer.sync_local_clipboard(window, cx);
                }
            }),
            cx.observe_window_bounds(window, |viewer, window, cx| {
                viewer.toolbar_state.fullscreen = window.is_fullscreen();
                viewer.sync_input(window, cx);
                cx.notify();
            }),
        ];
        let clipboard = ClipboardSync::new(cx);
        Self {
            title: window_branding::title("", None),
            video: Rc::new(RefCell::new(Video::new(frames, sink.clone()))),
            input,
            shutdown,
            sink,
            controls: Input::default(),
            clipboard,
            physical,
            toolbar,
            toolbar_state,
            session_state: SessionState::default(),
            keyboard_focus: KeyboardFocus::default(),
            local_pointer: false,
            video_focused: true,
            focus,
            error,
            _subscriptions: subscriptions,
            _icon: icon,
        }
    }

    fn region_changed(
        &mut self,
        was_capturing: bool,
        capturing: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if capturing {
            self.video_focused = false;
            let nsh_focus = self.toolbar.focus_handle(cx);
            window.focus(&nsh_focus, cx);
        } else if was_capturing && !self.local_pointer {
            self.keyboard_focus.resume();
            self.resume_focus(window, cx);
        }
        self.sync_input(window, cx);
        cx.notify();
    }

    fn event(&mut self, event: WindowEvent, window: &mut Window, cx: &mut Context<Self>) {
        let previous_display = self.toolbar_state.ui.display_id;
        let previously_enabled = self.toolbar_state.controls_enabled();
        self.session_state
            .update(&mut self.toolbar_state.ui, &event);
        if matches!(
            event,
            WindowEvent::Start { .. }
                | WindowEvent::Ui(_)
                | WindowEvent::SessionEnded
                | WindowEvent::Connected(_)
                | WindowEvent::InputReady
        ) {
            let action = ToolbarAction::SessionChanged {
                was_enabled: previously_enabled,
                display_changed: previous_display != self.toolbar_state.ui.display_id,
            };
            let effects =
                deskfleet_viewer_controls::ControlState::from(&self.toolbar_state).effects(&action);
            self.apply_effects(effects, window, cx);
        }
        if let WindowEvent::Start { codec, .. } = &event {
            self.video.borrow_mut().start(*codec, window, cx);
            self.clipboard.reset_session(cx);
        }
        match event {
            WindowEvent::Start { title, .. } | WindowEvent::Ui(protocol::UiState { title, .. }) => {
                let title = window_branding::title(&title, self.toolbar_state.ui.locale.as_deref());
                window.set_window_title(&title);
                self.title = title;
            }
            WindowEvent::Connected(_) | WindowEvent::InputReady => {}
            WindowEvent::RemoteClipboard(text) => {
                let enabled =
                    self.toolbar_state.controls_enabled() && self.toolbar_state.clipboard_sharing;
                self.clipboard.apply_remote(enabled, text, cx);
            }
            WindowEvent::SessionEnded => {
                self.release(window, cx);
                self.clipboard.reset_session(cx);
                self.video.borrow_mut().clear(window, cx);
            }
            WindowEvent::FrameReady => {}
            WindowEvent::Close => {
                self.close(false, window, cx);
                return;
            }
            WindowEvent::Error(error) => {
                self.fail(error, window, cx);
                return;
            }
        }
        self.sync_input(window, cx);
        cx.notify();
    }

    fn keys(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let result = self.physical.as_ref().map(PhysicalInput::poll);
        match result {
            Some(Ok(events)) => {
                let enabled =
                    self.toolbar_state.controls_enabled() && self.toolbar_state.clipboard_sharing;
                let clip = self.clipboard.before_events(enabled, &events, cx);
                self.send(clip.into_iter().chain(events), window, cx);
            }
            Some(Err(error)) => self.fail(error, window, cx),
            None => {}
        }
    }

    fn sync_local_clipboard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let enabled = self.toolbar_state.controls_enabled() && self.toolbar_state.clipboard_sharing;
        let event = self.clipboard.on_window_active(enabled, cx);
        self.send(event, window, cx);
    }

    fn sync_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let enabled = self.toolbar_state.controls_enabled();
        if !enabled {
            self.toolbar_state.modifiers = [false; 4];
        }
        self.controls
            .set_reverse_scroll(self.toolbar_state.reverse_scroll);
        self.controls.set_rotation(self.toolbar_state.rotation);
        let release = self.controls.set_enabled(enabled);
        self.send(release, window, cx);
        let pointer = window.is_window_hovered().then(|| window.mouse_position());
        let content = Chrome::for_window(window).content_bounds();
        let ui_allows_keyboard =
            self.keyboard_focus
                .enabled(enabled, self.toolbar.capturing(), pointer, content);
        if !ui_allows_keyboard {
            self.release_for_local_ui(window, cx);
        }
        if let Some(physical) = &self.physical {
            physical
                .set_enabled(ui_allows_keyboard && self.video_focused && window.is_window_active());
        }
        self.keys(window, cx);
    }

    fn close(&mut self, user: bool, window: &mut Window, cx: &mut Context<Self>) {
        if user {
            let _ = self.sink.emit(json!({"type":"closeRequested"}));
        }
        let _ = self.input.send(self.controls.release());
        self.physical.take();
        self.shutdown.send_replace(true);
        self.video.borrow_mut().clear(window, cx);
        window.remove_window();
    }

    fn fail(&mut self, error: impl ToString, window: &mut Window, cx: &mut Context<Self>) {
        if self.error.borrow().is_some() {
            return;
        }
        let error = error.to_string();
        let _ = self.sink.emit(json!({"type":"error", "error":error}));
        *self.error.borrow_mut() = Some(error);
        // Failures can arrive during render or canvas paint. Release native
        // input, GPU images, and the window after GPUI finishes this effect cycle.
        let viewer = cx.weak_entity();
        window.defer(cx, move |window, cx| {
            let _ = viewer.update(cx, |viewer, cx| viewer.close(false, window, cx));
        });
    }

    fn send(
        &mut self,
        events: impl IntoIterator<Item = InputEvent>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        for event in events {
            let Some(event) = self.controls.prepare(event) else {
                continue;
            };
            if let Err(error) = self.input.send(event) {
                self.fail(error, window, cx);
                break;
            }
        }
    }

    fn release(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(physical) = &self.physical {
            physical.set_enabled(false);
        }
        let event = self.controls.release();
        self.send([event], window, cx);
    }

    fn release_for_local_ui(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let captured_keyboard = self
            .physical
            .as_ref()
            .is_some_and(|physical| physical.set_enabled(false));
        let event = self.controls.release_for_local_ui(captured_keyboard);
        self.send(event, window, cx);
    }

    fn video_bounds(&self, window: &Window) -> Bounds<Pixels> {
        video_bounds(
            Chrome::for_window(window).content_bounds(),
            self.video.borrow().dimensions,
            self.toolbar_state.rotation,
        )
    }

    fn local_ui(&self, position: Point<Pixels>, window: &Window) -> bool {
        let content = Chrome::for_window(window).content_bounds();
        pointer_target(self.toolbar_state.ui.status, position, content, |pos| {
            self.toolbar.hits(content, pos)
        }) != PointerTarget::Remote
    }

    fn resume_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.video_focused = true;
        window.focus(&self.focus, cx);
    }

    fn mouse_down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.keyboard_focus.pointer_moved();
        if let Some(hit) = Chrome::for_window(window).hit_test(event.position) {
            // Compositor move/size loops can consume the matching button-up.
            // Do not latch `local_pointer`, or remote pointer forwarding would
            // stay suspended until the next click.
            let compositor_loop = matches!(hit, ChromeHit::Move | ChromeHit::Resize(_));
            self.local_pointer = !compositor_loop;
            self.video_focused = false;
            self.release(window, cx);
            if event.button == gpui::MouseButton::Left {
                match hit {
                    ChromeHit::Move if event.click_count == 2 => window.zoom_window(),
                    ChromeHit::Move => window.start_window_move(),
                    ChromeHit::Minimize => window.minimize_window(),
                    ChromeHit::Maximize => window.zoom_window(),
                    ChromeHit::Close => self.close(true, window, cx),
                    ChromeHit::Resize(edge) => window.start_window_resize(edge),
                }
            }
            cx.stop_propagation();
            return;
        }
        let content = Chrome::for_window(window).content_bounds();
        let target = pointer_target(
            self.toolbar_state.ui.status,
            event.position,
            content,
            |pos| self.toolbar.hits(content, pos),
        );
        if target == PointerTarget::NativeChrome {
            // Native move/size loops can consume the matching button-up. Do
            // not latch `local_pointer`, or remote pointer forwarding would
            // stay suspended until the next click.
            self.local_pointer = false;
            self.video_focused = false;
            self.release(window, cx);
            return;
        }
        self.local_pointer = target == PointerTarget::LocalUi;
        if self.local_pointer {
            self.video_focused = false;
            self.release_for_local_ui(window, cx);
            let nsh_focus = self.toolbar.focus_handle(cx);
            window.focus(&nsh_focus, cx);
        } else {
            self.resume_focus(window, cx);
            self.sync_input(window, cx);
            let events = self.controls.mouse_down(event, self.video_bounds(window));
            let enabled =
                self.toolbar_state.controls_enabled() && self.toolbar_state.clipboard_sharing;
            let clip = self.clipboard.before_events(enabled, &events, cx);
            self.send(clip.into_iter().chain(events), window, cx);
            cx.stop_propagation();
        }
    }

    fn mouse_move(&mut self, event: &MouseMoveEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.keyboard_focus.pointer_moved();
        if !self.local_pointer {
            // A remote button stays captured across the toolbar until button-up.
            if !self.controls.buttons_held()
                && (self.local_ui(event.position, window)
                    || Chrome::for_window(window)
                        .hit_test(event.position)
                        .is_some())
            {
                self.release_for_local_ui(window, cx);
            } else {
                self.sync_input(window, cx);
                let events = self.controls.mouse_move(event, self.video_bounds(window));
                self.send(events, window, cx);
            }
        }
    }

    fn mouse_up(&mut self, event: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.local_pointer {
            self.local_pointer = false;
            // Non-capturing toolbar clicks (Fullscreen, etc.) must restore video
            // keyboard focus. Capturing panels and a focused grip keep local UI.
            if !self.toolbar.capturing() {
                self.keyboard_focus.resume();
                self.resume_focus(window, cx);
                self.sync_input(window, cx);
            }
            return;
        }
        self.keys(window, cx);
        let events = self.controls.mouse_up(event, self.video_bounds(window));
        self.send(events, window, cx);
    }

    fn scroll(&mut self, event: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.keyboard_focus.pointer_moved();
        if self.local_ui(event.position, window)
            || Chrome::for_window(window)
                .hit_test(event.position)
                .is_some()
        {
            return;
        }
        self.keys(window, cx);
        let events = self.controls.scroll(event, self.video_bounds(window));
        self.send(events, window, cx);
        cx.stop_propagation();
    }

    fn mouse_exit(&mut self, _: &MouseExitEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.keyboard_focus.pointer_exited();
        self.local_pointer = false;
        self.release_for_local_ui(window, cx);
    }

    fn install_input(&self, window: &mut Window, cx: &Context<Self>) {
        // Capture precedes NSH handling. A local control never forwards an event
        // to the remote desktop even when NSH asynchronously handles its press.
        macro_rules! mouse {
            ($event:ty, $method:ident) => {{
                let viewer = cx.weak_entity();
                window.on_mouse_event(move |event: &$event, phase, window, cx| {
                    if phase == DispatchPhase::Capture {
                        let _ = viewer.update(cx, |viewer, cx| viewer.$method(event, window, cx));
                    }
                });
            }};
        }
        mouse!(MouseDownEvent, mouse_down);
        mouse!(MouseMoveEvent, mouse_move);
        mouse!(MouseUpEvent, mouse_up);
        mouse!(ScrollEvent, scroll);
        mouse!(MouseExitEvent, mouse_exit);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PointerTarget {
    /// A native title bar, resize border, or other non-client area.
    NativeChrome,
    /// The floating toolbar, its settings popover, or another local surface.
    LocalUi,
    /// The remote desktop video.
    Remote,
}

fn pointer_target(
    status: Status,
    position: Point<Pixels>,
    content: Bounds<Pixels>,
    hits_local_ui: impl FnOnce(Point<Pixels>) -> bool,
) -> PointerTarget {
    if !content.contains(&position) {
        // Native title bars, resize borders, and other non-client areas live
        // outside the GPUI client content. They belong to the platform.
        PointerTarget::NativeChrome
    } else if status != Status::Connected || hits_local_ui(position) {
        PointerTarget::LocalUi
    } else {
        PointerTarget::Remote
    }
}

impl Render for Viewer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let prepared = self.video.borrow_mut().prepare(window);
        if let Err(error) = prepared {
            self.fail(error, window, cx);
        }
        if self.video.borrow().has_candidate() {
            window.request_animation_frame();
        }
        if self
            .session_state
            .frame_ready(&mut self.toolbar_state.ui, self.video.borrow().dimensions)
        {
            self.sync_input(window, cx);
        }
        let chrome = Chrome::for_window(window);
        let content = chrome.content_bounds();
        self.toolbar_state.fullscreen = window.is_fullscreen();
        self.toolbar_state.dark = self.toolbar_state.ui.theme.as_deref().map_or(
            matches!(
                window.appearance(),
                gpui::WindowAppearance::Dark | gpui::WindowAppearance::VibrantDark
            ),
            |theme| theme == "dark",
        );
        self.toolbar.update(self.toolbar_state.clone());
        let video = self.video.clone();
        let viewer = cx.weak_entity();
        let toolbar = div()
            .absolute()
            .left(content.origin.x)
            .top(content.origin.y)
            .w(content.size.width)
            .h(content.size.height)
            .child(self.toolbar.view.clone());
        // Native video surfaces sit between GPUI's root and its deferred draws.
        #[cfg(any(target_os = "macos", target_os = "windows"))]
        let toolbar = if self.video.borrow().uses_native_surface() {
            gpui::deferred(toolbar).into_any_element()
        } else {
            toolbar.into_any_element()
        };
        div()
            .id("native-desktop")
            .relative()
            .size_full()
            .bg(gpui::rgb(
                if self.toolbar_state.ui.status == Status::Connected {
                    0x15171d
                } else {
                    crate::nsh_ui::Palette::new(self.toolbar_state.dark).surface
                },
            ))
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|viewer, _: &KeyDownEvent, _, cx| {
                if viewer.video_focused {
                    cx.stop_propagation();
                }
            }))
            .on_key_up(cx.listener(|viewer, _: &KeyUpEvent, _, cx| {
                if viewer.video_focused {
                    cx.stop_propagation();
                }
            }))
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, (), window, cx| {
                        let result = video.borrow_mut().paint(bounds, window);
                        let _ = viewer.update(cx, |viewer, cx| {
                            viewer.install_input(window, cx);
                            if let Err(error) = result {
                                viewer.fail(error, window, cx);
                            }
                        });
                    },
                )
                .absolute()
                .left(content.origin.x)
                .top(content.origin.y)
                .w(content.size.width)
                .h(content.size.height),
            )
            .child(toolbar)
            .child(chrome.render(&self.title))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::point;

    fn content() -> Bounds<Pixels> {
        Bounds::new(point(px(0.), px(0.)), size(px(960.), px(640.)))
    }

    fn toolbar() -> Bounds<Pixels> {
        Bounds::new(point(px(468.), px(12.)), size(px(480.), px(42.)))
    }

    #[test]
    fn native_non_client_points_are_native_chrome_after_connecting() {
        for position in [
            point(px(480.), px(-24.)), // native title bar
            point(px(-4.), px(320.)),  // native left border
            point(px(964.), px(320.)), // native right border
            point(px(480.), px(644.)), // native bottom border
        ] {
            assert_eq!(
                pointer_target(Status::Connected, position, content(), |p| toolbar()
                    .contains(&p)),
                PointerTarget::NativeChrome
            );
        }
    }

    #[test]
    fn connected_video_is_remote_but_local_controls_and_capturing_overlays_are_local() {
        assert_eq!(
            pointer_target(
                Status::Connected,
                point(px(480.), px(320.)),
                content(),
                |p| toolbar().contains(&p)
            ),
            PointerTarget::Remote
        );
        assert_eq!(
            pointer_target(Status::Connected, toolbar().center(), content(), |p| {
                toolbar().contains(&p)
            }),
            PointerTarget::LocalUi
        );
        assert_eq!(
            pointer_target(
                Status::Connected,
                point(px(480.), px(320.)),
                content(),
                |_| true
            ),
            PointerTarget::LocalUi
        );
        assert_eq!(
            pointer_target(
                Status::Disconnected,
                point(px(480.), px(320.)),
                content(),
                |_| false
            ),
            PointerTarget::LocalUi
        );
    }
}
