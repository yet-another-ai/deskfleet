//! A desktop controller owns one OS thread and releases held input on shutdown.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::thread::JoinHandle;
use std::time::Duration;

use deskfleet_input::InputSession;
pub use deskfleet_input::{InputError, InputEvent, MAX_CLIPBOARD_BYTES, TextInputFocus};
use serde::Serialize;
use tokio::sync::{mpsc, oneshot};

type Result<T> = std::result::Result<T, InputError>;
type Command = (InputEvent, oneshot::Sender<Result<()>>);

const REFRESH_INTERVAL: Duration = Duration::from_millis(100);

type RefreshOutput = (Option<String>, Option<TextInputFocus>);

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum HostInputReply {
    Clipboard { text: String },
    TextInputFocus(TextInputFocus),
}

#[cfg(test)]
pub(crate) static INPUT_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

enum Session<B: deskfleet_input::Backend = deskfleet_input::OsBackend> {
    Local(InputSession<B>),
    Emulator(Box<InputSession<crate::android_emulator::EmulatorInput>>),
    #[cfg(target_os = "linux")]
    Android(InputSession<crate::android_scrcpy::ScrcpyInput>),
    Bridge(InputSession<crate::screen_bridge::ScreenBridgeInput>),
    #[cfg(windows)]
    Service {
        client: crate::windows_desktop::Client,
        _lease: deskfleet_input::ControlLease,
    },
}

impl Session {
    fn open_emulator(emulator_id: &str, runtime: tokio::runtime::Handle) -> Result<Self> {
        Ok(Self::Emulator(Box::new(InputSession::with_backend(
            || crate::android_emulator::EmulatorInput::open(emulator_id, runtime),
        )?)))
    }

    fn open(display_id: u32) -> Result<Self> {
        #[cfg(target_os = "linux")]
        if crate::android_scrcpy::is_configured() {
            return Ok(Self::Android(InputSession::with_backend(|| {
                crate::android_scrcpy::ScrcpyInput::open(display_id)
            })?));
        }
        if crate::screen_bridge::has_self_bridge_candidate() {
            let mut opened = None;
            let session = InputSession::with_backend(|| {
                opened = crate::screen_bridge::ScreenBridgeInput::open_self(display_id)?;
                opened
                    .take()
                    .ok_or(InputError::Unsupported("no self screen bridge"))
            });
            match session {
                Ok(session) => return Ok(Self::Bridge(session)),
                Err(InputError::Unsupported("no self screen bridge")) => {}
                Err(error) => return Err(error),
            }
        }
        #[cfg(windows)]
        if let Some(mut client) =
            crate::windows_desktop::Client::connect().map_err(service_error)?
        {
            let lease = deskfleet_input::ControlLease::acquire()?;
            client.start_input(display_id).map_err(service_error)?;
            return Ok(Self::Service {
                client,
                _lease: lease,
            });
        }
        Ok(Self::Local(InputSession::new(display_id)?))
    }
}

impl<B: deskfleet_input::Backend> Session<B> {
    fn handle(&mut self, event: InputEvent) -> Result<()> {
        match self {
            Self::Local(session) => session.handle(event),
            Self::Emulator(session) => session.handle(event),
            #[cfg(target_os = "linux")]
            Self::Android(session) => session.handle(event),
            Self::Bridge(session) => session.handle(event),
            #[cfg(windows)]
            Self::Service { client, .. } => {
                if matches!(event, InputEvent::SecureAttention) {
                    client
                        .input(InputEvent::ReleaseAll)
                        .map_err(service_error)?;
                    deskfleet_windows_desktop::send_secure_attention()
                        .map_err(|error| InputError::Platform(error.to_string()))
                } else {
                    client.input(event).map_err(service_error)
                }
            }
        }
    }

    fn refresh(&mut self) -> Result<RefreshOutput> {
        match self {
            Self::Local(session) => refresh_input_session(session, true),
            Self::Emulator(session) => refresh_input_session(session, true),
            #[cfg(target_os = "linux")]
            Self::Android(session) => refresh_input_session(session, false),
            Self::Bridge(session) => refresh_input_session(session, false),
            #[cfg(windows)]
            Self::Service { client, .. } => client.refresh_input().map_err(service_error),
        }
    }

