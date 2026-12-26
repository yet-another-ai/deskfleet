//! Wayland clipboard integration over `org.freedesktop.portal.Clipboard`.
//!
//! When the portal grants clipboard access on the active `RemoteDesktop`
//! session, selection transfers and owner-change notifications run on the
//! Wayland D-Bus connection.

use parking_lot::Mutex;
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Write},
    os::fd::OwnedFd,
    sync::{Arc, OnceLock},
    time::Duration,
};

use futures_util::StreamExt;
use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
use tokio::{
    io::{Interest, unix::AsyncFd},
    sync::mpsc,
    task::JoinHandle,
    time::timeout,
};
use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant};

use crate::{Error, Result};

const DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const CLIPBOARD: &str = "org.freedesktop.portal.Clipboard";
const TRANSFER_LIMIT: Duration = Duration::from_secs(2);
const OUTGOING_LIMIT: usize = 8;
const MAX_CLIPBOARD_BYTES: usize = 32 * 1024;
const TEXT_MIME_TYPES: &[&str] = &[
    "text/plain;charset=utf-8",
    "UTF8_STRING",
    "text/plain",
    "STRING",
];

type Properties = HashMap<String, OwnedVariant>;

#[derive(Default)]
struct SharedClipboard {
    sender: Option<mpsc::Sender<String>>,
    incoming: Option<String>,
}

static SHARED: OnceLock<Arc<Mutex<SharedClipboard>>> = OnceLock::new();

fn shared() -> &'static Arc<Mutex<SharedClipboard>> {
    SHARED.get_or_init(|| Arc::new(Mutex::new(SharedClipboard::default())))
}

pub struct SessionClipboard {
    task: Option<JoinHandle<()>>,
}

impl SessionClipboard {
    pub(crate) fn inactive() -> Self {
        Self { task: None }
    }
}

impl Drop for SessionClipboard {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
        if let Some(state) = SHARED.get() {
            let mut guard = state.lock();
            guard.sender = None;
            guard.incoming = None;
        }
    }
}

pub async fn request_clipboard(connection: &Connection, session: &OwnedObjectPath) {
    let proxy = match Proxy::new_owned(connection.clone(), DESTINATION, PATH, CLIPBOARD).await {
        Ok(proxy) => proxy,
        Err(error) => {
            tracing::debug!(%error, "Wayland clipboard portal proxy unavailable");
            return;
        }
    };
    let options = HashMap::<&str, Variant<'_>>::new();
    match tokio::time::timeout(
        Duration::from_millis(500),
        proxy.call::<_, _, ()>("RequestClipboard", &(session, options)),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(error)) => tracing::debug!(%error, "Wayland RequestClipboard failed"),
        Err(_) => tracing::warn!("Wayland RequestClipboard timed out"),
    }
}

pub async fn bind_session(
    connection: &Connection,
    session: &OwnedObjectPath,
    enabled: bool,
) -> SessionClipboard {
    if !enabled {
        return SessionClipboard { task: None };
    }
    let proxy = match Proxy::new_owned(connection.clone(), DESTINATION, PATH, CLIPBOARD).await {
        Ok(proxy) => proxy,
        Err(error) => {
            tracing::warn!(%error, "failed to create Wayland clipboard portal proxy");
            return SessionClipboard { task: None };
        }
    };
    let transfer_stream = match proxy.receive_signal("SelectionTransfer").await {
        Ok(stream) => stream,
        Err(error) => {
            tracing::warn!(%error, "failed to subscribe to Wayland SelectionTransfer signal");
            return SessionClipboard { task: None };
        }
    };
    let owner_stream = match proxy.receive_signal("SelectionOwnerChanged").await {
        Ok(stream) => stream,
        Err(error) => {
            tracing::warn!(%error, "failed to subscribe to Wayland SelectionOwnerChanged signal");
            return SessionClipboard { task: None };
        }
    };

    let (sender, receiver) = mpsc::channel(OUTGOING_LIMIT);
    let state = Arc::clone(shared());
    {
        let mut guard = state.lock();
        guard.sender = Some(sender);
        guard.incoming = None;
    }

    let session_path = session.clone();
    let task = tokio::spawn(run_portal_clipboard(
        proxy,
        session_path,
        transfer_stream,
        owner_stream,
        receiver,
        state,
    ));
    SessionClipboard { task: Some(task) }
}

