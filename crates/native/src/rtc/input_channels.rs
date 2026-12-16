use std::sync::Arc;

use bytes::Bytes;
use rtc::data_channel::RTCDataChannelInit;

use super::channels::InputPayload;
use super::{Peer, Result, channels};

pub const DESKTOP_INPUT_CHANNEL: &str = "deskfleet-input";
pub const DESKTOP_POINTER_CHANNEL: &str = "deskfleet-pointer";
pub const DESKTOP_CLIPBOARD_CHANNEL: &str = "deskfleet-clipboard";

impl Peer {
    /// Reliable actions and clipboard are independent of disposable pointer positions.
    pub async fn create_desktop_input_channels(&self) -> Result<()> {
        self.create_data_channel(DESKTOP_INPUT_CHANNEL.into())
            .await?;
        self.create_data_channel(DESKTOP_CLIPBOARD_CHANNEL.into())
            .await?;
        let channel = self
            .pc
            .create_data_channel(
                DESKTOP_POINTER_CHANNEL,
                Some(RTCDataChannelInit {
                    ordered: false,
                    max_retransmits: Some(0),
                    ..Default::default()
                }),
            )
            .await?;
        if let Err(error) = channels::register(
            Arc::clone(&channel),
            &self.channels,
            &self.events,
            Arc::clone(&self.data_permits),
        )
        .await
        {
            channel.close().await?;
            return Err(error);
        }
        Ok(())
    }

    /// Return false while the previous position/update is in flight. The viewer retains only its latest replacement.
    pub async fn send_desktop_update(&self, clipboard: bool, text: &str) -> Result<bool> {
        self.send_update(clipboard, InputPayload::Text(text)).await
    }

    pub async fn send_desktop_update_data(&self, clipboard: bool, data: Bytes) -> Result<bool> {
        self.send_update(clipboard, InputPayload::Binary(data))
            .await
    }

    async fn send_update(&self, clipboard: bool, message: InputPayload<'_>) -> Result<bool> {
        self.ensure_open()?;
        channels::send_when_idle(
            &self.channels,
            if clipboard {
                DESKTOP_CLIPBOARD_CHANNEL
            } else {
                DESKTOP_POINTER_CHANNEL
            },
            message,
        )
        .await
    }

    /// Fail closed when reliable input exceeds its small budget, releasing held input on teardown.
    pub async fn send_desktop_action(&self, text: &str) -> Result<()> {
        self.ensure_open()?;
        channels::send_input(&self.channels, InputPayload::Text(text)).await
    }

    pub async fn send_desktop_action_data(&self, data: Bytes) -> Result<()> {
        self.ensure_open()?;
        channels::send_input(&self.channels, InputPayload::Binary(data)).await
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::time::Duration;

    use super::*;
    use crate::rtc::{PeerConfig, PeerEvent};

    async fn open_channels(peer: &Peer, remote: &Peer) {
        let mut waiting = HashSet::from([
            DESKTOP_INPUT_CHANNEL,
            DESKTOP_POINTER_CHANNEL,
            DESKTOP_CLIPBOARD_CHANNEL,
        ]);
        while !waiting.is_empty() {
            match peer.next_event().await.unwrap().unwrap() {
                PeerEvent::IceCandidate(Some(candidate)) => {
                    remote.add_ice_candidate(candidate).await.unwrap()
                }
                PeerEvent::DataChannelOpen { label } => {
                    waiting.remove(label.as_str());
                }
                PeerEvent::Error { message, .. } => panic!("{message}"),
                _ => {}
            }
        }
    }

    async fn expect_message(peer: &Peer, channel: &str, expected: &[u8], text: bool) {
        loop {
            match peer.next_event().await.unwrap().unwrap() {
                PeerEvent::Data {
                    label,
                    data,
                    is_string,
                } => {
                    assert_eq!(label, channel);
                    assert_eq!(data.as_ref(), expected);
                    assert_eq!(is_string, text);
                    return;
                }
                PeerEvent::Error { message, .. } => panic!("{message}"),
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn desktop_input_preserves_binary_frames_and_json_settings_over_loopback() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let viewer = Peer::new_loopback_for_test(PeerConfig::default(), false)
                .await
                .unwrap();
            let host = Peer::new_loopback_for_test(PeerConfig::default(), false)
                .await
                .unwrap();
            viewer.create_desktop_input_channels().await.unwrap();
            let answer = host
                .answer_offer(viewer.create_offer().await.unwrap())
                .await
                .unwrap();
            viewer.accept_answer(answer).await.unwrap();
            tokio::join!(open_channels(&viewer, &host), open_channels(&host, &viewer));

            let binary = Bytes::from_static(&[0x08, 0x01, 0x82, 0x01, 0x00]);
            viewer
                .send_desktop_action_data(binary.clone())
                .await
                .unwrap();
            expect_message(&host, DESKTOP_INPUT_CHANNEL, &binary, false).await;
            let settings = r#"{"type":"configure","requestId":1,"control":true,"audio":false}"#;
            viewer
                .send_text(DESKTOP_INPUT_CHANNEL, settings)
                .await
                .unwrap();
            expect_message(&host, DESKTOP_INPUT_CHANNEL, settings.as_bytes(), true).await;
            for (clipboard, channel) in [
                (false, DESKTOP_POINTER_CHANNEL),
                (true, DESKTOP_CLIPBOARD_CHANNEL),
            ] {
                while !viewer
                    .send_desktop_update_data(clipboard, binary.clone())
                    .await
                    .unwrap()
                {
                    tokio::task::yield_now().await;
                }
                expect_message(&host, channel, &binary, false).await;
            }
            viewer.close().await.unwrap();
            host.close().await.unwrap();
        })
        .await
        .expect("desktop input loopback timed out");
    }
}
