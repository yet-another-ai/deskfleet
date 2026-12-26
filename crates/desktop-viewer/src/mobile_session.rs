//! Mobile session boundaries shared by Android, iOS and HarmonyOS.

use std::collections::HashMap;
use std::sync::Arc;
use std::thread::{self, JoinHandle, ThreadId};

use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};

use crate::protocol::{Command, Emitter, Sink};

// The signaling store accepts up to 256 candidates before committing an answer.
// Keep the existing room for Start, Answer and controls in the same ordered FIFO.
const ICE_BURST: usize = 256;
const CONTROL_SLOTS: usize = 32;
// Even an oversized ICE burst leaves room for Configure, PauseInput, Stop and Close.
const CONTROL_RESERVE: usize = 4;

pub(crate) fn command_channel() -> (mpsc::Sender<Command>, mpsc::Receiver<Command>) {
    mpsc::channel(ICE_BURST + CONTROL_SLOTS)
}

/// Called under the short registry lookup lock so candidate producers cannot
/// race each other into the reserved control slots.
pub(crate) fn submit(tx: &mpsc::Sender<Command>, command: Command) -> Result<(), &'static str> {
    if matches!(command, Command::Candidate { .. })
        && tx.capacity() <= CONTROL_RESERVE
        && !tx.is_closed()
    {
        // Match the signaling outbox: excess trickle ICE is best effort.
        tracing::debug!("mobile viewer dropped excess ICE candidate");
        return Ok(());
    }
    tx.try_send(command).map_err(|error| match error {
        mpsc::error::TrySendError::Full(_) => "mobile viewer command queue full",
        mpsc::error::TrySendError::Closed(_) => "mobile viewer command queue closed",
    })
}

/// The registry owns the only strong reference. Queued callbacks from an
/// earlier use of a session ID must not follow that ID to its replacement.
#[derive(Default)]
pub(crate) struct CallbackScope(Arc<()>);

impl CallbackScope {
    pub(crate) fn sink(&self, emitter: Emitter) -> Sink {
        let active = Arc::downgrade(&self.0);
        Sink::callback(Box::new(move |payload| {
            if active.strong_count() == 0 {
                return Ok(());
            }
            emitter(payload)
        }))
    }
}

struct Registration<T> {
    callbacks: CallbackScope,
    session: T,
}

impl<T> Registration<T> {
    /// Retire callbacks under the lookup lock. Return the session so shutdown
    /// and the renderer join happen after unlocking.
    fn retire(self) -> T {
        drop(self.callbacks);
        self.session
    }
}

pub(crate) struct Sessions<T> {
    entries: Mutex<HashMap<String, Registration<T>>>,
    changes: Mutex<()>,
}

impl<T> Sessions<T> {
    pub(crate) fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            changes: Mutex::new(()),
        }
    }

    pub(crate) fn with<R>(&self, id: &str, read: impl FnOnce(&T) -> R) -> Option<R> {
        self.entries
            .lock()
            .get(id)
            .map(|entry| read(&entry.session))
    }

    /// Publish the replacement queue in one swap. A surface callback can arrive
    /// while the old renderer is joining, and the host may never resend it.
    pub(crate) fn install(
        &self,
        id: &str,
        session: T,
        callbacks: CallbackScope,
        start_render: oneshot::Sender<()>,
    ) {
        let _change = self.changes.lock();
        let previous = {
            let mut entries = self.entries.lock();
            let previous = entries.remove(id).map(Registration::retire);
            entries.insert(id.to_owned(), Registration { callbacks, session });
            previous
        };
        // Join outside the lookup lock. Only one renderer may use the surface.
        drop(previous);
        let _ = start_render.send(());
    }

    pub(crate) fn remove(&self, id: &str) {
        let _change = self.changes.lock();
        let previous = self.entries.lock().remove(id).map(Registration::retire);
        drop(previous);
    }
}

/// Native teardown and normal async session completion can race. Both callers
/// must observe the renderer's exit, even if the other already took the handle.
pub(crate) struct RenderThread {
    id: ThreadId,
    handle: Mutex<Option<JoinHandle<()>>>,
}

