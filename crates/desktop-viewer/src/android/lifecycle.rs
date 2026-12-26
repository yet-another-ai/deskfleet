//! Shared Android, iOS and HarmonyOS session ownership and bridge dispatch.

use std::sync::{Arc, LazyLock};

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::mobile_runtime;
use serde_json::json;
use tokio::sync::{mpsc, oneshot, watch};

use super::{AndroidNotifier, AndroidViewer, NativeWindow, RenderCommand};
use crate::{
    Error, input_queue, mobile_render,
    mobile_session::{self, RenderEvents, RenderThread, Sessions},
    protocol::{self, Command},
    session::{self, Frames},
};

struct ActiveSession {
    commands_tx: mpsc::Sender<Command>,
    render_tx: mobile_render::Sender<NativeWindow>,
    render_thread: Arc<RenderThread>,
    shutdown: watch::Sender<bool>,
    sink: protocol::Sink,
    // The host may reuse the same session ID before async shutdown finishes.
    callback_scope: Option<Arc<()>>,
    #[cfg(target_os = "ios")]
    clipboard: crate::ios_clipboard_delivery::Target,
}

static SESSIONS: LazyLock<Sessions<ActiveSession>> = LazyLock::new(Sessions::new);

impl Drop for ActiveSession {
    fn drop(&mut self) {
        self.callback_scope.take();
        #[cfg(target_os = "ios")]
        self.clipboard.close();
        self.shutdown.send_replace(true);
        // The host can release or reuse the native surface immediately upon
        // return. Peer and network cleanup remain entirely asynchronous.
        self.render_thread.join();
    }
}

pub(crate) fn send_render(session_id: &str, cmd: RenderCommand) {
    let target = SESSIONS.with(session_id, |active| {
        (
            active.render_tx.clone(),
            active.shutdown.clone(),
            active.sink.clone(),
        )
    });
    if let Some((tx, shutdown, sink)) = target
        && let Err(message) = tx.send(cmd)
        && !shutdown.send_replace(true)
    {
        let _ = sink.emit(json!({"type":"error", "error":message}));
    }
}

#[cfg(target_os = "android")]
pub(super) fn emit_error(session_id: &str, message: &str) {
    let sink = SESSIONS.with(session_id, |s| s.sink.clone());
    if let Some(sink) = sink {
        let _ = sink.emit(json!({ "type": "error", "error": message }));
    }
}

pub(crate) fn start_session(session_id: String, emitter: protocol::Emitter) {
    let callback_scope = Arc::new(());
    let active = Arc::downgrade(&callback_scope);
    let sink = protocol::Sink::callback(Box::new(move |payload| {
        if active.strong_count() == 0 {
            return Ok(());
        }
        emitter(payload)
    }));
    let runtime = match mobile_runtime() {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = sink.emit(json!({"type":"error", "error":error}));
            return;
        }
    };

    let frames = Frames::default();
    frames.set_surface_attached(false);
    let (commands_tx, commands) = mobile_session::command_channel();
    let (input, inputs) = input_queue::channel();
    let (shutdown, shutdown_rx) = watch::channel(false);
    let (render_tx, render_rx) = mobile_render::channel();
    #[cfg(target_os = "ios")]
    let clipboard = crate::ios_clipboard_delivery::Target::default();
    let notifier = AndroidNotifier {
        tx: render_tx.clone(),
        shutdown: shutdown.clone(),
    };

    let render_frames = Arc::clone(&frames);
    let render_shutdown = shutdown.clone();
    let render_stop = shutdown_rx.clone();
    let (render_events, events) = RenderEvents::channel();
    let (start_render, ready) = oneshot::channel();
    #[cfg(target_os = "ios")]
    let render_clipboard = clipboard.clone();
    let render_thread = match std::thread::Builder::new()
        .name("android viewer render".into())
        .spawn(move || {
            // The queue can receive the next surface during a replacement.
            // Wait on this dedicated thread until the prior renderer exits.
            if ready.blocking_recv().is_err() {
                return;
            }
            // Native surfaces and the renderer remain on their owning thread.
            // The shared Tokio runtime only drives its command and timer waits.
            let viewer = AndroidViewer::new(
                render_frames,
                input,
                render_shutdown,
                render_events,
                #[cfg(target_os = "ios")]
                render_clipboard,
            );
            runtime.block_on(viewer.run(render_rx, render_stop));
        }) {
        Ok(thread) => RenderThread::new(thread),
        Err(error) => {
            #[cfg(target_os = "ios")]
            clipboard.close();
            let _ = sink.emit(json!({
                "type": "error",
                "error": format!("failed to spawn render thread: {error}"),
            }));
            return;
        }
    };

    SESSIONS.install(
        &session_id,
        ActiveSession {
            commands_tx,
            render_tx,
            render_thread: Arc::clone(&render_thread),
            shutdown: shutdown.clone(),
            sink: sink.clone(),
            callback_scope: Some(callback_scope),
            #[cfg(target_os = "ios")]
            clipboard: clipboard.clone(),
        },
        start_render,
    );

    let callbacks = runtime.spawn(mobile_session::forward_events(
        events,
        sink.clone(),
        shutdown.clone(),
    ));
    let session = runtime.spawn(session::run(
        commands,
        inputs,
        frames,
        notifier,
        shutdown_rx,
        sink.clone(),
    ));
    runtime.spawn(async move {
        let result = session.await;
        #[cfg(target_os = "ios")]
        clipboard.close();
        shutdown.send_replace(true);
        let joined = tokio::task::spawn_blocking(move || render_thread.join()).await;
        let _ = callbacks.await;
        if !matches!(joined, Ok(true)) {
            let _ = sink.emit(json!({"type":"error", "error":"viewer render worker failed"}));
        }
        if let Err(error) = result.map_err(Error::from).and_then(|result| result) {
            let _ = sink.emit(json!({"type":"error", "error":error.to_string()}));
        }
        let _ = sink.emit(json!({"type":"closed"}));
    });
}

