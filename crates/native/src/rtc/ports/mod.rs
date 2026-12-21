//! Peer-owned TCP forwarding. The reserved DataChannel is consumed directly in
//! Rust, keeping socket bytes out of the signaling event broadcast and napi.

mod connection;
mod wire;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::io::ErrorKind;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::BytesMut;
use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, broadcast, mpsc, oneshot};
use tokio::task::JoinHandle;
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState};

use super::channels::MAX_BUFFERED_AMOUNT;
use super::{PeerError, PeerEvent, Result};
use connection::{Connection, Incoming};
use wire::{Frame, ResolvedTarget, Target};

pub const CHANNEL: &str = "deskfleet-ports";
const CHUNK_BYTES: usize = 60 * 1024;
const WINDOW_CHUNKS: usize = 32;
const WINDOW_ACK_BATCH: usize = 8;
const MAX_CONNECTIONS: usize = 64;
const COMMAND_CAPACITY: usize = 256;
// Budget one window plus lifecycle frames per socket in each priority queue so
// enqueue never blocks receive polling while the SCTP sender is backpressured.
const OUTBOUND_CTRL_CAPACITY: usize = MAX_CONNECTIONS * (WINDOW_CHUNKS + 4);
const OUTBOUND_DATA_CAPACITY: usize = MAX_CONNECTIONS * (WINDOW_CHUNKS + 4);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const SEND_TIMEOUT: Duration = Duration::from_secs(30);
const HAPPY_EYEBALLS_DELAY: Duration = Duration::from_millis(15);
const EPHEMERAL_BIND_ATTEMPTS: usize = 8;
const _: () = assert!(EPHEMERAL_BIND_ATTEMPTS > 0);
const LOOPBACK_UNKNOWN: u8 = 0;
const LOOPBACK_V4: u8 = 4;
const LOOPBACK_V6: u8 = 6;

fn error(message: &'static str) -> PeerError {
    PeerError::PortForwarding(message)
}

pub(super) fn validate_target(host: &str, port: u16) -> Result<()> {
    Target::new(host, port).map(|_| ())
}

#[derive(Clone, Copy)]
struct Deadline(Option<u64>);

impl Deadline {
    fn check(self) -> Result<()> {
        self.remaining().map(|_| ())
    }

    fn remaining(self) -> Result<Option<Duration>> {
        let Some(expires) = self.0 else {
            return Ok(None);
        };
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| error("system clock is before the Unix epoch"))?;
        let remaining_ms = u128::from(expires)
            .checked_sub(now.as_millis())
            .filter(|&ms| ms > 0)
            .ok_or_else(|| error("authorization expired"))?;
        let remaining_ms = u64::try_from(remaining_ms).unwrap_or(u64::MAX);
        Ok(Some(Duration::from_millis(remaining_ms)))
    }
}

struct LoopbackListener {
    v4: TcpListener,
    v6: Option<TcpListener>,
}

impl LoopbackListener {
    async fn bind(local_port: u16) -> std::io::Result<Self> {
        if local_port != 0 {
            let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, local_port)).await?;
            let v6 = match bind_ipv6_loopback(local_port) {
                Ok(listener) => Some(listener),
                Err(error) if error.kind() == ErrorKind::AddrInUse => return Err(error),
                Err(error) => {
                    tracing::debug!(
                        %error,
                        port = local_port,
                        "IPv6 loopback listener unavailable; falling back to 127.0.0.1"
                    );
                    None
                }
            };
            return Ok(Self { v4, v6 });
        }

        // Keep conflicting IPv4 listeners open during retries so the OS picks distinct ports.
        let mut rejected = Vec::new();
        let mut last_v4 = None;
        for _ in 0..EPHEMERAL_BIND_ATTEMPTS {
            let v4 = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
            let port = v4.local_addr()?.port();
            match bind_ipv6_loopback(port) {
                Ok(v6) => return Ok(Self { v4, v6: Some(v6) }),
                Err(error) if error.kind() == ErrorKind::AddrInUse => {
                    if let Some(previous) = last_v4.replace(v4) {
                        rejected.push(previous);
                    }
                }
                Err(error) => {
                    tracing::debug!(
                        %error,
                        port,
                        "IPv6 loopback listener unavailable; falling back to 127.0.0.1"
                    );
                    return Ok(Self { v4, v6: None });
                }
            }
        }
        let v4 = last_v4.expect("EPHEMERAL_BIND_ATTEMPTS > 0");
        tracing::warn!(
            port = v4.local_addr().map(|addr| addr.port()).unwrap_or(0),
            "could not bind matching IPv6 loopback port after retries; falling back to 127.0.0.1"
        );
        Ok(Self { v4, v6: None })
    }

    fn local_port(&self) -> std::io::Result<u16> {
        Ok(self.v4.local_addr()?.port())
    }

    async fn accept(&self) -> std::io::Result<TcpStream> {
        match &self.v6 {
            Some(v6) => tokio::select! {
                result = self.v4.accept() => result.map(|(socket, _)| socket),
                result = v6.accept() => result.map(|(socket, _)| socket),
            },
            None => self.v4.accept().await.map(|(socket, _)| socket),
        }
    }
}

