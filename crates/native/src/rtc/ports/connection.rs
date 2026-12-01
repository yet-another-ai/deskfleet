//! Each socket owns two independent halves. Credits are returned only after a
//! received chunk has been written, so a slow TCP consumer stalls its sender.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bytes::{Bytes, BytesMut};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinHandle;

use super::wire::Frame;
use super::{CHUNK_BYTES, Command, Deadline, WINDOW_ACK_BATCH, WINDOW_CHUNKS, error};
use crate::rtc::Result;

pub(super) enum Incoming {
    Data(Bytes),
    Fin,
}

pub(super) struct Connection {
    pub(super) incoming: mpsc::Sender<Incoming>,
    pub(super) credits: Arc<Semaphore>,
    pub(super) outstanding: Arc<AtomicUsize>,
    pub(super) allowance: Arc<AtomicUsize>,
    pub(super) remote_fin: bool,
    pub(super) task: JoinHandle<()>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Connection {
    pub(super) fn start(
        id: u32,
        socket: TcpStream,
        deadline: Deadline,
        commands: mpsc::Sender<Command>,
    ) -> Self {
        let (incoming, receiver) = mpsc::channel(WINDOW_CHUNKS + 1);
        let credits = Arc::new(Semaphore::new(WINDOW_CHUNKS));
        let outstanding = Arc::new(AtomicUsize::new(0));
        let allowance = Arc::new(AtomicUsize::new(WINDOW_CHUNKS));
        let task = tokio::spawn(pump(
            id,
            socket,
            receiver,
            Arc::clone(&credits),
            Arc::clone(&outstanding),
            Arc::clone(&allowance),
            deadline,
            commands,
        ));
        Self {
            incoming,
            credits,
            outstanding,
            allowance,
            remote_fin: false,
            task,
        }
    }

    pub(super) fn window(&self, credits: u16) -> Result<()> {
        if credits == 0 {
            return Err(error("window credit must be nonzero"));
        }
        let count = usize::from(credits);
        self.outstanding
            .try_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                value.checked_sub(count)
            })
            .map_err(|_| error("unexpected flow-control credit"))?;
        self.credits.add_permits(count);
        Ok(())
    }

    pub(super) fn receive(&mut self, value: Incoming) -> Result<()> {
        if self.remote_fin {
            return Err(error("data after half-close"));
        }
        match &value {
            Incoming::Data(_) => {
                self.allowance
                    .try_update(Ordering::AcqRel, Ordering::Acquire, |value| {
                        value.checked_sub(1)
                    })
                    .map_err(|_| error("receive window exceeded"))?;
            }
            Incoming::Fin => self.remote_fin = true,
        }
        self.incoming
            .try_send(value)
            .map_err(|_| error("socket receive queue unavailable"))
    }
}

#[allow(clippy::too_many_arguments)]
async fn pump(
    id: u32,
    socket: TcpStream,
    mut incoming: mpsc::Receiver<Incoming>,
    credits: Arc<Semaphore>,
    outstanding: Arc<AtomicUsize>,
    allowance: Arc<AtomicUsize>,
    deadline: Deadline,
    commands: mpsc::Sender<Command>,
) {
    let (mut reader, mut writer) = socket.into_split();
    let read = async {
        let mut buf = BytesMut::with_capacity(CHUNK_BYTES);
        loop {
            let permit = credits
                .acquire()
                .await
                .map_err(|_| error("socket closed"))?;
            deadline.check()?;
            if buf.capacity() < CHUNK_BYTES {
                buf.reserve(CHUNK_BYTES);
            }
            let count = (&mut reader)
                .take(CHUNK_BYTES as u64)
                .read_buf(&mut buf)
                .await?;
            deadline.check()?;
            if count == 0 {
                commands
                    .send(Command::Frame(Frame::Fin(id)))
                    .await
                    .map_err(|_| error("peer closed"))?;
                return Ok::<_, crate::rtc::PeerError>(());
            }
            permit.forget();
            outstanding.fetch_add(1, Ordering::Release);
            let data = buf.split().freeze();
            commands
                .send(Command::Frame(Frame::Data(id, data)))
                .await
                .map_err(|_| error("peer closed"))?;
        }
    };
    let write = async {
        let mut pending_credits: u16 = 0;
        while let Some(value) = incoming.recv().await {
            deadline.check()?;
            match value {
                Incoming::Data(data) => {
                    let mut remaining = data.as_ref();
                    while !remaining.is_empty() {
                        deadline.check()?;
                        let count = writer.write(remaining).await?;
                        if count == 0 {
                            return Err(error("socket write returned zero"));
                        }
                        remaining = &remaining[count..];
                    }
                    deadline.check()?;
                    pending_credits += 1;
                    if usize::from(pending_credits) >= WINDOW_ACK_BATCH || incoming.is_empty() {
                        let returned = std::mem::take(&mut pending_credits);
                        allowance.fetch_add(usize::from(returned), Ordering::Release);
                        commands
                            .send(Command::Frame(Frame::Window(id, returned)))
                            .await
                            .map_err(|_| error("peer closed"))?;
                    }
                }
                Incoming::Fin => {
                    writer.shutdown().await?;
                    return Ok::<_, crate::rtc::PeerError>(());
                }
            }
        }
        Err(error("peer closed"))
    };
    let reset = tokio::try_join!(read, write).is_err();
    let _ = commands.send(Command::Done { id, reset }).await;
}
