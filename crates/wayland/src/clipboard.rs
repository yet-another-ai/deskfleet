//! Wayland clipboard integration over `org.freedesktop.portal.Clipboard`.
//!
//! When the portal grants clipboard access on the active `RemoteDesktop`
//! session, selection transfers and owner-change notifications run on the
//! Wayland D-Bus connection.

use parking_lot::Mutex;
use std::{
    collections::HashMap,
    io::{Read, Write},
    os::fd::OwnedFd,
    sync::{Arc, OnceLock},
    time::Duration,
};

use futures_util::StreamExt;
use tokio::{sync::mpsc, task::JoinHandle};
use zbus::{Connection, OwnedObjectPath, OwnedVariant, Proxy, Variant};

use crate::{Error, Result};

const DESTINATION: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const CLIPBOARD: &str = "org.freedesktop.portal.Clipboard";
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
    sender: Option<mpsc::UnboundedSender<String>>,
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

    let (sender, receiver) = mpsc::unbounded_channel();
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
        .send(text.to_owned())
        .map_err(|_| Error::Unavailable("Wayland clipboard portal worker is closed".to_owned()))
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
    mut outgoing: mpsc::UnboundedReceiver<String>,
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
                let wrote = match tokio::task::spawn_blocking(move || write_fd_text(std_fd, &text))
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
                match tokio::task::spawn_blocking(move || read_fd_text(std_fd)).await {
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

fn write_fd_text(fd: OwnedFd, text: &str) -> bool {
    let mut file = std::fs::File::from(fd);
    file.write_all(text.as_bytes()).is_ok() && file.flush().is_ok()
}

fn read_fd_text(fd: OwnedFd) -> Option<String> {
    let file = std::fs::File::from(fd);
    let mut buffer = Vec::new();
    file.take((MAX_CLIPBOARD_BYTES + 1) as u64)
        .read_to_end(&mut buffer)
        .ok()?;
    if buffer.is_empty() || buffer.len() > MAX_CLIPBOARD_BYTES {
        return None;
    }
    let text = String::from_utf8(buffer).ok()?.replace('\0', "");
    (!text.is_empty()).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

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

        let (sender, receiver) = mpsc::unbounded_channel();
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