fn bind_ipv6_loopback(port: u16) -> std::io::Result<TcpListener> {
    let socket = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP))?;
    socket.set_only_v6(true)?;
    #[cfg(unix)]
    socket.set_reuse_address(true)?;
    socket.set_nonblocking(true)?;
    let addr = SocketAddr::from((Ipv6Addr::LOCALHOST, port));
    socket.bind(&addr.into())?;
    socket.listen(128)?;
    let std_listener: std::net::TcpListener = socket.into();
    TcpListener::from_std(std_listener)
}

fn is_transient_accept_error(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        ErrorKind::ConnectionRefused
            | ErrorKind::ConnectionAborted
            | ErrorKind::ConnectionReset
            | ErrorKind::Interrupted
            | ErrorKind::WouldBlock
            | ErrorKind::TimedOut
    )
}

enum Role {
    Initiator {
        listener: LoopbackListener,
        target: Target,
    },
    Responder {
        deadline: Deadline,
    },
}

#[derive(Default)]
struct State {
    role: Option<Role>,
    started: bool,
    closed: bool,
    task: Option<JoinHandle<()>>,
    stop: Option<oneshot::Sender<()>>,
}

/// Shared only with the native peer's incoming-channel handler.
#[derive(Clone, Default)]
pub(super) struct Forwarding(Arc<Mutex<State>>);

impl Forwarding {
    pub(super) async fn enable(&self, expires_at_ms: u64) -> Result<()> {
        let deadline = Deadline(Some(expires_at_ms));
        deadline.check()?;
        self.configure(Role::Responder { deadline }).await
    }

    pub(super) async fn listen(&self, local_port: u16, host: &str, port: u16) -> Result<u16> {
        let target = Target::new(host, port)?;
        let listener = LoopbackListener::bind(local_port).await?;
        let actual_port = listener.local_port()?;
        self.configure(Role::Initiator { listener, target }).await?;
        Ok(actual_port)
    }

    async fn configure(&self, role: Role) -> Result<()> {
        let mut state = self.0.lock().await;
        if state.closed {
            return Err(PeerError::Closed);
        }
        if state.role.is_some() || state.started {
            return Err(error("already configured"));
        }
        state.role = Some(role);
        Ok(())
    }

    pub(super) async fn attach(
        &self,
        channel: Arc<dyn DataChannel>,
        events: broadcast::Sender<PeerEvent>,
    ) -> Result<()> {
        let mut state = self.0.lock().await;
        if state.closed {
            return Err(PeerError::Closed);
        }
        let role = state
            .role
            .take()
            .ok_or_else(|| error("channel is not authorized or already attached"))?;
        let (stop, stopped) = oneshot::channel();
        state.started = true;
        state.stop = Some(stop);
        state.task = Some(tokio::spawn(async move {
            let mut bridge = Bridge::new(role, Arc::clone(&channel));
            let result = tokio::select! {
                result = bridge.run(&events) => result,
                _ = stopped => Ok(()),
            };
            bridge.shutdown().await;
            if let Err(error) = result {
                let _ = events.send(PeerEvent::error(error.to_string()));
            }
            let _ = channel.close().await;
            let _ = events.send(PeerEvent::DataChannelClosed {
                label: CHANNEL.to_owned(),
            });
        }));
        Ok(())
    }