    fn release_all(&mut self) -> Result<()> {
        match self {
            Self::Local(session) => session.release_all(),
            Self::Emulator(session) => session.release_all(),
            #[cfg(target_os = "linux")]
            Self::Android(session) => session.release_all(),
            Self::Bridge(session) => session.release_all(),
            #[cfg(windows)]
            Self::Service { client, .. } => client.stop().map_err(service_error),
        }
    }
}

fn refresh_input_session<B: deskfleet_input::Backend>(
    session: &mut InputSession<B>,
    ignore_clipboard_error: bool,
) -> Result<RefreshOutput> {
    session.refresh_desktop()?;
    let clipboard = match session.poll_clipboard() {
        Ok(clipboard) => clipboard,
        Err(error) if ignore_clipboard_error => {
            tracing::debug!(%error, "desktop clipboard poll failed");
            None
        }
        Err(error) => return Err(error),
    };
    Ok((clipboard, session.poll_text_input_focus()))
}

#[cfg(windows)]
fn service_error(error: crate::media::MediaError) -> InputError {
    InputError::Platform(error.to_string())
}

/// Check this process's Accessibility permission without prompting.
///
/// Returns `None` on platforms without an upfront permission request.
///
/// # Errors
/// Returns an error if the permission worker fails.
pub async fn check_accessibility_access() -> Result<Option<bool>> {
    if let Some(access) = crate::screen_bridge::check_access()
        .await
        .map_err(InputError::Platform)?
    {
        return Ok(Some(access.control));
    }
    tokio::task::spawn_blocking(deskfleet_input::check_accessibility_access)
        .await
        .map_err(|error| InputError::Platform(error.to_string()))
}

/// Request this process's Accessibility permission without opening input.
/// Opens the macOS privacy pane when access remains denied.
///
/// Returns `None` on platforms without an upfront permission request.
///
/// # Errors
/// Returns an error if the permission worker or System Settings fails.
pub async fn request_accessibility_access() -> Result<Option<bool>> {
    if let Some(access) = crate::screen_bridge::check_access()
        .await
        .map_err(InputError::Platform)?
    {
        return Ok(Some(access.control));
    }
    tokio::task::spawn_blocking(|| {
        let granted = deskfleet_input::request_accessibility_access();
        #[cfg(target_os = "macos")]
        if granted == Some(false) {
            crate::permission_settings::open("Privacy_Accessibility")
                .map_err(|error| InputError::Platform(error.to_string()))?;
        }
        Ok(granted)
    })
    .await
    .map_err(|error| InputError::Platform(error.to_string()))?
}

/// Serializes OS input without blocking Node's event loop or moving OS state.
pub struct InputWorker {
    sender: Option<mpsc::Sender<Command>>,
    stopped: Arc<AtomicBool>,
    thread: Option<JoinHandle<Result<()>>>,
}

impl InputWorker {
    /// Initialize input only for an explicitly authorized desktop controller.
    pub async fn start(display_id: u32) -> Result<Self> {
        Self::start_with_peer(display_id, None).await
    }

    /// Initialize input and route host replies according to this peer's input profile.
    pub async fn start_with_peer(
        display_id: u32,
        peer: Option<Arc<crate::rtc::Peer>>,
    ) -> Result<Self> {
        Self::start_with(move || Session::open(display_id), peer).await
    }

    /// Initialize input targeting a running Android Emulator via gRPC.
    pub async fn start_emulator_with_peer(
        emulator_id: String,
        peer: Option<Arc<crate::rtc::Peer>>,
    ) -> Result<Self> {
        let runtime = tokio::runtime::Handle::current();
        Self::start_with(move || Session::open_emulator(&emulator_id, runtime), peer).await
    }

