//! The viewer process owns ordered peer lifetimes behind one persistent UI.

use std::io::{self, BufRead};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, watch};
use tokio::time::timeout;

use crate::{Error, WindowEvent, WindowNotifier, input_queue, protocol, session};

const OUTPUT_TIMEOUT: Duration = Duration::from_secs(2);
const OUTPUT_CAPACITY: usize = 128;

#[derive(Clone)]
pub(crate) struct View {
    pub(crate) frames: session::Frames,
    pub(crate) input: input_queue::Sender,
    pub(crate) shutdown: watch::Sender<bool>,
    pub(crate) sink: protocol::Sink,
}

pub(crate) struct Host {
    pub(crate) view: View,
    output: mpsc::Sender<Option<String>>,
    writer: tokio::task::JoinHandle<io::Result<()>>,
    runtime: tokio::runtime::Runtime,
    session: tokio::task::JoinHandle<Result<(), Error>>,
}

impl Host {
    pub(crate) fn start(proxy: WindowNotifier) -> Result<Self, Error> {
        let frames = session::Frames::default();
        let (commands_tx, commands) = mpsc::channel(32);
        let (input, inputs) = input_queue::channel();
        let (shutdown, shutdown_rx) = watch::channel(false);
        let reader_proxy = proxy.clone();
        std::thread::Builder::new()
            .name("viewer control".into())
            .spawn(move || {
                for line in io::stdin().lock().lines() {
                    let parsed = line.map_err(|error| error.to_string()).and_then(|line| {
                        serde_json::from_str(&line).map_err(|error| error.to_string())
                    });
                    match parsed {
                        Ok(command) => {
                            if commands_tx.blocking_send(command).is_err() {
                                return;
                            }
                        }
                        Err(error) => {
                            let _ = reader_proxy.send_event(WindowEvent::Error(error));
                            return;
                        }
                    }
                }
                let _ = reader_proxy.send_event(WindowEvent::Close);
            })?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        let (output, lines) = mpsc::channel(OUTPUT_CAPACITY);
        let sink = output_sink(output.clone());
        let writer_proxy = proxy.clone();
        let writer = runtime.spawn(async move {
            let result = write_lines(tokio::io::stdout(), lines).await;
            if let Err(error) = &result {
                let _ = writer_proxy.send_event(WindowEvent::Error(error.to_string()));
            }
            result
        });
        let view = View {
            frames: Arc::clone(&frames),
            input,
            shutdown,
            sink: sink.clone(),
        };
        let session = runtime.spawn(async move {
            let result =
                session::run(commands, inputs, frames, proxy.clone(), shutdown_rx, sink).await;
            let event = match &result {
                Ok(()) => WindowEvent::Close,
                Err(error) => WindowEvent::Error(error.to_string()),
            };
            let _ = proxy.send_event(event);
            result
        });
        Ok(Self {
            view,
            output,
            writer,
            runtime,
            session,
        })
    }

    pub(crate) fn finish(self) -> Result<(), Error> {
        self.view.shutdown.send_replace(true);
        let result = self.runtime.block_on(async {
            let session = timeout(Duration::from_secs(5), self.session).await?;
            // The end marker comes after all accepted control messages. UI
            // callbacks may retain a sender until after the GPUI loop exits.
            let written = timeout(OUTPUT_TIMEOUT, async {
                let _ = self.output.send(None).await;
                self.writer.await
            })
            .await?;
            written??;
            session?
        });
        // A blocked OS stdout write may outlive the async writer timeout.
        self.runtime.shutdown_timeout(OUTPUT_TIMEOUT);
        result
    }
}

fn output_sink(sender: mpsc::Sender<Option<String>>) -> protocol::Sink {
    protocol::Sink::callback(Box::new(move |payload| {
        sender.try_send(Some(payload)).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => {
                io::Error::new(io::ErrorKind::WouldBlock, "viewer output queue full")
            }
            mpsc::error::TrySendError::Closed(_) => {
                io::Error::new(io::ErrorKind::BrokenPipe, "viewer output closed")
            }
        })
    }))
}

async fn write_lines(
    mut writer: impl AsyncWrite + Unpin,
    mut lines: mpsc::Receiver<Option<String>>,
) -> io::Result<()> {
    while let Some(line) = lines.recv().await {
        let closing = line.is_none();
        let mut bytes = line
            .unwrap_or_else(|| r#"{"type":"closed"}"#.to_owned())
            .into_bytes();
        bytes.push(b'\n');
        timeout(OUTPUT_TIMEOUT, async {
            writer.write_all(&bytes).await?;
            writer.flush().await
        })
        .await??;
        if closing {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;

    #[tokio::test]
    async fn single_writer_preserves_fifo_and_finishes_with_closed() {
        let (send, recv) = mpsc::channel(3);
        let sink = output_sink(send.clone());
        let (writer, mut reader) = tokio::io::duplex(128);
        sink.emit("first").unwrap();
        sink.clone().emit("second").unwrap();
        send.try_send(None).unwrap();
        assert_eq!(
            sink.emit("excess").unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        write_lines(writer, recv).await.unwrap();
        let mut output = String::new();
        reader.read_to_string(&mut output).await.unwrap();
        assert_eq!(output, "\"first\"\n\"second\"\n{\"type\":\"closed\"}\n");
    }

    #[tokio::test]
    async fn stalled_parent_cannot_hold_up_the_event_producer() {
        let (send, recv) = mpsc::channel(1);
        let (writer, _reader) = tokio::io::duplex(1);
        let sink = output_sink(send);
        sink.emit("blocked").unwrap();
        let result = write_lines(writer, recv).await.unwrap_err();
        assert_eq!(result.kind(), io::ErrorKind::TimedOut);
        assert_eq!(
            sink.emit("late").unwrap_err().kind(),
            io::ErrorKind::BrokenPipe
        );
    }
}
