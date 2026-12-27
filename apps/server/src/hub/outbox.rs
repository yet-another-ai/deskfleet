//! Bounded socket delivery: refresh hints and ICE candidates never crowd out commands.
use deskfleet_protocol::control::ControlMessage;
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};
use tokio::sync::Notify;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SendError {
    Full,
    Closed,
}

pub(crate) enum Outbound {
    Message(Box<ControlMessage>),
    /// Fetch current grants and append the snapshot through the registration gate.
    Reconcile,
    /// Client invalidations overflowed; reconnect through the existing wire protocol.
    Reconnect,
}

struct State {
    commands: VecDeque<ControlMessage>,
    hints: VecDeque<ControlMessage>,
    candidates: VecDeque<ControlMessage>,
    reconnect: bool,
    reconcile: bool,
    reconciled_last: bool,
    commands_since_background: usize,
    hint_last: bool,
    receiver: bool,
    senders: usize,
}

struct Shared {
    state: Mutex<State>,
    capacity: usize,
    ready: Notify,
    space: Notify,
}

pub(crate) struct Sender(Arc<Shared>);
pub(crate) struct Receiver(Arc<Shared>);

pub(crate) fn channel(capacity: usize) -> (Sender, Receiver) {
    assert!(capacity > 0, "socket queue capacity must be positive");
    let shared = Arc::new(Shared {
        state: Mutex::new(State {
            commands: VecDeque::new(),
            hints: VecDeque::new(),
            candidates: VecDeque::new(),
            reconnect: false,
            reconcile: false,
            reconciled_last: false,
            commands_since_background: 0,
            hint_last: false,
            receiver: true,
            senders: 1,
        }),
        capacity,
        ready: Notify::new(),
        space: Notify::new(),
    });
    (Sender(shared.clone()), Receiver(shared))
}

impl Clone for Sender {
    fn clone(&self) -> Self {
        self.0
            .state
            .lock()
            .expect("socket queue lock poisoned")
            .senders += 1;
        Self(self.0.clone())
    }
}

impl Drop for Sender {
    fn drop(&mut self) {
        self.0
            .state
            .lock()
            .expect("socket queue lock poisoned")
            .senders -= 1;
        self.0.ready.notify_one();
    }
}

impl Sender {
    pub(crate) fn try_send(&self, message: ControlMessage) -> Result<(), SendError> {
        self.enqueue(message).map_err(|(error, _)| error)
    }

    /// Callers own the delivery deadline; waiting never retains a routing lock.
    pub(crate) async fn send(&self, mut message: ControlMessage) -> Result<(), SendError> {
        loop {
            let space = self.0.space.notified();
            tokio::pin!(space);
            space.as_mut().enable();
            match self.enqueue(message) {
                Ok(()) => return Ok(()),
                Err((SendError::Closed, _)) => return Err(SendError::Closed),
                Err((SendError::Full, pending)) => message = *pending,
            }
            space.await;
        }
    }

    pub(crate) fn request_reconciliation(&self) {
        let mut state = self.0.state.lock().expect("socket queue lock poisoned");
        if !state.receiver {
            return;
        }
        state.reconcile = true;
        drop(state);
        self.0.ready.notify_one();
    }

    fn enqueue(&self, message: ControlMessage) -> Result<(), (SendError, Box<ControlMessage>)> {
        let mut state = self.0.state.lock().expect("socket queue lock poisoned");
        if !state.receiver {
            return Err((SendError::Closed, Box::new(message)));
        }
        if is_hint(&message) {
            if !queue_hint(&mut state.hints, message, self.0.capacity) {
                // Only viewer notifications enter this queue. Reconnect that
                // viewer so existing clients reload every missed invalidation.
                // Retire the queue now: producers and blocked critical sends
                // must not continue feeding a socket that is about to close.
                state.receiver = false;
                state.reconnect = true;
                state.commands.clear();
                state.hints.clear();
                state.candidates.clear();
                state.reconcile = false;
                self.0.space.notify_waiters();
            }
        } else if is_candidate(&message) {
            // Extra ICE candidates are transient negotiation hints. A slow
            // viewer cannot make their delivery wait behind its command FIFO
            // or hold the shared cross-instance inbox for the critical deadline.
            if state.candidates.len() < self.0.capacity {
                state.candidates.push_back(message);
            }
        } else if matches!(message, ControlMessage::ReconcilePeers { .. }) {
            // Keep the first queued snapshot at its original FIFO position;
            // repeated reconciliations must not move it behind new requests.
            // A newer snapshot cannot replace it in place either: that would
            // move a later revocation ahead of an intervening peer offer.
            if has_snapshot(&state) {
                state.reconcile = true;
            } else {
                state.commands.push_back(message);
            }
        } else {
            let commands = state
                .commands
                .iter()
                .filter(|queued| !matches!(queued, ControlMessage::ReconcilePeers { .. }))
                .count();
            if commands >= self.0.capacity {
                return Err((SendError::Full, Box::new(message)));
            }
            state.commands.push_back(message);
        }
        drop(state);
        self.0.ready.notify_one();
        Ok(())
    }
}

