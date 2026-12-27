//! Ephemeral per-process inboxes. Delivery is not a durable command retry queue.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::{
    sync::mpsc,
    task::JoinHandle,
    time::{Instant, MissedTickBehavior},
};

const POLL: Duration = Duration::from_millis(100);
const HEARTBEAT: Duration = Duration::from_secs(5);
const DATABASE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub(super) struct Cluster {
    pub(super) store: ControlStore,
    pub(super) id: String,
    healthy: Arc<AtomicBool>,
    /// Permanent process exit. Recovery must not recreate the node lease.
    stopped: Arc<AtomicBool>,
}
impl Cluster {
    pub(super) fn ready(&self) -> bool {
        self.healthy.load(Ordering::Acquire) && !self.stopped()
    }
    pub(super) fn stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }
    pub(super) fn ensure_ready(&self) -> Result<()> {
        if self.ready() {
            Ok(())
        } else {
            Err(ApiError::unavailable())
        }
    }
    pub(super) fn mark_unhealthy(&self) {
        self.healthy.store(false, Ordering::Release);
    }
    pub(super) fn mark_stopped(&self) {
        self.stopped.store(true, Ordering::Release);
        self.healthy.store(false, Ordering::Release);
    }
}
pub(crate) struct Router {
    handle: std::sync::Mutex<Option<JoinHandle<()>>>,
    stopped: Arc<AtomicBool>,
}
impl Router {
    fn take_handle(&self) -> Option<JoinHandle<()>> {
        self.handle
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }

    /// Stop inbox delivery and lease renewal. Idempotent with [`Drop`].
    pub(crate) fn abort(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(handle) = self.take_handle() {
            handle.abort();
        }
    }

