//! System share sheet bridge on HarmonyOS.

#[cfg(feature = "share")]
mod registry;

pub(crate) fn on_session_created() {
    #[cfg(feature = "share")]
    extra::register_once();
}

pub(crate) fn on_session_closed(host_session_id: u32) {
    #[cfg(feature = "share")]
    extra::on_session_closed(host_session_id);
    #[cfg(not(feature = "share"))]
    let _ = host_session_id;
}

pub(crate) fn handle_event(
    host_session_id: u32,
    key: u32,
    event: crate::services::system::SystemEvent,
) {
    #[cfg(feature = "share")]
    extra::handle_event(host_session_id, key, event);
    #[cfg(not(feature = "share"))]
    let _ = (host_session_id, key, event);
}

#[cfg(feature = "share")]
mod extra {
    use std::{
        future::{Future, ready},
        pin::Pin,
        sync::{Arc, LazyLock, Mutex, Once, Weak},
        task::{Context, Poll},
    };

    use nsh_core::element::EngineId;
    use nsh_extra::share::{
        ShareBackend, ShareError, ShareFuture, ShareOutcome, ShareRequest, set_backend,
    };
    use tokio::sync::oneshot;

    use super::registry::{
        ShareRegistry, ShareReplyAdapter, ShareResolution, validate_share_files,
    };
    use crate::{
        app::session::{self, EngineOwner, HostCommand, Services},
        services::system::{SystemCommand, SystemEvent},
    };

    static REGISTER: Once = Once::new();
    static REGISTRY: LazyLock<Mutex<ShareRegistry<ShareSender, EngineId>>> =
        LazyLock::new(Mutex::default);

    struct ShareSender(oneshot::Sender<Result<ShareOutcome, ShareError>>);

    impl ShareReplyAdapter for ShareSender {
        fn complete(self, resolution: ShareResolution) {
            let result = match resolution {
                ShareResolution::Shared { target } => Ok(ShareOutcome::shared(target)),
                ShareResolution::Dismissed => Ok(ShareOutcome::dismissed()),
                ShareResolution::Unavailable(message) => Err(ShareError::unavailable(message)),
                ShareResolution::Failed(message) => Err(ShareError::failed(message)),
            };
            let _ = self.0.send(result);
        }
    }

    fn send_cancel(host_session_id: u32, key: u32, current_host: Option<&Arc<Services>>) {
        let cancel_cmd = HostCommand {
            kind: "share-cancel".into(),
            open_id: Some(key),
            ..Default::default()
        };
        if let Some(host) = current_host
            && host.session_id() == host_session_id
        {
            let _ = host.send_host_command(cancel_cmd);
        } else if let Ok(host) = session::get(host_session_id) {
            let _ = host.send_host_command(cancel_cmd);
        }
    }

    /// Resolves the HarmonyOS window session and originating surface for the
    /// current share call.
    ///
    /// When invoked from an NSH engine thread, always binds to the engine's
    /// owning window and surface (never crossing into another window). Outside
    /// an engine thread, falls back to the active host session.
    fn resolve_share_host(
        require_foreground: bool,
    ) -> Result<(Arc<Services>, Option<u32>), &'static str> {
        if let Some(owner) = nsh_core::element::engine_context::<EngineOwner>() {
            let Some(host) = owner.host() else {
                return Err("no foreground HarmonyOS window is active");
            };
            if require_foreground && !host.is_foreground() {
                return Err("no foreground HarmonyOS window is active");
            }
            return Ok((host, owner.surface_id()));
        }
        let host = session::any_active_session(require_foreground)
            .map_err(|_| "no foreground HarmonyOS window is active")?;
        Ok((host, None))
    }

    struct PendingShare {
        key: u32,
        host: Weak<Services>,
        receiver: oneshot::Receiver<Result<ShareOutcome, ShareError>>,
        completed: bool,
    }

    impl Future for PendingShare {
        type Output = Result<ShareOutcome, ShareError>;

        fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
            match Pin::new(&mut self.receiver).poll(cx) {
                Poll::Ready(Ok(result)) => {
                    self.completed = true;
                    Poll::Ready(result)
                }
                Poll::Ready(Err(_)) => {
                    self.completed = true;
                    Poll::Ready(Err(ShareError::failed("share: the share sheet went away")))
                }
                Poll::Pending => Poll::Pending,
            }
        }
    }

    impl Drop for PendingShare {
        fn drop(&mut self) {
            if self.completed {
                return;
            }
            let was_active = REGISTRY
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .cancel(self.key);
            if was_active && let Some(host) = self.host.upgrade() {
                let _ = host.send_host_command(HostCommand {
                    kind: "share-cancel".into(),
                    open_id: Some(self.key),
                    ..Default::default()
                });
            }
        }
    }

    struct HarmonyShareBackend;

    impl ShareBackend for HarmonyShareBackend {
        fn available(&self) -> bool {
            resolve_share_host(false).is_ok_and(|(host, _)| host.is_share_available())
        }

        fn show(&self, request: ShareRequest) -> ShareFuture {
            let owner = nsh_core::element::engine_id();
            let (host, surface_id) = match resolve_share_host(true) {
                Ok(resolved) => resolved,
                Err(message) => {
                    return Box::pin(ready(Err(ShareError::unavailable(message))));
                }
            };
            if !host.is_share_available() {
                return Box::pin(ready(Err(ShareError::unavailable(
                    "this platform has no share sheet",
                ))));
            }
            let paths = match validate_share_files(&request.files) {
                Ok(paths) => paths,
                Err(message) => {
                    return Box::pin(ready(Err(ShareError::failed(message))));
                }
            };
            let (sender, receiver) = oneshot::channel();
            let (key, displaced) = REGISTRY.lock().unwrap_or_else(|e| e.into_inner()).insert(
                host.session_id(),
                owner,
                ShareSender(sender),
            );
            // Cancel the engine's displaced sheet BEFORE dispatching the new
            // `share-show` so ArkTS never receives out-of-order cancel/show.
            if let Some((prev_session_id, prev_key)) = displaced {
                send_cancel(prev_session_id, prev_key, Some(&host));
            }
            let send_result = host.send_host_command(HostCommand {
                kind: "share-show".into(),
                open_id: Some(key),
                element_id: request.anchor.map(i64::from),
                surface_id,
                system: Some(SystemCommand {
                    op: "share".into(),
                    paths: (!paths.is_empty()).then_some(paths),
                    text: request.text,
                    uri: request.url,
                    title: request.title,
                    ..Default::default()
                }),
                ..Default::default()
            });
            if let Err(error) = send_result {
                REGISTRY
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .cancel(key);
                return Box::pin(ready(Err(ShareError::failed(format!("share: {error}")))));
            }
            Box::pin(PendingShare {
                key,
                host: Arc::downgrade(&host),
                receiver,
                completed: false,
            })
        }
    }

    pub(super) fn register_once() {
        REGISTER.call_once(|| {
            set_backend(Some(Arc::new(HarmonyShareBackend)));
        });
    }

    pub(super) fn on_session_closed(host_session_id: u32) {
        REGISTRY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .close_host_session(host_session_id);
    }

    pub(super) fn handle_event(host_session_id: u32, key: u32, event: SystemEvent) {
        let resolution = ShareResolution::from_parts(
            event.phase.as_deref(),
            event.text,
            event.error,
            event.code.as_deref(),
        );
        REGISTRY.lock().unwrap_or_else(|e| e.into_inner()).deliver(
            host_session_id,
            key,
            resolution,
        );
    }
}