    pub(super) async fn close(&self) {
        let task = {
            let mut state = self.0.lock().await;
            state.closed = true;
            state.role.take();
            if let Some(stop) = state.stop.take() {
                let _ = stop.send(());
            }
            state.task.take()
        };
        if let Some(task) = task {
            let _ = task.await;
        }
    }
}

enum Command {
    Connected {
        id: u32,
        socket: std::io::Result<TcpStream>,
    },
    Frame(Frame),
    Done {
        id: u32,
        reset: bool,
    },
    TransportFailed(PeerError),
}

struct Task(JoinHandle<()>);

impl Drop for Task {
    fn drop(&mut self) {
        self.0.abort();
    }
}

struct PendingConnection {
    task: Task,
    buffered: Vec<Incoming>,
    data_chunks: usize,
    remote_fin: bool,
}

impl PendingConnection {
    fn new(task: JoinHandle<()>) -> Self {
        Self {
            task: Task(task),
            buffered: Vec::new(),
            data_chunks: 0,
            remote_fin: false,
        }
    }

    fn buffer(&mut self, value: Incoming) -> Result<()> {
        if self.remote_fin {
            return Err(error("data after half-close"));
        }
        match &value {
            Incoming::Data(_) => {
                if self.data_chunks >= WINDOW_CHUNKS {
                    return Err(error("receive window exceeded"));
                }
                self.data_chunks += 1;
            }
            Incoming::Fin => self.remote_fin = true,
        }
        self.buffered.push(value);
        Ok(())
    }
}

struct Bridge {
    listener: Option<LoopbackListener>,
    target: Option<Target>,
    deadline: Deadline,
    channel: Arc<dyn DataChannel>,
    connections: HashMap<u32, Connection>,
    connecting: HashMap<u32, PendingConnection>,
    preferred_loopback: Arc<AtomicU8>,
    commands: mpsc::Sender<Command>,
    receiver: mpsc::Receiver<Command>,
    outbound_ctrl: mpsc::Sender<Frame>,
    outbound_data: mpsc::Sender<Frame>,
    sender: Task,
    last_id: u32,
    opened: bool,
}

impl Bridge {
    fn new(role: Role, channel: Arc<dyn DataChannel>) -> Self {
        let (listener, target, deadline) = match role {
            Role::Initiator { listener, target } => (Some(listener), Some(target), Deadline(None)),
            Role::Responder { deadline } => (None, None, deadline),
        };
        let (commands, receiver) = mpsc::channel(COMMAND_CAPACITY);
        let (outbound_ctrl, mut outgoing_ctrl) = mpsc::channel::<Frame>(OUTBOUND_CTRL_CAPACITY);
        let (outbound_data, mut outgoing_data) = mpsc::channel::<Frame>(OUTBOUND_DATA_CAPACITY);
        let sender_channel = Arc::clone(&channel);
        let sender_commands = commands.clone();
        let sender = Task(tokio::spawn(async move {
            // Control frames must be able to cut in front of a Data/Fin send that is
            // waiting on DataChannel buffer space. Otherwise Window credits starve
            // behind large payloads once the 8 MiB send budget is saturated, and both
            // peers can stall until the send timeout.
            loop {
                let frame = tokio::select! {
                    biased;
                    frame = outgoing_ctrl.recv() => match frame {
                        Some(frame) => frame,
                        None => break,
                    },
                    frame = outgoing_data.recv() => match frame {
                        Some(frame) => frame,
                        None => break,
                    },
                };
                let result = if frame.is_control() {
                    send_frame(sender_channel.as_ref(), frame, deadline).await
                } else {
                    send_data_frame(sender_channel.as_ref(), frame, deadline, &mut outgoing_ctrl)
                        .await
                };
                if let Err(error) = result {
                    let _ = sender_commands.send(Command::TransportFailed(error)).await;
                    return;
                }
            }
        }));
        Self {
            listener,
            target,
            deadline,
            channel,
            connections: HashMap::new(),
            connecting: HashMap::new(),
            preferred_loopback: Arc::new(AtomicU8::new(LOOPBACK_UNKNOWN)),
            commands,
            receiver,
            outbound_ctrl,
            outbound_data,
            sender,
            last_id: 0,
            opened: false,
        }
    }