    /// Abort the router task and wait for it to finish so recovery cannot
    /// re-register the node after shutdown releases it.
    pub(crate) async fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        if let Some(handle) = self.take_handle() {
            handle.abort();
            let _ = handle.await;
        }
    }
}
impl Drop for Router {
    fn drop(&mut self) {
        self.abort();
    }
}
pub(super) async fn connect(store: ControlStore) -> Result<(Hub, Router)> {
    let id = uuid::Uuid::new_v4().to_string();
    store.register_node(&id).await?;
    let stopped = Arc::new(AtomicBool::new(false));
    let hub = Hub {
        inner: Default::default(),
        registration: Default::default(),
        cluster: Some(Cluster {
            store,
            id,
            healthy: Arc::new(AtomicBool::new(true)),
            stopped: stopped.clone(),
        }),
    };
    let router = Router {
        handle: std::sync::Mutex::new(Some(tokio::spawn(run(hub.clone())))),
        stopped,
    };
    Ok((hub, router))
}
impl Hub {
    pub(super) async fn publish(&self, node: &str, envelope: &Envelope) -> Result<bool> {
        let cluster = self.cluster.as_ref().ok_or_else(ApiError::internal)?;
        cluster.ensure_ready()?;
        let payload = serde_json::to_value(envelope).map_err(|_| ApiError::internal())?;
        Ok(cluster.store.publish_node(node, &payload).await?)
    }
    pub(super) async fn broadcast(&self, envelope: Envelope) -> Result<()> {
        self.broadcast_batch(vec![envelope]).await
    }
    pub(super) async fn broadcast_batch(&self, envelopes: Vec<Envelope>) -> Result<()> {
        if let Some(cluster) = &self.cluster {
            cluster.ensure_ready()?;
            let payloads = envelopes
                .iter()
                .map(serde_json::to_value)
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|_| ApiError::internal())?;
            if let Err(error) = cluster.store.broadcast_nodes(&cluster.id, payloads).await {
                cluster.healthy.store(false, Ordering::Release);
                let _registration = self.registration.lock().await;
                self.fail_local().await;
                return Err(error.into());
            }
        }
        for envelope in envelopes {
            self.dispatch(envelope).await?;
        }
        Ok(())
    }
}
// Keep ownership renewal independent of the amount of work in one consumed
// inbox batch. Only an actual database/lease failure invalidates this node;
// an individual delivery failure does not describe the health of its sockets.
async fn run(hub: Hub) {
    let Some(cluster) = &hub.cluster else {
        return;
    };
    loop {
        if cluster.stopped() {
            return;
        }
        let result = async {
            if !cluster.ready() {
                if cluster.stopped() {
                    return Ok(());
                }
                let _registration = hub.registration.lock().await;
                if cluster.stopped() {
                    return Ok(());
                }
                // Every socket was fenced before recovery. Clear the old routes
                // and inbox before accepting registrations for the renewed node.
                database("release_node", cluster.store.release_node(&cluster.id)).await?;
                if cluster.stopped() {
                    return Ok(());
                }
                database("register_node", cluster.store.register_node(&cluster.id)).await?;
                if cluster.stopped() {
                    let _ = cluster.store.release_node(&cluster.id).await;
                    return Ok(());
                }
                cluster.healthy.store(true, Ordering::Release);
            }
            with_heartbeat(deliver(&hub), HEARTBEAT, || renew(&hub)).await
        }
        .await;
        if cluster.stopped() {
            return;
        }
        if let Err(error) = result {
            if cluster.healthy.swap(false, Ordering::AcqRel) {
                tracing::warn!(
                    code = %error.code,
                    "realtime database routing unavailable; closing local sockets before reconnecting"
                );
            }
            {
                let _registration = hub.registration.lock().await;
                hub.fail_local().await;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

async fn database<T>(
    operation: &'static str,
    future: impl std::future::Future<Output = deskfleet_control_store::Result<T>>,
) -> Result<T> {
    tokio::time::timeout(DATABASE_TIMEOUT, future)
        .await
        .map_err(|_| {
            tracing::warn!(operation, "realtime database operation timed out");
            ApiError::internal()
        })?
        .map_err(ApiError::from)
}

async fn renew(hub: &Hub) -> Result<()> {
    let cluster = hub.cluster.as_ref().ok_or_else(ApiError::internal)?;
    cluster.ensure_ready()?;
    // An uninterrupted renewal changes only the node lease, so it must not wait
    // behind request delivery's registration gate. If the lease did expire,
    // fence immediately; run() cancels delivery before taking that gate and
    // closing old sockets, then recovery clears any concurrently claimed route.
    if !database("heartbeat_node", cluster.store.heartbeat_node(&cluster.id)).await? {
        return Err(ApiError::unavailable());
    }
    hub.sweep().await;
    Ok(())
}

async fn deliver(hub: &Hub) -> Result<()> {
    // One bounded FIFO retains the order of all commands, grants and
    // revocations. Only stateless catalog and roster invalidations can pass
    // an occupied control sink. Presence carries state and stays ordered.
    // Client fan-out waits on per-socket delivery tasks so a stalled viewer
    // cannot head-of-line block daemon Request/Response on this node.
    let (tx, mut rx) = mpsc::channel::<OrderedDelivery>(32);
    let controls = async {
        while let Some(OrderedDelivery { envelope, fence }) = rx.recv().await {
            dispatch(hub, envelope).await;
            if let Some(fence) = fence {
                let _ = fence.send(());
            }
        }
    };
    tokio::select! {
        result = poll_inbox(hub, tx) => result,
        () = controls => Err(ApiError::internal()),
    }
}

struct OrderedDelivery {
    envelope: Envelope,
    fence: Option<oneshot::Sender<()>>,
}

async fn dispatch(hub: &Hub, envelope: Envelope) {
    // Delivery owns its individual sink deadlines and cleanup. An outer
    // timeout could lose a stalled-client revocation just before shutdown.
    if let Err(error) = hub.dispatch(envelope).await {
        tracing::warn!(code = %error.code, "realtime inbox delivery failed");
    }
}

async fn poll_inbox(hub: &Hub, controls: mpsc::Sender<OrderedDelivery>) -> Result<()> {
    let cluster = hub.cluster.as_ref().ok_or_else(ApiError::internal)?;
    let mut interval = tokio::time::interval(POLL);
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        cluster.ensure_ready()?;
        let messages = database(
            "take_node_messages",
            cluster.store.take_node_messages(&cluster.id, 128),
        )
        .await?;
        for message in messages {
            // The inbox is at-most-once. Isolate a bad/expired recipient or an
            // undeliverable response; callers retain their existing deadlines
            // and operation receipts rather than retrying consumed commands.
            let envelope = match serde_json::from_value(message) {
                Ok(envelope) => envelope,
                Err(_) => {
                    tracing::warn!("invalid realtime inbox envelope discarded");
                    continue;
                }
            };
            enqueue(hub, &controls, envelope).await?;
            tokio::task::yield_now().await;
        }
    }
}

async fn enqueue(
    hub: &Hub,
    controls: &mpsc::Sender<OrderedDelivery>,
    envelope: Envelope,
) -> Result<()> {
    if matches!(
        &envelope,
        Envelope::Notify {
            message: ControlMessage::CatalogChanged { .. }
                | ControlMessage::TerminalsChanged { .. }
                | ControlMessage::MachinesChanged { .. },
            ..
        }
    ) {
        dispatch(hub, envelope).await;
    } else {
        // Do not allow even a refresh to overtake logout or removal.
        let (fence, wait) = if matches!(envelope, Envelope::Disconnect { .. }) {
            let (tx, rx) = oneshot::channel();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        controls
            .send(OrderedDelivery { envelope, fence })
            .await
            .map_err(|_| ApiError::internal())?;
        if let Some(wait) = wait {
            wait.await.map_err(|_| ApiError::internal())?;
        }
    }
    Ok(())
}

/// Keep both futures alive across heartbeats: renewing a lease must not cancel
/// an envelope already removed from PostgreSQL or pause its delivery deadline.
async fn with_heartbeat<W, F, R>(work: W, heartbeat: Duration, mut renew: F) -> Result<()>
where
    W: std::future::Future<Output = Result<()>>,
    F: FnMut() -> R,
    R: std::future::Future<Output = Result<()>>,
{
    let keep_alive = async {
        let mut interval = tokio::time::interval_at(Instant::now() + heartbeat, heartbeat);
        interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            renew().await?;
        }
    };
    tokio::select! {
        result = work => result,
        result = keep_alive => result,
    }
}

#[cfg(test)]
#[path = "quint_itf/mod.rs"]
mod quint_itf;

#[cfg(test)]
#[path = "cluster_tests.rs"]
mod tests;