pub fn set_clipboard(text: &str) -> Result<()> {
    let sender = {
        let guard = shared().lock();
        guard.sender.clone()
    };
    let Some(sender) = sender else {
        return Err(Error::Unavailable(
            "Wayland clipboard portal session is not active".to_owned(),
        ));
    };
    sender
        .try_send(text.to_owned())
        .map_err(|error| match error {
            mpsc::error::TrySendError::Closed(_) => {
                Error::Unavailable("Wayland clipboard portal worker is closed".to_owned())
            }
            mpsc::error::TrySendError::Full(_) => {
                Error::Unavailable("Wayland clipboard queue is full".to_owned())
            }
        })
}

pub fn poll_clipboard() -> Result<Option<String>> {
    let mut guard = shared().lock();
    Ok(guard.incoming.take())
}

async fn run_portal_clipboard(
    proxy: Proxy<'static>,
    session: OwnedObjectPath,
    mut transfer_stream: zbus::proxy::SignalStream<'static>,
    mut owner_stream: zbus::proxy::SignalStream<'static>,
    mut outgoing: mpsc::Receiver<String>,
    state: Arc<Mutex<SharedClipboard>>,
) {
    let mut owned_text: Option<String> = None;
    loop {
        tokio::select! {
            command = outgoing.recv() => {
                let Some(text) = command else {
                    break;
                };
                owned_text = Some(text);
                let options = HashMap::from([(
                    "mime_types",
                    Variant::from(vec![
                        "text/plain;charset=utf-8",
                        "UTF8_STRING",
                        "text/plain",
                    ]),
                )]);
                if let Err(error) = proxy
                    .call::<_, _, ()>("SetSelection", &(&session, options))
                    .await
                {
                    tracing::warn!(%error, "Wayland SetSelection failed");
                }
            }
            Some(signal) = transfer_stream.next() => {
                let (signal_session, _mime_type, serial) = match signal
                    .body()
                    .deserialize::<(OwnedObjectPath, String, u32)>()
                {
                    Ok(body) => body,
                    Err(error) => {
                        tracing::debug!(%error, "ignoring malformed Wayland SelectionTransfer signal");
                        continue;
                    }
                };
                if signal_session != session {
                    continue;
                }
                let Some(text) = owned_text.clone() else {
                    if let Err(error) = proxy
                        .call::<_, _, ()>("SelectionWriteDone", &(&session, serial, false))
                        .await
                    {
                        tracing::debug!(%error, "Wayland SelectionWriteDone failed");
                    }
                    continue;
                };
                let fd = match proxy
                    .call::<_, _, zbus::OwnedFd>("SelectionWrite", &(&session, serial))
                    .await
                {
                    Ok(fd) => fd,
                    Err(error) => {
                        tracing::warn!(%error, "Wayland SelectionWrite failed");
                        continue;
                    }
                };
                let std_fd: OwnedFd = fd.into();
                let wrote = match timeout(TRANSFER_LIMIT, write_fd_text(std_fd, &text))
                    .await
                {
                    Ok(wrote) => wrote,
                    Err(error) => {
                        tracing::debug!(%error, "Wayland clipboard write task failed");
                        false
                    }
                };
                if let Err(error) = proxy
                    .call::<_, _, ()>("SelectionWriteDone", &(&session, serial, wrote))
                    .await
                {
                    tracing::warn!(%error, "Wayland SelectionWriteDone failed");
                }
            }
            Some(signal) = owner_stream.next() => {
                let (signal_session, mut options) = match signal
                    .body()
                    .deserialize::<(OwnedObjectPath, Properties)>()
                {
                    Ok(body) => body,
                    Err(error) => {
                        tracing::debug!(%error, "ignoring malformed Wayland SelectionOwnerChanged signal");
                        continue;
                    }
                };
                if signal_session != session {
                    continue;
                }
                let is_self = options
                    .remove("session_is_owner")
                    .and_then(|value| bool::try_from(value).ok())
                    .unwrap_or(false);
                if is_self {
                    continue;
                }
                let Some(mime_type) = options
                    .remove("mime_types")
                    .and_then(select_preferred_mime_type)
                else {
                    continue;
                };
                let fd = match proxy
                    .call::<_, _, zbus::OwnedFd>("SelectionRead", &(&session, mime_type.as_str()))
                    .await
                {
                    Ok(fd) => fd,
                    Err(error) => {
                        tracing::warn!(%error, "Wayland SelectionRead failed");
                        continue;
                    }
                };
                let std_fd: OwnedFd = fd.into();
                match timeout(TRANSFER_LIMIT, read_fd_text(std_fd)).await {
                    Ok(Some(text)) => {
                        let mut guard = state.lock();
                        guard.incoming = Some(text);
                    }
                    Ok(None) => {}
                    Err(error) => {
                        tracing::debug!(%error, "Wayland clipboard read task failed");
                    }
                }
            }
            else => break,
        }
    }
}

