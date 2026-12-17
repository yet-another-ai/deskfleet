use std::collections::HashMap;
use std::sync::Arc;

use bytes::{Bytes, BytesMut};
use tokio::sync::{Mutex, Semaphore, broadcast};
use tokio::task::JoinHandle;
use webrtc::data_channel::{DataChannel, DataChannelEvent, RTCDataChannelState};

use super::input_channels::{
    DESKTOP_CLIPBOARD_CHANNEL, DESKTOP_INPUT_CHANNEL, DESKTOP_POINTER_CHANNEL,
};
use super::{PeerError, PeerEvent, Result};

pub const MAX_DATA_MESSAGE_SIZE: usize = 65_536;
pub(super) const MAX_BUFFERED_AMOUNT: usize = 8 * 1024 * 1024;
pub(super) const DATA_EVENT_CAPACITY: usize = 2_048;

pub(super) struct Channel {
    pub(super) rtc: Arc<dyn DataChannel>,
    reader: JoinHandle<()>,
}

impl Drop for Channel {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

pub(super) type Channels = Arc<Mutex<HashMap<String, Channel>>>;

pub(super) async fn register(
    channel: Arc<dyn DataChannel>,
    channels: &Channels,
    events: &broadcast::Sender<PeerEvent>,
    data_permits: Arc<Semaphore>,
) -> Result<()> {
    let label = channel.label().await?;
    let mut map = channels.lock().await;
    if map.contains_key(&label) {
        return Err(PeerError::DuplicateDataChannel(label));
    }

    let reader_channel = Arc::clone(&channel);
    let weak_channels = Arc::downgrade(channels);
    let events = events.clone();
    let reader_label = label.clone();
    let reader = tokio::spawn(async move {
        while let Some(event) = reader_channel.poll().await {
            let event = match event {
                DataChannelEvent::OnOpen => PeerEvent::DataChannelOpen {
                    label: reader_label.clone(),
                },
                DataChannelEvent::OnClose => {
                    if let Some(channels) = weak_channels.upgrade() {
                        channels.lock().await.remove(&reader_label);
                    }
                    let _ = events.send(PeerEvent::DataChannelClosed {
                        label: reader_label.clone(),
                    });
                    return;
                }
                DataChannelEvent::OnMessage(message) => {
                    if message.data.len() > MAX_DATA_MESSAGE_SIZE {
                        PeerEvent::error(PeerError::MessageTooLarge.to_string())
                    } else {
                        let Ok(permit) = data_permits.acquire().await else {
                            break;
                        };
                        permit.forget();
                        if events
                            .send(PeerEvent::Data {
                                label: reader_label.clone(),
                                data: message.data.freeze(),
                                is_string: message.is_string,
                            })
                            .is_err()
                        {
                            data_permits.add_permits(1);
                            break;
                        }
                        continue;
                    }
                }
                DataChannelEvent::OnError => {
                    PeerEvent::error(format!("data channel error: {reader_label}"))
                }
                _ => continue,
            };
            let _ = events.send(event);
        }
        if let Some(channels) = weak_channels.upgrade() {
            channels.lock().await.remove(&reader_label);
        }
    });
    map.insert(
        label,
        Channel {
            rtc: channel,
            reader,
        },
    );
    Ok(())
}

async fn find(channels: &Channels, label: &str, size: usize) -> Result<Arc<dyn DataChannel>> {
    let channel = channels
        .lock()
        .await
        .get(label)
        .map(|channel| Arc::clone(&channel.rtc))
        .ok_or_else(|| PeerError::DataChannelNotOpen(label.to_owned()))?;
    if channel.ready_state().await? != RTCDataChannelState::Open {
        return Err(PeerError::DataChannelNotOpen(label.to_owned()));
    }
    if size > MAX_DATA_MESSAGE_SIZE {
        return Err(PeerError::MessageTooLarge);
    }
    Ok(channel)
}

fn send_error(error: webrtc::error::Error) -> PeerError {
    if matches!(error, webrtc::error::Error::ErrSendBufferFull) {
        PeerError::Backpressure
    } else {
        PeerError::WebRtc(error)
    }
}

pub(super) async fn send_data(channels: &Channels, label: &str, data: Bytes) -> Result<()> {
    let channel = find(channels, label, data.len()).await?;
    // Upstream checks the configured 8 MiB budget and enqueues under one lock,
    // including sends from concurrent callers.
    channel
        .try_send(BytesMut::from(data))
        .await
        .map_err(send_error)
}

pub(super) async fn send_data_when_writable(
    channels: &Channels,
    label: &str,
    data: Bytes,
) -> Result<()> {
    let channel = find(channels, label, data.len()).await?;
    channel.send(BytesMut::from(data)).await.map_err(send_error)
}

pub(super) async fn send_text(channels: &Channels, label: &str, text: &str) -> Result<()> {
    let channel = find(channels, label, text.len()).await?;
    channel.try_send_text(text).await.map_err(send_error)
}

pub(super) enum InputPayload<'a> {
    Text(&'a str),
    Binary(Bytes),
}

impl InputPayload<'_> {
    fn len(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Binary(data) => data.len(),
        }
    }

    async fn try_send(self, channel: &dyn DataChannel) -> Result<()> {
        match self {
            Self::Text(text) => channel.try_send_text(text).await,
            Self::Binary(data) => channel.try_send(BytesMut::from(data)).await,
        }
        .map_err(send_error)
    }
}

