//! Opening a second stream must not suspend input for the active one.
use super::{Error, Live, OwnedFd, Reply, Result, Source, WlrCapture, portal::PortalMode};
use std::time::Duration;
use tokio::task::JoinSet;
use tokio::time::timeout;

const OPEN_LIMIT: usize = 8;
const OPEN_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Default)]
pub(super) struct Openings {
    jobs: JoinSet<()>,
}

impl Openings {
    pub(super) fn reset(&mut self) {
        // The portal actor and these jobs run on the same current-thread
        // runtime. Discard outstanding reply senders before changing session.
        self.jobs = JoinSet::new();
    }

    fn submit<T: Send + 'static>(
        &mut self,
        reply: Reply<T>,
        open: impl Future<Output = Result<T>> + Send + 'static,
    ) {
        while let Some(result) = self.jobs.try_join_next() {
            if let Err(error) = result {
                tracing::warn!(%error, "Wayland capture open failed");
            }
        }
        if self.jobs.len() >= OPEN_LIMIT {
            let _ = reply.send(Err(Error::Busy));
            return;
        }
        self.jobs.spawn(async move {
            let result = timeout(OPEN_TIMEOUT, open)
                .await
                .unwrap_or(Err(Error::Stopped));
            let _ = reply.send(result);
        });
    }

    pub(super) fn pipewire(
        &mut self,
        live: Option<&Live>,
        id: u32,
        reply: Reply<(OwnedFd, Source)>,
    ) {
        let Some(session) = live else {
            let _ = reply.send(Err(Error::PermissionDenied));
            return;
        };
        let (Some(connection), Some(path)) = (&session.connection, &session.session) else {
            let _ = reply.send(Err(Error::Unavailable(
                "source uses wlr-screencopy instead of PipeWire".into(),
            )));
            return;
        };
        let Some(source) = session.sources.iter().find(|s| s.id == id).cloned() else {
            let _ = reply.send(Err(Error::StaleSource));
            return;
        };
        self.submit(
            reply,
            Live::open_pipewire(connection.clone(), path.clone(), source),
        );
    }

    pub(super) fn wlr(
        &mut self,
        live: Option<&Live>,
        id: u32,
        fps: f64,
        show_cursor: bool,
        reply: Reply<WlrCapture>,
    ) {
        let Some(session) = live else {
            let _ = reply.send(Err(Error::PermissionDenied));
            return;
        };
        if session.portal_mode != PortalMode::WlrNative {
            let _ = reply.send(Err(Error::Unavailable(
                "source uses PipeWire instead of wlr-screencopy".into(),
            )));
            return;
        }
        let Some(source) = session.sources.iter().find(|s| s.id == id).cloned() else {
            let _ = reply.send(Err(Error::StaleSource));
            return;
        };
        self.submit(reply, async move {
            // Keep the permit through the actual roundtrip, even after timeout.
            static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(OPEN_LIMIT);
            let permit = SLOTS.try_acquire().map_err(|_| Error::Busy)?;
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                WlrCapture::open(&source, fps, show_cursor)
            })
            .await
            .map_err(|_| Error::Stopped)?
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn slow_opens_are_bounded_and_cancelled_on_reselection() {
        let mut openings = Openings::default();
        let mut pending = Vec::new();
        for _ in 0..OPEN_LIMIT {
            let (reply, receive) = oneshot::channel();
            openings.submit::<()>(reply, std::future::pending());
            pending.push(receive);
        }
        let (reply, receive) = oneshot::channel();
        openings.submit(reply, async { Ok(()) });
        assert!(matches!(receive.await.unwrap(), Err(Error::Busy)));
        openings.reset();
        for receive in pending {
            assert!(receive.await.is_err());
        }
        let (reply, receive) = oneshot::channel();
        openings.submit(reply, async { Ok(42) });
        assert_eq!(receive.await.unwrap().unwrap(), 42);
    }
}