impl Receiver {
    pub(crate) async fn recv(&mut self) -> Option<Outbound> {
        loop {
            let ready = self.0.ready.notified();
            tokio::pin!(ready);
            ready.as_mut().enable();
            match self.try_recv() {
                Ok(message) => return Some(message),
                Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => return None,
                Err(tokio::sync::mpsc::error::TryRecvError::Empty) => {}
            }
            ready.await;
        }
    }

    fn try_recv(&self) -> Result<Outbound, tokio::sync::mpsc::error::TryRecvError> {
        let mut state = self.0.state.lock().expect("socket queue lock poisoned");
        if state.reconnect {
            state.reconnect = false;
            return Ok(Outbound::Reconnect);
        }
        if !state.receiver {
            return Err(tokio::sync::mpsc::error::TryRecvError::Disconnected);
        }
        if state.reconcile && !state.reconciled_last && !has_snapshot(&state) {
            state.reconcile = false;
            state.reconciled_last = true;
            return Ok(Outbound::Reconcile);
        }
        // Give both background queues progress under sustained command traffic
        // while favoring revocation, peer state and RPC delivery.
        if state.commands_since_background >= 16
            && let Some(message) = take_background(&mut state)
        {
            return Ok(Outbound::Message(Box::new(message)));
        }
        if let Some(message) = state.commands.pop_front() {
            state.reconciled_last = false;
            state.commands_since_background = state.commands_since_background.saturating_add(1);
            self.0.space.notify_waiters();
            return Ok(Outbound::Message(Box::new(message)));
        }
        if state.reconcile {
            state.reconcile = false;
            state.reconciled_last = true;
            return Ok(Outbound::Reconcile);
        }
        if let Some(message) = take_background(&mut state) {
            return Ok(Outbound::Message(Box::new(message)));
        }
        Err(if state.senders == 0 {
            tokio::sync::mpsc::error::TryRecvError::Disconnected
        } else {
            tokio::sync::mpsc::error::TryRecvError::Empty
        })
    }
}

fn has_snapshot(state: &State) -> bool {
    state
        .commands
        .iter()
        .any(|message| matches!(message, ControlMessage::ReconcilePeers { .. }))
}

fn take_background(state: &mut State) -> Option<ControlMessage> {
    let message = if state.hint_last {
        state
            .candidates
            .pop_front()
            .or_else(|| state.hints.pop_front())
    } else {
        state
            .hints
            .pop_front()
            .or_else(|| state.candidates.pop_front())
    };
    if let Some(message) = &message {
        state.hint_last = is_hint(message);
        state.commands_since_background = 0;
    }
    message
}

impl Drop for Receiver {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().expect("socket queue lock poisoned");
        state.receiver = false;
        state.commands.clear();
        state.hints.clear();
        state.candidates.clear();
        drop(state);
        self.0.space.notify_waiters();
    }
}

fn is_hint(message: &ControlMessage) -> bool {
    matches!(
        message,
        ControlMessage::CatalogChanged { .. }
            | ControlMessage::TerminalsChanged { .. }
            | ControlMessage::MachinesChanged { .. }
            | ControlMessage::Presence { .. }
            | ControlMessage::GithubPullRequestChanged { .. }
    )
}

fn is_candidate(message: &ControlMessage) -> bool {
    matches!(message, ControlMessage::PeerEvent { event, .. } if event["kind"] == "iceCandidate")
}

/// Critical commands may wait for socket capacity; hints and ICE candidates do not.
pub(crate) fn waits_for_capacity(message: &ControlMessage) -> bool {
    !is_hint(message) && !is_candidate(message)
}