fn update_fits(clipboard: bool, outstanding: usize, message: &InputPayload<'_>) -> bool {
    if outstanding == 0 {
        return true;
    }
    if clipboard {
        return false;
    }
    // Outstanding bytes include unacknowledged SCTP DATA. Waiting for zero
    // serializes movement behind a delayed SACK. Budget about eight typical
    // positions without changing the window when the encoded coordinates shrink.
    let budget = match message {
        InputPayload::Binary(_) => 8 * 26,
        InputPayload::Text(_) => 8 * 96,
    };
    outstanding.saturating_add(message.len()) <= budget
}

/// The caller owns one replaceable pending value instead of adding a send FIFO.
pub(super) async fn send_update(
    channels: &Channels,
    clipboard: bool,
    message: InputPayload<'_>,
) -> Result<bool> {
    let label = if clipboard {
        DESKTOP_CLIPBOARD_CHANNEL
    } else {
        DESKTOP_POINTER_CHANNEL
    };
    let channel = match find(channels, label, message.len()).await {
        Ok(channel) => channel,
        Err(PeerError::DataChannelNotOpen(_)) => return Ok(false),
        Err(error) => return Err(error),
    };
    if !update_fits(clipboard, channel.outstanding_bytes().await?, &message) {
        return Ok(false);
    }
    match message.try_send(channel.as_ref()).await {
        Ok(()) => Ok(true),
        Err(PeerError::Backpressure) => Ok(false),
        Err(error) => Err(error),
    }
}

pub(super) async fn send_input(channels: &Channels, message: InputPayload<'_>) -> Result<()> {
    let channel = find(channels, DESKTOP_INPUT_CHANNEL, message.len()).await?;
    if channel
        .outstanding_bytes()
        .await?
        .saturating_add(message.len())
        > 64 * 1024
    {
        return Err(PeerError::Backpressure);
    }
    message.try_send(channel.as_ref()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_windows_account_for_variable_lengths_without_pipelining_clipboards() {
        let binary = InputPayload::Binary(Bytes::from_static(&[0; 24]));
        assert!(update_fits(false, 184, &binary));
        assert!(!update_fits(false, 185, &binary));
        let json = InputPayload::Text(&"x".repeat(101));
        assert!(update_fits(false, 667, &json));
        assert!(!update_fits(false, 668, &json));
        for message in [binary, json] {
            assert!(update_fits(true, 0, &message));
            assert!(!update_fits(true, 1, &message));
        }
    }
}