pub(crate) fn send_view_input(session_id: &str, events: Vec<InputEvent>) {
    // Use the same ordered queue as the pointer, including modifier + click.
    send_render(session_id, RenderCommand::ViewInput(events));
}

pub(crate) fn send_command(session_id: &str, raw: &str) {
    match serde_json::from_str::<Command>(raw) {
        #[cfg(any(target_os = "android", target_env = "ohos"))]
        Ok(Command::Input {
            event: InputEvent::ReleaseAll,
        }) => {
            send_render(
                session_id,
                RenderCommand::Touch {
                    kind: 6,
                    x: 0.,
                    y: 0.,
                    dx: 0.,
                    dy: 0.,
                },
            );
        }
        Ok(Command::Input { event }) => send_view_input(session_id, vec![event]),
        // The mobile host submits its pasteboard read just before the key or
        // button. Both must reach the same render FIFO in that order.
        Ok(Command::Clipboard { text }) => {
            if let Some(text) = crate::clipboard::sanitize(&text) {
                send_view_input(session_id, vec![InputEvent::Clipboard { text }]);
            }
        }
        Ok(Command::Text {
            text,
            paste_code,
            paste_shift,
            secure,
        }) => {
            send_view_input(
                session_id,
                crate::input_text::mobile_commit_events(text, paste_code, paste_shift, secure),
            );
        }
        Ok(command) => {
            #[cfg(target_os = "ios")]
            let mut command = command;
            let failure = SESSIONS.with(session_id, |s| {
                if *s.shutdown.borrow() {
                    return None;
                }
                #[cfg(target_os = "ios")]
                match &mut command {
                    Command::Start { clipboard, .. } => {
                        *clipboard = Some(s.clipboard.start_peer());
                    }
                    Command::Stop => s.clipboard.stop_peer(),
                    Command::Close => s.clipboard.close(),
                    _ => {}
                }
                mobile_session::submit(&s.commands_tx, command)
                    .err()
                    .map(|error| (error, s.shutdown.clone(), s.sink.clone()))
            });
            // A lost signaling or control transition invalidates subsequent
            // commands. Shutdown bypasses this FIFO and releases held input.
            if let Some(Some((error, shutdown, sink))) = failure
                && !shutdown.send_replace(true)
            {
                let _ = sink.emit(json!({
                    "type":"error",
                    "error": format!("viewer command delivery failed: {error}"),
                }));
            }
        }
        Err(error) => {
            let sink = SESSIONS.with(session_id, |s| s.sink.clone());
            if let Some(sink) = sink {
                let _ = sink.emit(json!({"type":"error", "error":error.to_string()}));
            }
        }
    }
}

pub(crate) fn stop_session(session_id: &str) {
    SESSIONS.remove(session_id);
}

/// Capture once when creating a VideoView; old views retain their original scope.
#[cfg(target_os = "ios")]
pub(crate) fn clipboard_target_for(
    session_id: &str,
) -> Option<crate::ios_clipboard_delivery::Target> {
    SESSIONS.with(session_id, |session| session.clipboard.clone())
}
