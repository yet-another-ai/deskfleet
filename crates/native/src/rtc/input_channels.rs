use std::sync::Arc;

use rtc::data_channel::RTCDataChannelInit;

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
        self.ensure_open()?;
        channels::send_text_when_idle(
            &self.channels,
            if clipboard {
                DESKTOP_CLIPBOARD_CHANNEL
            } else {
                DESKTOP_POINTER_CHANNEL
            },
            text,
        )
        .await
    }

    /// Fail closed when reliable input exceeds its small budget, releasing held input on teardown.
    pub async fn send_desktop_action(&self, text: &str) -> Result<()> {
        self.ensure_open()?;
        channels::send_input_text(&self.channels, text).await
    }
}
