//! Ordered input writes and independently received clipboard updates for
//! full-duplex input transports. The synchronous input worker never reads a socket.

use std::io;
use std::time::Duration;

use deskfleet_input::{InputError, MAX_CLIPBOARD_BYTES, Result};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::runtime::Handle;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::timeout;

const WRITE_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Clone)]
pub(crate) struct ClipboardSink(watch::Sender<(u64, Option<String>)>);

impl ClipboardSink {
    /// Capture this after receiving the first byte of a message. A clipboard
    /// write during the rest of the message must invalidate that older copy.
    pub(crate) fn revision(&self) -> u64 {
        self.0.borrow().0
    }

    pub(crate) fn publish(&self, revision: u64, text: String) {
        if text.is_empty() || text.len() > MAX_CLIPBOARD_BYTES {
            return;
        }
        self.0.send_if_modified(|(current, latest)| {
            if *current != revision {
                return false;
            }
            *latest = Some(text);
            true
        });
    }
}

pub(crate) struct InputSocket {
    runtime: Handle,
    writer: Option<Box<dyn AsyncWrite + Unpin + Send>>,
    reader: JoinSet<io::Result<()>>,
    sink: ClipboardSink,
    latest: watch::Receiver<(u64, Option<String>)>,
}

impl InputSocket {
    pub(crate) fn tcp<Fut>(
        stream: std::net::TcpStream,
        read: impl FnOnce(BufReader<tokio::net::tcp::OwnedReadHalf>, ClipboardSink) -> Fut,
    ) -> Result<Self>
    where
        Fut: Future<Output = io::Result<()>> + Send + 'static,
    {
        let runtime = Handle::try_current().map_err(platform)?;
        stream.set_nonblocking(true).map_err(platform)?;
        let socket = tokio::net::TcpStream::from_std(stream).map_err(platform)?;
        Ok(Self::new(runtime, socket.into_split(), read))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn unix<Fut>(
        stream: std::os::unix::net::UnixStream,
        read: impl FnOnce(BufReader<tokio::net::unix::OwnedReadHalf>, ClipboardSink) -> Fut,
    ) -> Result<Self>
    where
        Fut: Future<Output = io::Result<()>> + Send + 'static,
    {
        let runtime = Handle::try_current().map_err(platform)?;
        stream.set_nonblocking(true).map_err(platform)?;
        let socket = tokio::net::UnixStream::from_std(stream).map_err(platform)?;
        Ok(Self::new(runtime, socket.into_split(), read))
    }

    fn new<R, W, Fut>(
        runtime: Handle,
        (read_half, write_half): (R, W),
        read: impl FnOnce(BufReader<R>, ClipboardSink) -> Fut,
    ) -> Self
    where
        R: AsyncRead,
        W: AsyncWrite + Unpin + Send + 'static,
        Fut: Future<Output = io::Result<()>> + Send + 'static,
    {
        let (tx, latest) = watch::channel((0, None));
        let sink = ClipboardSink(tx);
        let mut reader = JoinSet::new();
        reader.spawn_on(read(BufReader::new(read_half), sink.clone()), &runtime);
        Self {
            runtime,
            writer: Some(Box::new(write_half)),
            reader,
            sink,
            latest,
        }
    }

    pub(crate) fn write(&mut self, bytes: &[u8]) -> Result<()> {
        let writer = self
            .writer
            .as_mut()
            .ok_or_else(|| platform("input socket closed"))?;
        // The dedicated input thread waits for this write before accepting
        // the next event. Never retry a timed-out or partially written frame.
        let result = self.runtime.block_on(async {
            timeout(WRITE_TIMEOUT, writer.write_all(bytes))
                .await
                .map_err(|_| platform("input socket write timed out"))?
                .map_err(platform)
        });
        if result.is_err() {
            self.writer = None;
            self.reader.abort_all();
        }
        result
    }

    /// Invalidate before sending so a fast reply on the other half of the
    /// socket cannot be lost. A failed write retires the socket altogether.
    pub(crate) fn begin_clipboard_write(&self) {
        self.sink.0.send_modify(|(revision, text)| {
            *revision = revision.wrapping_add(1);
            *text = None;
        });
    }

    pub(crate) fn clipboard_unchanged(&self) -> bool {
        let latest = self.latest.borrow();
        !latest.has_changed() || latest.1.is_none()
    }

    pub(crate) fn poll_clipboard(&mut self) -> Result<Option<String>> {
        let latest = self.latest.borrow_and_update();
        if latest.has_changed() && latest.1.is_some() {
            return Ok(latest.1.clone());
        }
        if let Some(result) = self.reader.try_join_next() {
            result.map_err(platform)?.map_err(platform)?;
        }
        Ok(None)
    }

    #[cfg(test)]
    pub(crate) fn wait_for_clipboard(&self) {
        let mut observer = self.latest.clone();
        self.runtime.block_on(async {
            timeout(
                Duration::from_secs(3),
                observer.wait_for(|(_, text)| text.is_some()),
            )
            .await
            .unwrap()
            .unwrap();
        });
    }
}

fn platform(error: impl std::fmt::Display) -> InputError {
    InputError::Platform(error.to_string())
}

#[cfg(test)]
pub(crate) fn test_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[test]
    fn timed_out_partial_write_closes_the_stream_before_any_later_event() {
        let runtime = test_runtime();
        let (client, mut server) = tokio::io::duplex(1);
        let mut socket = InputSocket::new(
            runtime.handle().clone(),
            tokio::io::split(client),
            |mut reader, _| async move { reader.read_u8().await.map(drop) },
        );
        assert!(socket.write(b"first").is_err());
        assert!(socket.write(b"second").is_err());
        let mut bytes = Vec::new();
        runtime.block_on(async {
            timeout(Duration::from_secs(2), server.read_to_end(&mut bytes))
                .await
                .unwrap()
                .unwrap();
        });
        assert_eq!(bytes, b"f");
    }

    #[test]
    fn writes_discard_queued_and_incomplete_copies_and_bursts_keep_only_the_latest() {
        let runtime = test_runtime();
        let (client, _server) = tokio::io::duplex(1);
        let mut socket = InputSocket::new(
            runtime.handle().clone(),
            tokio::io::split(client),
            |mut reader, _| async move { reader.read_u8().await.map(drop) },
        );
        let old = socket.sink.revision();
        socket.sink.publish(old, "old".into());
        assert!(!socket.clipboard_unchanged());
        socket.begin_clipboard_write();
        socket.sink.publish(old, "late".into());
        assert_eq!(socket.poll_clipboard().unwrap(), None);
        for i in 0..100 {
            socket.sink.publish(socket.sink.revision(), i.to_string());
        }
        assert_eq!(socket.poll_clipboard().unwrap().as_deref(), Some("99"));
        assert_eq!(socket.poll_clipboard().unwrap(), None);
    }
}
