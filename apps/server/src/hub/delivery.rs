use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

/// Bound in-flight critical deliveries per viewer socket. Overflow means the
/// socket is already deeper than its outbound command budget and should be
/// retired instead of stalling the shared cross-instance control consumer.
const CLIENT_DELIVERY_QUEUE: usize = 32;
const CRITICAL_SEND_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(super) struct ClientDelivery {
    queue: tokio::sync::mpsc::Sender<ControlMessage>,
    waiting: Arc<AtomicBool>,
}

/// Drain critical viewer messages on a dedicated task so a full outbound socket
/// can wait up to [`CRITICAL_SEND_TIMEOUT`] without head-of-line blocking other
/// clients or daemon `Request`/`Response` envelopes on this API node.
pub(super) fn spawn_client_delivery(
    sender: Sender,
    shutdown: watch::Sender<Option<u16>>,
) -> ClientDelivery {
    let (tx, mut rx) = tokio::sync::mpsc::channel(CLIENT_DELIVERY_QUEUE);
    let waiting = Arc::new(AtomicBool::new(false));
    let flag = waiting.clone();
    tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            flag.store(true, Ordering::Release);
            deliver_client(sender.clone(), shutdown.clone(), message).await;
            flag.store(false, Ordering::Release);
        }
    });
    ClientDelivery {
        queue: tx,
        waiting,
    }
}

fn enqueue_client(
    sender: &Sender,
    deliveries: &ClientDelivery,
    shutdown: &watch::Sender<Option<u16>>,
    message: ControlMessage,
) {
    // Hints and ICE candidates never wait on CRITICAL_SEND_TIMEOUT. Keep them
    // off the serial wait queue so a burst cannot saturate it or delay later
    // critical deliveries for this socket.
    if !outbox::waits_for_capacity(&message) {
        let _ = sender.try_send(message);
        return;
    }
    // When this socket already has a critical wait or queued waiters, keep later
    // critical messages in that FIFO so they cannot overtake on recovery.
    if deliveries.waiting.load(Ordering::Acquire)
        || deliveries.queue.capacity() < CLIENT_DELIVERY_QUEUE
    {
        if deliveries.queue.try_send(message).is_err() {
            tracing::warn!("client control delivery queue saturated");
            let _ = shutdown.send(Some(1012));
        }
        return;
    }
    let pending = message.clone();
    match sender.try_send(message) {
        Ok(()) | Err(outbox::SendError::Closed) => {}
        Err(outbox::SendError::Full) => {
            if deliveries.queue.try_send(pending).is_err() {
                tracing::warn!("client control delivery queue saturated");
                let _ = shutdown.send(Some(1012));
            }
        }
    }
}

/// Bound shutdown and renew safety-net database work below lease/heartbeat budgets.
const DATABASE_TIMEOUT: Duration = Duration::from_secs(5);

impl Hub {
    pub(super) async fn send_request(
        &self,
        machine: &str,
        connection: &str,
        message: ControlMessage,
    ) -> Result<()> {
        let _registration = self.registration.lock().await;
        self.send_current(machine, connection, message, None).await
    }

    #[tracing::instrument(skip_all, fields(registration_id = machine))]
    pub(crate) async fn reconcile_daemon(&self, machine: &str, connection: &str) -> Result<()> {
        // A peer offer must not overtake a snapshot that predates its grant.
        // The same gate also fences local connection replacement and routing recovery.
        let _registration = self.registration.lock().await;
        let cluster = self.cluster.as_ref().ok_or_else(ApiError::internal)?;
        cluster.ensure_ready()?;
        let peers = cluster.store.valid_machine_peers(machine).await?;
        self.send_current(
            machine,
            connection,
            ControlMessage::ReconcilePeers { peers },
            None,
        )
        .await
    }