    async fn run(&mut self, events: &broadcast::Sender<PeerEvent>) -> Result<()> {
        // Wall-clock rechecks also cover a machine resuming after its grant expired.
        let mut expiry = tokio::time::interval(Duration::from_millis(250));
        if self.channel.ready_state().await? == RTCDataChannelState::Open {
            self.open(events);
        }
        loop {
            self.deadline.check()?;
            tokio::select! {
                _ = expiry.tick() => {},
                event = self.channel.poll() => match event {
                    Some(DataChannelEvent::OnOpen) => self.open(events),
                    Some(DataChannelEvent::OnMessage(message)) => {
                        self.deadline.check()?;
                        if !self.opened { return Err(error("message before channel open")); }
                        self.receive(Frame::decode(message.data.freeze(), message.is_string)?).await?;
                    }
                    Some(DataChannelEvent::OnClose) | None => return Ok(()),
                    Some(DataChannelEvent::OnError) => return Err(error("data channel failed")),
                    Some(_) => {},
                },
                socket = accept(self.listener.as_ref()), if self.opened && self.listener.is_some() => {
                    let socket = match socket {
                        Ok(socket) => socket,
                        Err(error) if is_transient_accept_error(&error) => {
                            tracing::debug!(%error, "ignoring transient local accept error");
                            continue;
                        }
                        Err(error) => return Err(error.into()),
                    };
                    self.deadline.check()?;
                    if self.connections.len() >= MAX_CONNECTIONS {
                        tracing::debug!(
                            active = self.connections.len(),
                            limit = MAX_CONNECTIONS,
                            "dropping forwarded connection: max connections reached"
                        );
                        continue;
                    }
                    if let Err(error) = socket.set_nodelay(true) {
                        tracing::debug!(%error, "dropping forwarded connection: set_nodelay failed");
                        continue;
                    }
                    self.last_id = self.last_id.checked_add(1).ok_or_else(|| error("connection IDs exhausted"))?;
                    let id = self.last_id;
                    self.send(Frame::Open(id, self.target.ok_or_else(|| error("missing target"))?))?;
                    self.connections.insert(id, Connection::start(id, socket, self.deadline, self.commands.clone()));
                },
                command = self.receiver.recv() => {
                    if let Some(command) = command { self.command(command).await?; }
                },
            }
        }
    }

    fn open(&mut self, events: &broadcast::Sender<PeerEvent>) {
        if !self.opened {
            self.opened = true;
            let _ = events.send(PeerEvent::DataChannelOpen {
                label: CHANNEL.to_owned(),
            });
        }
    }

    async fn receive(&mut self, frame: Frame) -> Result<()> {
        let id = frame.id();
        match frame {
            Frame::Open(_, target) => {
                if self.listener.is_some() || id <= self.last_id {
                    return Err(error("unexpected or reused connection ID"));
                }
                self.last_id = id;
                if self.connections.len() + self.connecting.len() >= MAX_CONNECTIONS {
                    return self.send(Frame::Reset(id));
                }
                let commands = self.commands.clone();
                let deadline = self.deadline;
                let preferred_loopback = Arc::clone(&self.preferred_loopback);
                let task = tokio::spawn(async move {
                    let socket = if deadline.check().is_err() {
                        Err(std::io::Error::new(
                            std::io::ErrorKind::PermissionDenied,
                            "authorization expired",
                        ))
                    } else {
                        connect_target(target, preferred_loopback.as_ref()).await
                    };
                    let _ = commands.send(Command::Connected { id, socket }).await;
                });
                self.connecting.insert(id, PendingConnection::new(task));
            }
            Frame::Reset(_) => {
                self.close_connection(id).await;
                self.connecting.remove(&id);
            }
            frame => {
                // Reset and completed sockets can have frames or credits already in flight.
                if let Some(connection) = self.connections.get_mut(&id) {
                    let result = match frame {
                        Frame::Data(_, data) => connection.receive(Incoming::Data(data)),
                        Frame::Fin(_) => connection.receive(Incoming::Fin),
                        Frame::Window(_, credits) => connection.window(credits),
                        Frame::Open(..) | Frame::Reset(_) => unreachable!(),
                    };
                    if result.is_err() {
                        self.close_connection(id).await;
                        self.send(Frame::Reset(id))?;
                    }
                } else if let Some(pending) = self.connecting.get_mut(&id) {
                    let result = match frame {
                        Frame::Data(_, data) => pending.buffer(Incoming::Data(data)),
                        Frame::Fin(_) => pending.buffer(Incoming::Fin),
                        Frame::Window(..) => Err(error("unexpected flow-control credit")),
                        Frame::Open(..) | Frame::Reset(_) => unreachable!(),
                    };
                    if result.is_err() {
                        self.connecting.remove(&id);
                        self.send(Frame::Reset(id))?;
                    }
                }
            }
        }
        Ok(())
    }