fn same_hint(previous: &ControlMessage, incoming: &ControlMessage) -> bool {
    match (previous, incoming) {
        (
            ControlMessage::CatalogChanged {
                team_id: a,
                machine_id: b,
                ..
            },
            ControlMessage::CatalogChanged {
                team_id: c,
                machine_id: d,
                ..
            },
        )
        | (
            ControlMessage::TerminalsChanged {
                team_id: a,
                machine_id: b,
            },
            ControlMessage::TerminalsChanged {
                team_id: c,
                machine_id: d,
            },
        )
        | (
            ControlMessage::Presence {
                team_id: a,
                machine_id: b,
                ..
            },
            ControlMessage::Presence {
                team_id: c,
                machine_id: d,
                ..
            },
        ) => a == c && b == d,
        (
            ControlMessage::MachinesChanged { team_id: a },
            ControlMessage::MachinesChanged { team_id: b },
        ) => a == b,
        (
            ControlMessage::GithubPullRequestChanged {
                owner: a_owner,
                repo: a_repo,
                head_owner: a_head,
                branch: a_branch,
            },
            ControlMessage::GithubPullRequestChanged {
                owner: b_owner,
                repo: b_repo,
                head_owner: b_head,
                branch: b_branch,
            },
        ) => {
            a_owner.eq_ignore_ascii_case(b_owner)
                && a_repo.eq_ignore_ascii_case(b_repo)
                && a_head.eq_ignore_ascii_case(b_head)
                && a_branch == b_branch
        }
        _ => false,
    }
}

// A short burst should refresh only the affected Sessions. Bound both the
// number of reads a burst can cause and the existing per-viewer hint queue.
const SESSION_HINTS_PER_MACHINE: usize = 8;

fn queue_hint(
    hints: &mut VecDeque<ControlMessage>,
    message: ControlMessage,
    capacity: usize,
) -> bool {
    if let ControlMessage::CatalogChanged { session_id, .. } = &message {
        let mut pending = 0;
        for previous in hints.iter().filter(|hint| same_hint(hint, &message)) {
            if let ControlMessage::CatalogChanged { session_id: id, .. } = previous
                && (id.is_none() || id == session_id)
            {
                return true;
            }
            pending += 1;
        }
        if pending > 0 && (session_id.is_none() || pending >= SESSION_HINTS_PER_MACHINE) {
            // Keep the machine-wide refresh at the first affected FIFO slot.
            let mut kept = false;
            hints.retain_mut(|hint| {
                if !same_hint(hint, &message) {
                    return true;
                }
                if let ControlMessage::CatalogChanged { session_id, .. } = hint {
                    *session_id = None;
                }
                !std::mem::replace(&mut kept, true)
            });
            return true;
        }
    } else if let Some(previous) = hints.iter_mut().find(|hint| same_hint(hint, &message)) {
        *previous = message;
        return true;
    }
    if hints.len() < capacity {
        hints.push_back(message);
        return true;
    }

    // Under pressure reclaim slots across *all* machines before reconnecting.
    // A burst on A must not crowd a distinct hint for B out of the queue.
    let mut compact = VecDeque::with_capacity(capacity);
    for hint in hints.drain(..).chain([message]) {
        if let Some(ControlMessage::CatalogChanged { session_id, .. }) =
            compact.iter_mut().find(|other| same_hint(other, &hint))
        {
            *session_id = None;
        } else if compact.len() < capacity {
            compact.push_back(hint);
        } else {
            return false;
        }
    }
    *hints = compact;
    true
}

#[cfg(test)]
#[path = "outbox_tests.rs"]
mod tests;

/// Existing routing tests inspect wire messages; reconciliation tests use the
/// real receiver to exercise the additional internal wakeup explicitly.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    pub(crate) struct Receiver(super::Receiver);
    pub(crate) fn channel(capacity: usize) -> (Sender, Receiver) {
        let (send, receive) = super::channel(capacity);
        (send, Receiver(receive))
    }
    impl Receiver {
        pub(crate) async fn recv(&mut self) -> Option<ControlMessage> {
            self.0.recv().await.map(wire)
        }
        pub(crate) fn try_recv(
            &mut self,
        ) -> Result<ControlMessage, tokio::sync::mpsc::error::TryRecvError> {
            self.0.try_recv().map(wire)
        }

        pub(crate) fn try_recv_outbound(
            &mut self,
        ) -> Result<Outbound, tokio::sync::mpsc::error::TryRecvError> {
            self.0.try_recv()
        }
    }
    fn wire(value: Outbound) -> ControlMessage {
        match value {
            Outbound::Message(message) => *message,
            Outbound::Reconcile => panic!("test socket must handle grant reconciliation"),
            Outbound::Reconnect => panic!("test socket must handle viewer reconnect"),
        }
    }
}
