//! WebRTC sends can wait for the peer lock. Keep one refresh in flight
//! and leave any later clipboard or focus changes with their source.

use std::sync::Arc;

use serde::Serialize;
use tokio::sync::watch;
use tokio::task::JoinSet;
use tokio::time::timeout;

use super::{INPUT_TIMEOUT, RefreshOutput, Result, TextInputFocus};
use crate::rtc::Peer;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum HostInputReply {
    Clipboard { text: String },
    TextInputFocus(TextInputFocus),
}

#[derive(Default)]
pub(super) struct Replies(JoinSet<()>);

impl Replies {
    pub(super) fn refresh(
        &mut self,
        peer: Option<&Arc<Peer>>,
        stop: &watch::Receiver<bool>,
        sample: impl FnOnce() -> Result<RefreshOutput>,
    ) -> Result<()> {
        if let Some(Err(error)) = self.0.try_join_next() {
            tracing::warn!(%error, "desktop input reply failed");
        }
        if !self.0.is_empty() {
            return Ok(());
        }
        let Some(peer) = peer else {
            return sample().map(|_| ());
        };
        // Wait for the first event or split channel to pin the reply route
        // before consuming a clipboard change from a legacy viewer.
        let Some(split) = peer.split_input_channels() else {
            return Ok(());
        };
        let (clipboard, focus) = sample()?;
        if clipboard.is_some() || (split && focus.is_some()) {
            let peer = Arc::clone(peer);
            self.send(stop.clone(), async move {
                if let Some(text) = clipboard {
                    let label = if split {
                        "deskfleet-clipboard"
                    } else {
                        "deskfleet-input"
                    };
                    emit(&peer, label, HostInputReply::Clipboard { text }).await;
                }
                if split && let Some(focus) = focus {
                    emit(
                        &peer,
                        "deskfleet-input",
                        HostInputReply::TextInputFocus(focus),
                    )
                    .await;
                }
            });
        }
        Ok(())
    }

    fn send(
        &mut self,
        mut stop: watch::Receiver<bool>,
        send: impl Future<Output = ()> + Send + 'static,
    ) {
        self.0.spawn(async move {
            tokio::select! {
                biased;
                _ = stop.wait_for(|stopped| *stopped) => {}
                result = timeout(INPUT_TIMEOUT, send) => {
                    if result.is_err() {
                        tracing::warn!("desktop input reply timed out");
                    }
                }
            }
        });
    }
}

async fn emit(peer: &Peer, label: &str, reply: HostInputReply) {
    if let Ok(payload) = serde_json::to_string(&reply)
        && let Err(error) = peer.send_text(label, &payload).await
    {
        tracing::debug!(%error, label, "desktop input reply unavailable");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn stalled_reply_leaves_new_changes_unconsumed_and_is_cancelled_on_stop() {
        let (stop, stopped) = watch::channel(false);
        let mut replies = Replies::default();
        let (started, ready) = tokio::sync::oneshot::channel();
        replies.send(stopped.clone(), async move {
            started.send(()).unwrap();
            std::future::pending().await
        });
        ready.await.unwrap();
        replies
            .refresh(None, &stopped, || panic!("consumed pending update"))
            .unwrap();
        stop.send_replace(true);
        timeout(std::time::Duration::from_secs(1), replies.0.join_next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}
