//! Best-effort OS queries must never hold up pointer injection or held-key cleanup.

use tokio::runtime::{Builder, Handle, Runtime};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;

use crate::{InputError, Result};

/// Windows desktop bindings are thread-local and must never end up on a
/// shared daemon worker. The standalone desktop service is synchronous too.
/// Only the two blocking tasks use this pool, so no async scheduler thread
/// or ambient runtime is needed.
pub(super) struct ObserverRuntime(Option<Runtime>);

impl ObserverRuntime {
    pub(super) fn new() -> Result<Self> {
        let runtime = Builder::new_current_thread()
            .max_blocking_threads(2)
            .thread_name("desktop-observer")
            .build()
            .map_err(|error| InputError::Platform(error.to_string()))?;
        Ok(Self(Some(runtime)))
    }

    fn handle(&self) -> &Handle {
        self.0
            .as_ref()
            .expect("runtime is present until drop")
            .handle()
    }
}

impl Drop for ObserverRuntime {
    fn drop(&mut self) {
        // The request senders close first. An OS query already in progress
        // cannot be cancelled and must not hold up input release or reconnect.
        if let Some(runtime) = self.0.take() {
            runtime.shutdown_background();
        }
    }
}

/// One outstanding query, including any completed result awaiting collection.
/// The caller supplies the context that must still match when consuming it.
pub(super) struct BackgroundPoll<K, T> {
    requests: mpsc::Sender<(K, oneshot::Sender<T>)>,
    pending: Option<(K, oneshot::Receiver<T>)>,
    task: JoinSet<()>,
}

struct ClipboardSample<C> {
    cursor: C,
    text: Result<Option<String>>,
}

/// Read clipboard contents off the input thread. Writes stay ordered with
/// paste keystrokes and establish a new baseline for all subsequent reads.
pub(super) struct ClipboardReader<C> {
    baseline: (u64, C),
    observed: C,
    worker: BackgroundPoll<(u64, C), ClipboardSample<C>>,
}

impl<C: Copy + Eq + Send + 'static> ClipboardReader<C> {
    pub(super) fn new(
        runtime: &ObserverRuntime,
        initial: C,
        mut read: impl FnMut(&mut C) -> Result<Option<String>> + Send + 'static,
    ) -> Self {
        Self {
            baseline: (0, initial),
            observed: initial,
            worker: BackgroundPoll::new(runtime, move || {
                let mut revision = 0;
                let mut cursor = initial;
                move |(next, baseline)| {
                    if revision != next {
                        revision = next;
                        cursor = baseline;
                    }
                    let text = read(&mut cursor);
                    ClipboardSample { cursor, text }
                }
            }),
        }
    }

    pub(super) fn reset(&mut self, baseline: C) {
        self.baseline = (self.baseline.0.wrapping_add(1), baseline);
        self.observed = baseline;
    }

    pub(super) fn unchanged(&self, current: C) -> bool {
        self.observed == current
    }

    pub(super) fn poll(&mut self) -> Result<Option<String>> {
        let Some(ClipboardSample { cursor, text }) = self.worker.poll(self.baseline) else {
            return Ok(None);
        };
        if matches!(text, Ok(Some(_))) {
            self.observed = cursor;
        }
        text
    }
}

impl<K: Copy + Eq + Send + 'static, T: Send + 'static> BackgroundPoll<K, T> {
    pub(super) fn new<F: FnMut(K) -> T>(
        runtime: &ObserverRuntime,
        init: impl FnOnce() -> F + Send + 'static,
    ) -> Self {
        let (requests, mut incoming) = mpsc::channel::<(K, oneshot::Sender<T>)>(1);
        // One task per observer keeps AX and COM objects on their owning thread.
        let mut task = JoinSet::new();
        task.spawn_blocking_on(
            move || {
                let mut sample = init();
                while let Some((key, reply)) = incoming.blocking_recv() {
                    if reply.is_closed() || reply.send(sample(key)).is_err() {
                        break;
                    }
                }
            },
            runtime.handle(),
        );
        Self {
            requests,
            pending: None,
            task,
        }
    }

    pub(super) fn poll(&mut self, key: K) -> Option<T> {
        if let Some(Err(error)) = self.task.try_join_next() {
            tracing::warn!(%error, "desktop observer failed");
        }
        if self.task.is_empty() {
            return None;
        }
        let result = if let Some((previous, response)) = &mut self.pending {
            let value = response.try_recv().ok()?;
            (*previous == key).then_some(value)
        } else {
            None
        };
        let (reply, response) = oneshot::channel();
        self.pending = self
            .requests
            .try_send((key, reply))
            .ok()
            .map(|()| (key, response));
        result
    }
}