    async fn command(&mut self, command: Command) -> Result<()> {
        self.deadline.check()?;
        match command {
            Command::Connected { id, socket } => {
                let Some(pending) = self.connecting.remove(&id) else {
                    return Ok(());
                };
                match socket {
                    Ok(socket) => {
                        if let Err(error) = socket.set_nodelay(true) {
                            tracing::debug!(
                                %error,
                                id,
                                "resetting forwarded connection: set_nodelay failed"
                            );
                            return self.send(Frame::Reset(id));
                        }
                        let mut connection =
                            Connection::start(id, socket, self.deadline, self.commands.clone());
                        for item in pending.buffered {
                            if connection.receive(item).is_err() {
                                connection.task.abort();
                                let _ = (&mut connection.task).await;
                                return self.send(Frame::Reset(id));
                            }
                        }
                        self.connections.insert(id, connection);
                    }
                    Err(_) => self.send(Frame::Reset(id))?,
                }
            }
            Command::Frame(frame) => {
                if self.connections.contains_key(&frame.id()) {
                    self.send(frame)?;
                }
            }
            Command::Done { id, reset } => {
                if self.close_connection(id).await && reset {
                    self.send(Frame::Reset(id))?;
                }
            }
            Command::TransportFailed(error) => return Err(error),
        }
        Ok(())
    }

    fn send(&self, frame: Frame) -> Result<()> {
        self.deadline.check()?;
        let queue = if frame.is_control() {
            &self.outbound_ctrl
        } else {
            &self.outbound_data
        };
        queue
            .try_send(frame)
            .map_err(|_| error("outbound frame budget exceeded"))
    }

    async fn close_connection(&mut self, id: u32) -> bool {
        let Some(mut connection) = self.connections.remove(&id) else {
            return false;
        };
        connection.task.abort();
        let _ = (&mut connection.task).await;
        true
    }

    async fn shutdown(&mut self) {
        self.listener.take();
        self.sender.0.abort();
        let _ = (&mut self.sender.0).await;
        for (_, connection) in self.connections.drain() {
            connection.task.abort();
            // The socket halves are dropped before peer.close resolves.
            let mut connection = connection;
            let _ = (&mut connection.task).await;
        }
        for (_, mut pending) in self.connecting.drain() {
            pending.task.0.abort();
            let _ = (&mut pending.task.0).await;
        }
        self.receiver.close();
        while self.receiver.try_recv().is_ok() {}
    }
}

async fn connect_target(
    target: Target,
    preferred_loopback: &AtomicU8,
) -> std::io::Result<TcpStream> {
    let connect = async {
        match target.resolve() {
            ResolvedTarget::Single(addr) => TcpStream::connect(addr).await,
            ResolvedTarget::Localhost { v6, v4 } => {
                connect_localhost(v6, v4, preferred_loopback).await
            }
        }
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connect)
        .await
        .unwrap_or_else(|_| {
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "connect timed out",
            ))
        })
}