impl RenderThread {
    pub(crate) fn new(handle: JoinHandle<()>) -> Arc<Self> {
        Arc::new(Self {
            id: handle.thread().id(),
            handle: Mutex::new(Some(handle)),
        })
    }

    pub(crate) fn join(&self) -> bool {
        if self.id == thread::current().id() {
            return false;
        }
        let mut handle = self.handle.lock();
        let joined = handle.take().is_none_or(|thread| thread.join().is_ok());
        drop(handle);
        joined
    }
}

/// The renderer must never call the host or wait for it. A host callback
/// can synchronously stop the session, including while UI teardown is waiting.
pub(crate) struct RenderEvents(mpsc::Sender<Value>);

impl RenderEvents {
    pub(crate) fn channel() -> (Self, mpsc::Receiver<Value>) {
        let (tx, rx) = mpsc::channel(2);
        (Self(tx), rx)
    }

    pub(crate) fn stats(&self, event: Value) {
        // Reserve one slot for the renderer's single terminal event.
        if self.0.capacity() > 1 {
            let _ = self.0.try_send(event);
        }
    }

    pub(crate) fn finish(&self, event: Value) {
        let _ = self.0.try_send(event);
    }
}

pub(crate) async fn forward_events(
    mut events: mpsc::Receiver<Value>,
    sink: Sink,
    shutdown: watch::Sender<bool>,
) {
    while let Some(event) = events.recv().await {
        if let Err(error) = sink.emit(event) {
            tracing::warn!(%error, "mobile viewer callback failed");
            shutdown.send_replace(true);
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Candidate;
    use serde_json::json;
    use std::sync::mpsc::{SyncSender, sync_channel};
    use std::time::Duration;

    fn candidate(i: usize) -> Command {
        Command::Candidate {
            candidate: Candidate {
                candidate: i.to_string(),
                sdp_mid: None,
                sdp_mline_index: None,
                username_fragment: None,
            },
        }
    }

    #[test]
    fn full_ice_burst_queues_in_order_while_start_is_pending() {
        let (tx, mut rx) = command_channel();
        let start = serde_json::from_value(json!({
            "type":"start", "title":"test", "iceServers":[], "relayOnly":false,
            "control":false, "codec":"h264", "width":100, "height":100,
        }))
        .unwrap();
        submit(&tx, start).unwrap();
        submit(
            &tx,
            serde_json::from_value(json!({"type":"answer","sdp":"sdp"})).unwrap(),
        )
        .unwrap();
        for i in 0..256 {
            submit(&tx, candidate(i)).unwrap();
        }
        submit(&tx, Command::Stop).unwrap();
        assert!(matches!(rx.try_recv(), Ok(Command::Start { .. })));
        assert!(matches!(rx.try_recv(), Ok(Command::Answer { .. })));
        for i in 0..256 {
            let Command::Candidate { candidate } = rx.try_recv().unwrap() else {
                panic!("expected ICE candidate {i}")
            };
            assert_eq!(candidate.candidate, i.to_string());
        }
        assert!(matches!(rx.try_recv(), Ok(Command::Stop)));
    }

    #[test]
    fn excess_ice_preserves_control_capacity_and_closed_receiver_is_reported() {
        let (tx, rx) = command_channel();
        for i in 0..1024 {
            submit(&tx, candidate(i)).unwrap();
        }
        submit(&tx, Command::PauseInput { paused: true }).unwrap();
        submit(&tx, Command::Stop).unwrap();
        submit(&tx, Command::Close).unwrap();
        drop(rx);
        assert!(submit(&tx, candidate(1)).is_err());
    }

    #[test]
    fn teardown_and_late_events_cannot_reach_a_reused_session_id() {
        struct Session(Sink);
        impl Drop for Session {
            fn drop(&mut self) {
                self.0.emit("closed").unwrap();
            }
        }
        let sessions = Sessions::new();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let install = || {
            let received = Arc::clone(&seen);
            let scope = CallbackScope::default();
            let sink = scope.sink(Box::new(move |payload| {
                received.lock().push(payload);
                Ok(())
            }));
            let (start, _ready) = oneshot::channel();
            sessions.install("view", Session(sink.clone()), scope, start);
            sink
        };
        let old = install();
        old.emit("first").unwrap();
        let new = install();
        old.emit("late candidate").unwrap();
        new.emit("second").unwrap();
        sessions.remove("view");
        new.emit("late error").unwrap();
        assert_eq!(*seen.lock(), [r#""first""#, r#""second""#]);
    }

    #[tokio::test]
    async fn replacement_queues_surface_attach_but_waits_to_render_until_release() {
        use crate::mobile_render::{self, Command::SurfaceAttached};
        struct Session {
            tx: mobile_render::Sender<Arc<()>>,
            worker: Option<(Arc<RenderThread>, SyncSender<()>)>,
        }
        impl Drop for Session {
            fn drop(&mut self) {
                if let Some((worker, joining)) = &self.worker {
                    joining.send(()).unwrap();
                    assert!(worker.join());
                }
            }
        }
        let sessions = Arc::new(Sessions::new());
        let window = Arc::new(());
        let retained = Arc::clone(&window);
        let (resume, wait) = sync_channel(1);
        let (old_tx, _old_rx) = mobile_render::channel();
        let (start, ready) = oneshot::channel();
        let worker = RenderThread::new(thread::spawn(move || {
            ready.blocking_recv().unwrap();
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            drop(retained);
        }));
        let (joining, started) = sync_channel(1);
        sessions.install(
            "view",
            Session {
                tx: old_tx,
                worker: Some((worker, joining)),
            },
            CallbackScope::default(),
            start,
        );
        let table = Arc::clone(&sessions);
        let (tx, mut rx) = mobile_render::channel();
        let (start, mut ready) = oneshot::channel();
        let replace = thread::spawn(move || {
            table.install(
                "view",
                Session { tx, worker: None },
                CallbackScope::default(),
                start,
            )
        });
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        let incoming = Arc::new(());
        sessions
            .with("view", |session| session.tx.clone())
            .unwrap()
            .send(SurfaceAttached {
                window: Arc::clone(&incoming),
                width: 2,
                height: 2,
                surface_id: 7,
            })
            .unwrap();
        assert_eq!(ready.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        resume.send(()).unwrap();
        replace.join().unwrap();
        ready.await.unwrap();
        assert_eq!(Arc::strong_count(&window), 1);
        sessions.remove("view");
        assert!(sessions.with("view", |_| ()).is_none());
        assert!(
            matches!(rx.recv().await, Some(SurfaceAttached { window, surface_id: 7, .. }) if Arc::ptr_eq(&window, &incoming))
        );
    }

    #[tokio::test]
    async fn callback_can_stop_renderer_while_it_still_has_events_to_send() {
        let (events, receiver) = RenderEvents::channel();
        let (stop, wait) = sync_channel(1);
        let (owner, handle) = sync_channel::<Arc<RenderThread>>(1);
        let worker = RenderThread::new(thread::spawn(move || {
            let worker = handle.recv_timeout(Duration::from_secs(5)).unwrap();
            assert!(!worker.join(), "renderer must not join itself");
            events.stats(json!("first"));
            wait.recv_timeout(Duration::from_secs(5)).unwrap();
            for i in 0..100 {
                events.stats(json!(i));
            }
            events.finish(json!("closed"));
        }));
        owner.send(Arc::clone(&worker)).unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let received = Arc::clone(&seen);
        let callback = Sink::callback(Box::new(move |payload| {
            assert_ne!(thread::current().id(), worker.id);
            if payload == r#""first""# {
                stop.send(()).unwrap();
                assert!(worker.join());
            }
            received.lock().push(payload);
            Ok(())
        }));
        let (shutdown, _) = watch::channel(false);
        forward_events(receiver, callback, shutdown).await;
        assert_eq!(*seen.lock(), [r#""first""#, "0", r#""closed""#]);
    }
}