fn select_preferred_mime_type(variant: OwnedVariant) -> Option<String> {
    let advertised = Vec::<String>::try_from(variant.clone())
        .or_else(|_| <(Vec<String>,)>::try_from(variant).map(|tuple| tuple.0))
        .ok()?;
    choose_text_mime(&advertised)
}

fn choose_text_mime(advertised: &[String]) -> Option<String> {
    for &preferred in TEXT_MIME_TYPES {
        if advertised.iter().any(|candidate| candidate == preferred) {
            return Some(preferred.to_owned());
        }
    }
    None
}

// Portal selection descriptors are streams. Nonblocking readiness allows
// cancellation to close the descriptor even if its peer never finishes.
fn transfer_fd(fd: OwnedFd, interest: Interest) -> std::io::Result<AsyncFd<File>> {
    let flags = fcntl_getfl(&fd)?;
    fcntl_setfl(&fd, flags | OFlags::NONBLOCK)?;
    // SAFETY: File owns the received FD exclusively and is never replaced
    // or closed until AsyncFd deregisters it on drop.
    #[allow(unsafe_code)]
    unsafe { AsyncFd::register_with_interest(File::from(fd), interest) }.map_err(Into::into)
}

async fn write_fd_text(fd: OwnedFd, text: &str) -> bool {
    let Ok(stream) = transfer_fd(fd, Interest::WRITABLE) else {
        return false;
    };
    let mut bytes = text.as_bytes();
    while !bytes.is_empty() {
        let Ok(count) = stream
            .async_io(Interest::WRITABLE, |mut file| file.write(bytes))
            .await
        else {
            return false;
        };
        if count == 0 {
            return false;
        }
        bytes = &bytes[count..];
    }
    true
}

async fn read_fd_text(fd: OwnedFd) -> Option<String> {
    let stream = transfer_fd(fd, Interest::READABLE).ok()?;
    let mut buffer = Vec::new();
    let mut chunk = [0; 4096];
    while buffer.len() <= MAX_CLIPBOARD_BYTES {
        let count = stream
            .async_io(Interest::READABLE, |mut file| file.read(&mut chunk))
            .await
            .ok()?;
        if count == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..count]);
    }
    if buffer.is_empty() || buffer.len() > MAX_CLIPBOARD_BYTES {
        return None;
    }
    let text = String::from_utf8(buffer).ok()?.replace('\0', "");
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn selection_wait_is_cancellable_and_fragmented_text_is_preserved() {
        use std::os::unix::net::UnixStream;
        let (reader, writer) = UnixStream::pair().unwrap();
        let text = "文".repeat(8000);
        let (read, written) = tokio::join!(
            read_fd_text(reader.into()),
            write_fd_text(writer.into(), &text)
        );
        assert!(written);
        assert_eq!(read.as_deref(), Some(text.as_str()));
        let (reader, mut stalled) = UnixStream::pair().unwrap();
        assert!(
            timeout(Duration::from_millis(20), read_fd_text(reader.into()))
                .await
                .is_err()
        );
        assert_eq!(stalled.read(&mut [0]).unwrap(), 0);
    }

    #[test]
    fn chooses_utf8_text_mime_in_priority_order() {
        let mimes = vec!["TEXT".to_owned(), "UTF8_STRING".to_owned()];
        assert_eq!(choose_text_mime(&mimes).as_deref(), Some("UTF8_STRING"));
        let mimes = vec![
            "text/plain".to_owned(),
            "text/plain;charset=utf-8".to_owned(),
        ];
        assert_eq!(
            choose_text_mime(&mimes).as_deref(),
            Some("text/plain;charset=utf-8")
        );
        assert_eq!(choose_text_mime(&["image/png".to_owned()]), None);
    }

    #[test]
    fn set_clipboard_errors_when_session_missing_or_closed() {
        {
            let mut guard = shared().lock();
            guard.sender = None;
        }
        assert!(matches!(set_clipboard("hello"), Err(Error::Unavailable(_))));

        let (sender, receiver) = mpsc::channel(OUTGOING_LIMIT);
        drop(receiver);
        {
            let mut guard = shared().lock();
            guard.sender = Some(sender);
        }
        assert!(matches!(set_clipboard("hello"), Err(Error::Unavailable(_))));

        let mut guard = shared().lock();
        guard.sender = None;
    }
}