async fn connect_localhost(
    v6: SocketAddr,
    v4: SocketAddr,
    preferred_loopback: &AtomicU8,
) -> std::io::Result<TcpStream> {
    let cached = match preferred_loopback.load(Ordering::Relaxed) {
        LOOPBACK_V4 => Some((v4, v6, LOOPBACK_V6)),
        LOOPBACK_V6 => Some((v6, v4, LOOPBACK_V4)),
        _ => None,
    };
    if let Some((primary, fallback, fallback_family)) = cached {
        if let Ok(stream) = TcpStream::connect(primary).await {
            return Ok(stream);
        }
        return match TcpStream::connect(fallback).await {
            Ok(stream) => {
                preferred_loopback.store(fallback_family, Ordering::Relaxed);
                Ok(stream)
            }
            Err(error) => {
                preferred_loopback.store(LOOPBACK_UNKNOWN, Ordering::Relaxed);
                Err(error)
            }
        };
    }
    connect_happy_eyeballs(v6, v4, preferred_loopback).await
}

async fn connect_happy_eyeballs(
    v6: SocketAddr,
    v4: SocketAddr,
    preferred_loopback: &AtomicU8,
) -> std::io::Result<TcpStream> {
    let v6_connect = TcpStream::connect(v6);
    tokio::pin!(v6_connect);
    let delay = tokio::time::sleep(HAPPY_EYEBALLS_DELAY);
    tokio::pin!(delay);

    tokio::select! {
        res = &mut v6_connect => match res {
            Ok(stream) => {
                preferred_loopback.store(LOOPBACK_V6, Ordering::Relaxed);
                return Ok(stream);
            }
            Err(_) => {
                let stream = TcpStream::connect(v4).await?;
                preferred_loopback.store(LOOPBACK_V4, Ordering::Relaxed);
                return Ok(stream);
            }
        },
        _ = &mut delay => {}
    }

    let v4_connect = TcpStream::connect(v4);
    tokio::pin!(v4_connect);
    tokio::select! {
        res = &mut v6_connect => match res {
            Ok(stream) => {
                preferred_loopback.store(LOOPBACK_V6, Ordering::Relaxed);
                Ok(stream)
            }
            Err(_) => {
                let stream = v4_connect.await?;
                preferred_loopback.store(LOOPBACK_V4, Ordering::Relaxed);
                Ok(stream)
            }
        },
        res = &mut v4_connect => match res {
            Ok(stream) => {
                preferred_loopback.store(LOOPBACK_V4, Ordering::Relaxed);
                Ok(stream)
            }
            Err(_) => {
                let stream = v6_connect.await?;
                preferred_loopback.store(LOOPBACK_V6, Ordering::Relaxed);
                Ok(stream)
            }
        },
    }
}

fn send_timeout(deadline: Deadline) -> Result<Duration> {
    Ok(match deadline.remaining()? {
        Some(remaining) => remaining.min(SEND_TIMEOUT),
        None => SEND_TIMEOUT,
    })
}

async fn enqueue_frame(channel: &dyn DataChannel, frame: Frame, deadline: Deadline) -> Result<()> {
    deadline.check()?;
    channel.send(frame.encode()).await?;
    deadline.check()?;
    Ok(())
}

async fn send_frame(channel: &dyn DataChannel, frame: Frame, deadline: Deadline) -> Result<()> {
    match tokio::time::timeout(
        send_timeout(deadline)?,
        enqueue_frame(channel, frame, deadline),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => {
            deadline.check()?;
            Err(error("data channel send timed out"))
        }
    }
}

/// Sends a Data/Fin frame, but keeps draining `outbound_ctrl` while waiting for
/// DataChannel send capacity so Window/Open/Reset are not head-of-line blocked.
async fn send_data_frame(
    channel: &dyn DataChannel,
    frame: Frame,
    deadline: Deadline,
    outgoing_ctrl: &mut mpsc::Receiver<Frame>,
) -> Result<()> {
    debug_assert!(!frame.is_control());
    // Retain a reusable payload: `try_send` consumes the buffer on rejection.
    let bytes = frame.encode().freeze();
    let need = bytes.len();
    let send = async {
        // Never block inside `channel.send` for Data/Fin. A soft writable wake can
        // be followed by control-frame enqueues that push outstanding back over the
        // limit; a subsequent blocking data send would then stall without draining
        // newly queued Window credits, and saturated duplex peers deadlock.
        //
        // `writable` only means `outstanding < limit`, which can still be too full
        // for a CHUNK_BYTES payload. Retry with `try_send` and wait for either
        // control traffic or enough headroom — never busy-spin on writable alone.
        loop {
            deadline.check()?;
            while let Ok(ctrl) = outgoing_ctrl.try_recv() {
                enqueue_frame(channel, ctrl, deadline).await?;
            }
            match channel.try_send(BytesMut::from(bytes.as_ref())).await {
                Ok(()) => {
                    deadline.check()?;
                    return Ok(());
                }
                Err(webrtc::error::Error::ErrSendBufferFull) => {
                    wait_for_data_capacity(channel, need, deadline, outgoing_ctrl).await?;
                }
                Err(error) => return Err(error.into()),
            }
        }
    };
    match tokio::time::timeout(send_timeout(deadline)?, send).await {
        Ok(result) => result,
        Err(_) => {
            deadline.check()?;
            Err(error("data channel send timed out"))
        }
    }
}