    /// Caller holds registration through the database check and queue insertion.
    async fn send_current(
        &self,
        machine: &str,
        connection: &str,
        message: ControlMessage,
        expires_at: Option<i64>,
    ) -> Result<()> {
        if !self.is_current(machine, connection).await {
            return Err(ApiError::unavailable());
        }
        let routes = self.inner.lock().await;
        let daemon = routes
            .daemons
            .get(machine)
            .filter(|d| d.connection_id == connection)
            .ok_or_else(ApiError::unavailable)?;
        // A ready gated future can win the timeout poll after its deadline.
        // Check consumed envelopes again immediately before queue insertion.
        if expires_at.is_some_and(|expiry| expiry <= deskfleet_control_store::now_ms()) {
            return Err(timeout_error());
        }
        daemon
            .sender
            .try_send(message)
            .map_err(|error| match error {
                outbox::SendError::Full => ApiError::busy(),
                outbox::SendError::Closed => ApiError::unavailable(),
            })
    }
    pub(super) async fn dispatch(&self, envelope: Envelope) -> Result<()> {
        match envelope {
            Envelope::Request {
                source,
                registration_id,
                connection_id,
                expires_at,
                message,
            } => {
                let ControlMessage::Request { id, .. } = &message else {
                    return Err(ApiError::internal());
                };
                let id = id.clone();
                if expires_at <= deskfleet_control_store::now_ms() {
                    return Ok(());
                }
                self.inner.lock().await.forwarded.insert(
                    id.clone(),
                    Forwarded {
                        source: source.clone(),
                        registration_id: registration_id.clone(),
                        connection_id: connection_id.clone(),
                        expires_at,
                    },
                );
                // Expiry also bounds waiting for the registration gate and
                // route validation. Cancelling a consumed request must retire
                // its forwarding entry, without fencing a healthy machine.
                let remaining =
                    u64::try_from(expires_at.saturating_sub(deskfleet_control_store::now_ms()))
                        .unwrap_or_default();
                let delivered = if remaining == 0 {
                    Err(timeout_error())
                } else {
                    tokio::time::timeout(Duration::from_millis(remaining), async {
                        let _registration = self.registration.lock().await;
                        self.send_current(
                            &registration_id,
                            &connection_id,
                            message,
                            Some(expires_at),
                        )
                        .await
                    })
                    .await
                    .unwrap_or_else(|_| Err(timeout_error()))
                };
                if let Err(error) = delivered {
                    // Socket retirement can already own the reply.
                    let forwarded = self.inner.lock().await.forwarded.remove(&id);
                    if forwarded.is_some() {
                        self.publish(
                            &source,
                            &Envelope::Response {
                                id,
                                registration_id,
                                connection_id,
                                result: WireResult::from(Err(error)),
                            },
                        )
                        .await?;
                    }
                }
            }
            Envelope::Response {
                id,
                registration_id,
                connection_id,
                result,
            } => {
                let current = self
                    .route(&registration_id)
                    .await?
                    .is_some_and(|r| r.connection_id == connection_id);
                let mut routes = self.inner.lock().await;
                if routes.pending.get(&id).is_some_and(|p| {
                    p.registration_id == registration_id && p.connection_id == connection_id
                }) && let Some(pending) = routes.pending.remove(&id)
                {
                    let _ = pending.response.send(if current {
                        result.into_result()
                    } else {
                        Err(ApiError::unavailable())
                    });
                }
            }
            Envelope::Notify { audience, message } => {
                let deliveries = {
                    let routes = self.inner.lock().await;
                    routes
                        .clients
                        .iter()
                        .flat_map(|(login, clients)| {
                            clients
                                .values()
                                .filter(|client| audience.matches(login, &client.user_id))
                                .map(|client| {
                                    (
                                        client.sender.clone(),
                                        client.deliveries.clone(),
                                        client.shutdown.clone(),
                                    )
                                })
                        })
                        .collect::<Vec<_>>()
                };
                // Hand off critical waits to each viewer's serial delivery task.
                // A stalled socket waits up to CRITICAL_SEND_TIMEOUT there without
                // blocking other clients or daemon envelopes on this node.
                for (sender, deliveries, shutdown) in deliveries {
                    enqueue_client(&sender, &deliveries, &shutdown, message.clone());
                }
            }
            Envelope::Revoke { peers, reason } => {
                let deliveries = {
                    let routes = self.inner.lock().await;
                    let mut deliveries = Vec::new();
                    for peer in peers {
                        let source = crate::peers::mcp_port_source(&peer);
                        let message = ControlMessage::PeerRevoked {
                            peer_id: peer.peer_id.clone(),
                            reason: reason.clone(),
                        };
                        for daemon in routes.daemons.values().filter(|daemon| {
                            daemon.team_id == peer.team_id
                                && (daemon.public_machine_id == peer.target_machine.id
                                    || Some(daemon.public_machine_id.as_str()) == source)
                        }) {
                            if daemon.sender.try_send(message.clone())
                                == Err(outbox::SendError::Full)
                            {
                                // Revocation is already durable. Fetch a fresh grant
                                // snapshot through the ordered registration gate.
                                daemon.sender.request_reconciliation();
                            }
                        }
                        if source.is_some() {
                            continue;
                        }
                        for clients in routes.clients.values() {
                            for client in clients.values() {
                                if client.user_id == peer.actor.user_id {
                                    deliveries.push((
                                        client.sender.clone(),
                                        client.deliveries.clone(),
                                        client.shutdown.clone(),
                                        message.clone(),
                                    ));
                                }
                            }
                        }
                    }
                    deliveries
                };
                for (sender, deliveries, shutdown, message) in deliveries {
                    enqueue_client(&sender, &deliveries, &shutdown, message);
                }
            }
            Envelope::Disconnect { audience } => {
                let routes = self.inner.lock().await;
                if let Audience::Machine(machine) = &audience {
                    if let Some(daemon) = routes.daemons.get(machine) {
                        let _ = daemon.shutdown.send(Some(4403));
                    }
                } else {
                    for (login, clients) in &routes.clients {
                        for client in clients.values() {
                            if audience.matches(login, &client.user_id) {
                                let _ = client.shutdown.send(Some(4401));
                            }
                        }
                    }
                }
            }
            Envelope::Replace {
                registration_id,
                connection_id,
            } => {
                // Retire waiters even when this process never owned the socket:
                // a sibling may have forwarded the RPC to a now-replaced route.
                let forwarded = {
                    let mut routes = self.inner.lock().await;
                    let forwarded = routes.retire_connection(&registration_id, &connection_id);
                    if routes
                        .daemons
                        .get(&registration_id)
                        .is_some_and(|daemon| daemon.connection_id == connection_id)
                    {
                        let daemon = routes
                            .daemons
                            .remove(&registration_id)
                            .expect("current daemon was checked under the routes lock");
                        let _ = daemon.shutdown.send(Some(1012));
                    }
                    forwarded
                };
                self.fail_forwarded_requests(forwarded).await;
            }
        }
        Ok(())
    }
    pub(super) async fn remove_local_daemon(&self, machine: &str, connection: &str) -> bool {
        let forwarded = {
            let mut routes = self.inner.lock().await;
            if routes
                .daemons
                .get(machine)
                .is_none_or(|d| d.connection_id != connection)
            {
                return false;
            }
            let daemon = routes
                .daemons
                .remove(machine)
                .expect("current daemon was checked under the routes lock");
            routes.retire_daemon(machine, daemon)
        };
        self.fail_forwarded_requests(forwarded).await;
        true
    }
    pub(super) async fn fail_forwarded_requests(&self, forwarded: Vec<(String, Forwarded)>) {
        for (id, pending) in forwarded {
            let reply = Envelope::Response {
                id,
                registration_id: pending.registration_id,
                connection_id: pending.connection_id,
                result: WireResult::from(Err(ApiError::unavailable())),
            };
            if self.publish(&pending.source, &reply).await.is_err() {
                tracing::warn!("cross-instance disconnect response delivery failed");
            }
        }
    }
    pub(super) async fn fail_local(&self) {
        let mut routes = self.inner.lock().await;
        for (_, daemon) in routes.daemons.drain() {
            let _ = daemon.shutdown.send(Some(1012));
        }
        for (_, clients) in routes.clients.drain() {
            for client in clients.into_values() {
                let _ = client.shutdown.send(Some(1012));
            }
        }
        for (_, pending) in routes.pending.drain() {
            let _ = pending.response.send(Err(ApiError::unavailable()));
        }
        routes.forwarded.clear();
    }