    async fn start_with<B: deskfleet_input::Backend + 'static>(
        open: impl FnOnce() -> Result<Session<B>> + Send + 'static,
        peer: Option<Arc<crate::rtc::Peer>>,
    ) -> Result<Self> {
        let (sender, mut receiver) = mpsc::channel::<Command>(32);
        let (ready, initialized) = oneshot::channel();
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&stopped);
        let runtime = tokio::runtime::Handle::current();
        let thread = std::thread::Builder::new()
            .name("desktop-input".into())
            .spawn(move || {
                let mut session = match open() {
                    Ok(session) => session,
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return Ok(());
                    }
                };
                if ready.send(Ok(())).is_err() {
                    return session.release_all();
                }
                let mut refresh_failed = false;
                let mut next_refresh = tokio::time::Instant::now() + REFRESH_INTERVAL;
                let mut emit_refresh = |session: &mut Session<B>| -> tokio::time::Instant {
                    // A legacy viewer has no reply route until its first event
                    // or split channel. No input has been injected yet. Wait to
                    // sample the clipboard so a later remote copy wins.
                    let split = peer.as_ref().and_then(|peer| peer.split_input_channels());
                    if peer.is_some() && split.is_none() {
                        return tokio::time::Instant::now() + REFRESH_INTERVAL;
                    }
                    match session.refresh() {
                        Ok((clipboard, text_input_focus)) => {
                            refresh_failed = false;
                            if let (Some(peer), Some(split)) = (peer.as_ref(), split) {
                                if let Some(text) = clipboard
                                    && let Ok(payload) =
                                        serde_json::to_string(&HostInputReply::Clipboard { text })
                                {
                                    let label = if split {
                                        "deskfleet-clipboard"
                                    } else {
                                        "deskfleet-input"
                                    };
                                    let _ = runtime.block_on(peer.send_text(label, &payload));
                                }
                                if split
                                    && let Some(focus) = text_input_focus
                                    && let Ok(payload) = serde_json::to_string(
                                        &HostInputReply::TextInputFocus(focus),
                                    )
                                {
                                    tracing::debug!(
                                        focused = focus.focused,
                                        secure = focus.secure,
                                        activated = focus.activated,
                                        "emitting remote textInputFocus"
                                    );
                                    let _ = runtime
                                        .block_on(peer.send_text("deskfleet-input", &payload));
                                }
                            }
                        }
                        Err(error) if !refresh_failed => {
                            tracing::warn!(%error, "desktop input refresh failed");
                            refresh_failed = true;
                        }
                        Err(_) => {}
                    }
                    tokio::time::Instant::now() + REFRESH_INTERVAL
                };
                loop {
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    let command = runtime.block_on(async {
                        tokio::time::timeout_at(next_refresh, receiver.recv()).await
                    });
                    let (event, reply) = match command {
                        Ok(Some(command)) => command,
                        Ok(None) => break,
                        Err(_) => {
                            next_refresh = emit_refresh(&mut session);
                            continue;
                        }
                    };
                    if stop.load(Ordering::Acquire) {
                        break;
                    }
                    // The controller cleans up held input after a rejected event.
                    // Report that event's failure without retiring the desktop's
                    // input worker; the next supported event can still succeed.
                    let _ = reply.send(session.handle(event));
                    if tokio::time::Instant::now() >= next_refresh {
                        next_refresh = emit_refresh(&mut session);
                    }
                }
                session.release_all()
            })
            .map_err(|error| InputError::Platform(error.to_string()))?;
        let worker = Self {
            sender: Some(sender),
            stopped,
            thread: Some(thread),
        };
        initialized.await.map_err(|_| closed())??;
        Ok(worker)
    }

    /// Apply one validated message in arrival order.
    pub async fn handle(&self, event: InputEvent) -> Result<()> {
        let (reply, result) = oneshot::channel();
        self.sender
            .as_ref()
            .expect("active input worker holds sender")
            .send((event, reply))
            .await
            .map_err(|_| closed())?;
        result.await.map_err(|_| closed())?
    }

    /// Discard queued input, release held controls and join the OS worker.
    pub async fn stop(mut self) -> Result<()> {
        self.stopped.store(true, Ordering::Release);
        self.sender.take();
        if let Some(thread) = self.thread.take() {
            tokio::task::spawn_blocking(move || thread.join())
                .await
                .map_err(|error| InputError::Platform(error.to_string()))?
                .map_err(|_| InputError::Platform("desktop input worker panicked".into()))??;
        }
        Ok(())
    }
}

impl Drop for InputWorker {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        self.sender.take();
    }
}

fn closed() -> InputError {
    InputError::Platform("desktop input controller is closed".into())
}

#[cfg(test)]
mod tests;