async fn wait_for_data_capacity(
    channel: &dyn DataChannel,
    need: usize,
    deadline: Deadline,
    outgoing_ctrl: &mut mpsc::Receiver<Frame>,
) -> Result<()> {
    // `writable` resolves once outstanding is strictly below the soft send cap,
    // which can still leave too little room for `need`. Staying in that band and
    // re-awaiting `writable` returns immediately and falls into paced sleeps —
    // on Windows those are ~15.6 ms — which starves saturated duplex peers after
    // rtc 0.21.4 kept outstanding near the cap longer. Treat the soft zone
    // separately, and reset the sleep budget whenever outstanding drops.
    let mut short_spins = 0u32;
    let mut last_outstanding = usize::MAX;
    loop {
        deadline.check()?;
        while let Ok(ctrl) = outgoing_ctrl.try_recv() {
            short_spins = 0;
            enqueue_frame(channel, ctrl, deadline).await?;
        }
        let outstanding = channel.outstanding_bytes().await?;
        if outstanding == 0 || outstanding.saturating_add(need) <= MAX_BUFFERED_AMOUNT {
            return Ok(());
        }
        if outstanding < last_outstanding {
            short_spins = 0;
        }
        last_outstanding = outstanding;

        if outstanding >= MAX_BUFFERED_AMOUNT {
            // At or above the soft cap: `writable` parks until a byte frees up.
            tokio::select! {
                biased;
                ctrl = outgoing_ctrl.recv() => {
                    let Some(ctrl) = ctrl else {
                        channel.writable().await?;
                        pace_send_retry(&mut short_spins).await;
                        continue;
                    };
                    short_spins = 0;
                    enqueue_frame(channel, ctrl, deadline).await?;
                }
                result = channel.writable() => {
                    result?;
                    while let Ok(ctrl) = outgoing_ctrl.try_recv() {
                        short_spins = 0;
                        enqueue_frame(channel, ctrl, deadline).await?;
                    }
                }
            }
            continue;
        }

        // Soft zone: below the cap but not enough room for this chunk.
        // Do not await `writable` — it is already satisfied and would busy-spin.
        let yield_only = short_spins < 512;
        tokio::select! {
            biased;
            ctrl = outgoing_ctrl.recv() => {
                let Some(ctrl) = ctrl else {
                    pace_send_retry(&mut short_spins).await;
                    continue;
                };
                short_spins = 0;
                enqueue_frame(channel, ctrl, deadline).await?;
            }
            () = async {
                if yield_only {
                    tokio::task::yield_now().await;
                } else {
                    tokio::time::sleep(Duration::from_millis(1)).await;
                }
            } => {
                short_spins = short_spins.saturating_add(1);
            }
        }
    }
}

async fn pace_send_retry(short_spins: &mut u32) {
    *short_spins = short_spins.saturating_add(1);
    // Prefer yielding while the driver drains outstanding bytes. Sleep only when
    // outstanding is stuck so Windows' timer quantum does not throttle progress.
    if *short_spins <= 512 {
        tokio::task::yield_now().await;
    } else {
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
}

async fn accept(listener: Option<&LoopbackListener>) -> std::io::Result<TcpStream> {
    match listener {
        Some(listener) => listener.accept().await,
        None => std::future::pending().await,
    }
}