    /// Close local control sockets, drop this process's PostgreSQL node lease,
    /// then best-effort notify siblings about replaced daemon routes.
    pub(crate) async fn shutdown(&self) {
        // Refuse new registrations immediately while Actix may still accept sockets.
        if let Some(cluster) = &self.cluster {
            cluster.mark_stopped();
        }
        let replacements = {
            let _registration = self.registration.lock().await;
            let mut routes = self.inner.lock().await;
            let replacements = routes
                .daemons
                .iter()
                .map(|(registration_id, daemon)| {
                    (registration_id.clone(), daemon.connection_id.clone())
                })
                .collect::<Vec<_>>();
            for (_, daemon) in routes.daemons.drain() {
                let _ = daemon.shutdown.send(Some(1012));
            }
            for (_, clients) in routes.clients.drain() {
                for client in clients.into_values() {
                    let _ = client.shutdown.send(Some(1012));
                }
            }
            for (_, pending) in routes.pending.drain() {
                let _ = pending.response.send(Err(ApiError::unavailable()));
            }
            routes.forwarded.clear();
            replacements
        };
        let Some(cluster) = &self.cluster else {
            return;
        };
        // Release the lease before optional sibling notify so a slow broadcast
        // cannot consume the container stop grace window.
        match tokio::time::timeout(DATABASE_TIMEOUT, cluster.store.release_node(&cluster.id)).await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(
                error = %error,
                "failed to release realtime node during shutdown"
            ),
            Err(_) => tracing::warn!("timed out releasing realtime node during shutdown"),
        }
        if replacements.is_empty() {
            return;
        }
        let payloads = replacements
            .into_iter()
            .filter_map(|(registration_id, connection_id)| {
                serde_json::to_value(Envelope::Replace {
                    registration_id,
                    connection_id,
                })
                .ok()
            })
            .collect::<Vec<_>>();
        // Bypass broadcast_batch: cluster is already stopped, so ensure_ready fails.
        match tokio::time::timeout(
            DATABASE_TIMEOUT,
            cluster.store.broadcast_nodes(&cluster.id, payloads),
        )
        .await
        {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(
                error = %error,
                "failed to broadcast daemon route retirement during shutdown"
            ),
            Err(_) => {
                tracing::warn!("timed out broadcasting daemon route retirement during shutdown")
            }
        }
    }

    pub(super) async fn sweep(&self) {
        let now = deskfleet_control_store::now_ms();
        let targets = {
            let mut routes = self.inner.lock().await;
            routes
                .pending
                .retain(|_, pending| !pending.response.is_closed());
            routes
                .forwarded
                .retain(|_, pending| pending.expires_at > now);
            routes
                .pending
                .iter()
                .map(|(id, pending)| {
                    (
                        id.clone(),
                        pending.registration_id.clone(),
                        pending.node_id.clone(),
                        pending.connection_id.clone(),
                    )
                })
                .collect::<Vec<_>>()
        };
        if targets.is_empty() || self.cluster.is_none() {
            return;
        }
        let machines = targets
            .iter()
            .map(|(_, registration_id, _, _)| registration_id.clone())
            .collect::<Vec<_>>();
        // Bound the safety-net query so a slow pool cannot delay lease renewal.
        let Ok(Ok(current)) =
            tokio::time::timeout(DATABASE_TIMEOUT, self.machine_routes(&machines)).await
        else {
            return;
        };
        let mut routes = self.inner.lock().await;
        for (id, registration_id, node_id, connection_id) in targets {
            let still_current = current.get(&registration_id).is_some_and(|route| {
                route.node_id == node_id && route.connection_id == connection_id
            });
            if still_current {
                continue;
            }
            if let Some(pending) = routes.pending.remove(&id) {
                if pending.registration_id == registration_id
                    && pending.node_id == node_id
                    && pending.connection_id == connection_id
                {
                    let _ = pending.response.send(Err(ApiError::unavailable()));
                } else {
                    routes.pending.insert(id, pending);
                }
            }
        }
    }
}

impl Routes {
    pub(super) fn retire_connection(
        &mut self,
        registration_id: &str,
        connection_id: &str,
    ) -> Vec<(String, Forwarded)> {
        for (_, pending) in self.pending.extract_if(|_, request| {
            request.registration_id == registration_id && request.connection_id == connection_id
        }) {
            let _ = pending.response.send(Err(ApiError::unavailable()));
        }
        self.forwarded
            .extract_if(|_, request| {
                request.registration_id == registration_id && request.connection_id == connection_id
            })
            .collect()
    }

    pub(super) fn retire_daemon(
        &mut self,
        registration_id: &str,
        daemon: Daemon,
    ) -> Vec<(String, Forwarded)> {
        let _ = daemon.shutdown.send(Some(1012));
        self.retire_connection(registration_id, &daemon.connection_id)
    }
}

async fn deliver_client(
    sender: Sender,
    shutdown: watch::Sender<Option<u16>>,
    message: ControlMessage,
) {
    if tokio::time::timeout(CRITICAL_SEND_TIMEOUT, sender.send(message))
        .await
        .is_err()
    {
        // Only a critical sink that remains stalled loses its own signaling
        // socket. Refresh traffic has a separate, coalescing budget.
        tracing::warn!("client control delivery stalled");
        let _ = shutdown.send(Some(1012));
    }
}

impl Audience {
    fn matches(&self, login: &str, user: &str) -> bool {
        match self {
            Self::Login(id) => id == login,
            Self::Users(ids) => ids.iter().any(|id| id == user),
            Self::Machine(_) => false,
        }
    }
}
