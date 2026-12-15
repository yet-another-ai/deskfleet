//! Keep clipboard values alive until the paste actions referencing them can arrive.

use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::sync::Arc;

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::{MAX_DATA_MESSAGE_SIZE, Peer};
use serde_json::json;

use crate::{Error, protocol};

const MAX_PINNED_CLIPBOARDS: usize = 16;

struct PendingClipboard {
    sequence: u64,
    message: Arc<str>,
    pinned: bool,
}

#[derive(Default)]
pub(crate) struct Sender {
    epoch: u64,
    motion: u64,
    clipboard: u64,
    paste_clipboard: u64,
    position: Option<(f64, f64)>,
    keys: HashSet<String>,
    pending_motion: Option<String>,
    pending_clipboards: VecDeque<PendingClipboard>,
}

impl Sender {
    fn encode(&mut self, event: &InputEvent) -> Result<String, Error> {
        let paste = matches!(event, InputEvent::Key { code, pressed: true, .. } if code == "KeyV")
            && self.paste_clipboard > 0
            && ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"]
                .iter()
                .any(|code| self.keys.contains(*code));
        // Only a paste that actually references a queued value pins it. A value
        // already handed to the reliable clipboard channel needs no local copy.
        let pin = if paste {
            self.pending_clipboards
                .iter()
                .position(|pending| pending.sequence == self.paste_clipboard && !pending.pinned)
        } else {
            None
        };
        if pin.is_some()
            && self
                .pending_clipboards
                .iter()
                .filter(|pending| pending.pinned)
                .count()
                >= MAX_PINNED_CLIPBOARDS
        {
            // Reject before changing the reliable epoch or held-key state. Sending
            // this paste without its reference could paste an older remote value.
            return Err(
                "too many pending desktop clipboard pastes; try again after they finish".into(),
            );
        }
        let packet = match event {
            InputEvent::PointerMove { x, y } => {
                self.position = Some((*x, *y));
                self.motion += 1;
                json!({"type":"pointerMove", "x":x, "y":y, "epoch":self.epoch, "sequence":self.motion})
            }
            InputEvent::Clipboard { text } => {
                json!({"type":"clipboard", "text":text, "epoch":self.epoch, "sequence":self.clipboard + 1})
            }
            _ => {
                let mut packet = json!({"type":"input", "epoch":self.epoch + 1, "event":event});
                if matches!(event, InputEvent::Wheel { .. })
                    && let Some((x, y)) = self.position
                {
                    packet["pointer"] = json!({"x":x,"y":y});
                }
                if paste {
                    packet["clipboard"] = json!(self.paste_clipboard);
                }
                packet
            }
        };
        let message = serde_json::to_string(&packet)?;
        if message.len() > MAX_DATA_MESSAGE_SIZE {
            return Err("desktop input message exceeds the data channel size limit".into());
        }
        if let Some(index) = pin {
            self.pending_clipboards[index].pinned = true;
        }
        match event {
            InputEvent::PointerMove { .. } => {}
            InputEvent::Clipboard { .. } => {
                self.clipboard += 1;
                self.paste_clipboard = self.clipboard;
                // At most one unreferenced update exists, always at the tail.
                if self
                    .pending_clipboards
                    .back()
                    .is_some_and(|pending| !pending.pinned)
                {
                    self.pending_clipboards.pop_back();
                }
                self.pending_clipboards.push_back(PendingClipboard {
                    sequence: self.clipboard,
                    message: Arc::from(message.as_str()),
                    pinned: false,
                });
            }
            _ => {
                self.epoch += 1;
                self.pending_motion = None;
                match event {
                    InputEvent::ReleaseAll => {
                        self.position = None;
                        self.keys.clear();
                        self.pending_clipboards.retain(|pending| pending.pinned);
                        self.paste_clipboard = 0;
                    }
                    InputEvent::PointerButton { x, y, .. } => self.position = Some((*x, *y)),
                    InputEvent::Key { code, pressed, .. } => {
                        if *pressed {
                            self.keys.insert(code.clone());
                        } else {
                            self.keys.remove(code);
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok(message)
    }

    /// False rejects one oversized operation or excess paste; transport failures remain fatal.
    pub(crate) async fn send(&mut self, peer: &Peer, event: &InputEvent) -> Result<bool, Error> {
        let message = match self.encode(event) {
            Ok(message) => message,
            Err(error) => {
                protocol::emit(json!({"type":"inputError", "error":error.to_string()}))?;
                return Ok(false);
            }
        };
        match event {
            InputEvent::PointerMove { .. } => self.pending_motion = Some(message),
            InputEvent::Clipboard { .. } => {}
            _ => peer.send_desktop_action(&message).await?,
        }
        self.flush(peer).await?;
        Ok(true)
    }

    pub(crate) fn pending(&self) -> bool {
        self.pending_motion.is_some() || !self.pending_clipboards.is_empty()
    }

    pub(crate) async fn flush(&mut self, peer: &Peer) -> Result<(), Error> {
        if let Some(message) = &self.pending_motion
            && peer.send_desktop_update(false, message).await?
        {
            self.pending_motion = None;
        }
        self.flush_clipboards(|message| async move {
            Ok(peer.send_desktop_update(true, &message).await?)
        })
        .await
    }

    async fn flush_clipboards<F, SendResult>(&mut self, mut send: F) -> Result<(), Error>
    where
        F: FnMut(Arc<str>) -> SendResult + Send,
        SendResult: Future<Output = Result<bool, Error>> + Send,
    {
        while let Some(pending) = self.pending_clipboards.front() {
            if !send(Arc::clone(&pending.message)).await? {
                break;
            }
            self.pending_clipboards.pop_front();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::ready;

    fn key(code: &str, pressed: bool) -> InputEvent {
        InputEvent::Key {
            code: code.into(),
            pressed,
            repeat: false,
        }
    }

    fn clipboard(sender: &mut Sender, text: &str) {
        sender
            .encode(&InputEvent::Clipboard { text: text.into() })
            .unwrap();
    }

    fn packet(message: &str) -> serde_json::Value {
        serde_json::from_str(message).unwrap()
    }

    fn pending(sender: &Sender) -> Vec<(u64, String, bool)> {
        sender
            .pending_clipboards
            .iter()
            .map(|pending| {
                (
                    pending.sequence,
                    packet(&pending.message)["text"]
                        .as_str()
                        .unwrap()
                        .to_owned(),
                    pending.pinned,
                )
            })
            .collect()
    }

    #[test]
    fn reliable_actions_fence_motion_and_keep_wheel_position_after_a_dropped_move() {
        let mut sender = Sender::default();
        sender
            .encode(&InputEvent::PointerMove { x: 0.2, y: 0.3 })
            .unwrap();
        sender.pending_motion = Some("stale".into());
        let wheel: serde_json::Value = serde_json::from_str(
            &sender
                .encode(&InputEvent::Wheel {
                    delta_x: 0.,
                    delta_y: 40.,
                })
                .unwrap(),
        )
        .unwrap();
        assert_eq!(wheel["epoch"], 1);
        assert_eq!(wheel["pointer"], json!({"x":0.2,"y":0.3}));
        assert!(sender.pending_motion.is_none());
        sender.encode(&InputEvent::ReleaseAll).unwrap();
        let motion: serde_json::Value = serde_json::from_str(
            &sender
                .encode(&InputEvent::PointerMove { x: 0.8, y: 0.9 })
                .unwrap(),
        )
        .unwrap();
        assert_eq!(motion["epoch"], 2);
        assert_eq!(motion["sequence"], 2);
    }

    #[test]
    fn clipboard_barrier_applies_to_paste_chords_but_not_ordinary_typing() {
        let mut sender = Sender::default();
        sender
            .encode(&InputEvent::Clipboard {
                text: "hello".into(),
            })
            .unwrap();
        let key = |code: &str| InputEvent::Key {
            code: code.into(),
            pressed: true,
            repeat: false,
        };
        let typing: serde_json::Value =
            serde_json::from_str(&sender.encode(&key("KeyV")).unwrap()).unwrap();
        assert!(typing.get("clipboard").is_none());
        sender.encode(&key("MetaLeft")).unwrap();
        let paste: serde_json::Value =
            serde_json::from_str(&sender.encode(&key("KeyV")).unwrap()).unwrap();
        assert_eq!(paste["clipboard"], 1);
        clipboard(&mut sender, "discard");
        sender.encode(&InputEvent::ReleaseAll).unwrap();
        assert!(sender.keys.is_empty());
        assert_eq!(pending(&sender), [(1, "hello".into(), true)]);
        sender.encode(&key("MetaLeft")).unwrap();
        let paste: serde_json::Value =
            serde_json::from_str(&sender.encode(&key("KeyV")).unwrap()).unwrap();
        assert!(paste.get("clipboard").is_none());
    }

    #[test]
    fn newest_unreferenced_clipboard_coalesces_without_replacing_a_paste_value() {
        let mut sender = Sender::default();
        clipboard(&mut sender, "unreferenced A");
        clipboard(&mut sender, "unreferenced B");
        sender.encode(&key("KeyV", true)).unwrap();
        clipboard(&mut sender, "paste C");
        assert_eq!(pending(&sender), [(3, "paste C".into(), false)]);

        sender.encode(&key("ControlLeft", true)).unwrap();
        let paste = packet(&sender.encode(&key("KeyV", true)).unwrap());
        assert_eq!(paste["clipboard"], 3);
        clipboard(&mut sender, "unreferenced D");
        clipboard(&mut sender, "latest E");
        assert_eq!(
            pending(&sender),
            [(3, "paste C".into(), true), (5, "latest E".into(), false)]
        );
    }

    #[tokio::test]
    async fn backpressure_keeps_referenced_pastes_in_fifo_order_across_releases() {
        let mut sender = Sender::default();
        clipboard(&mut sender, "first paste");
        sender.encode(&key("ControlLeft", true)).unwrap();
        let first = packet(&sender.encode(&key("KeyV", true)).unwrap());
        // The mobile text path starts each paste with ReleaseAll. Its previous
        // paste's value must still survive while the clipboard channel is busy.
        sender.encode(&InputEvent::ReleaseAll).unwrap();
        clipboard(&mut sender, "second paste");
        sender.encode(&key("ControlLeft", true)).unwrap();
        let second = packet(&sender.encode(&key("KeyV", true)).unwrap());
        sender.flush_clipboards(|_| ready(Ok(false))).await.unwrap();
        assert_eq!(
            pending(&sender),
            [
                (1, "first paste".into(), true),
                (2, "second paste".into(), true)
            ]
        );
        clipboard(&mut sender, "unreferenced update");

        let mut delivered = Vec::new();
        sender
            .flush_clipboards(|message| {
                let accepted = delivered.is_empty();
                if accepted {
                    delivered.push(packet(&message));
                }
                ready(Ok(accepted))
            })
            .await
            .unwrap();
        assert_eq!(delivered[0]["sequence"], first["clipboard"]);
        assert_eq!(
            pending(&sender),
            [
                (2, "second paste".into(), true),
                (3, "unreferenced update".into(), false)
            ]
        );

        clipboard(&mut sender, "newest update");
        sender
            .flush_clipboards(|message| {
                delivered.push(packet(&message));
                ready(Ok(true))
            })
            .await
            .unwrap();
        assert_eq!(delivered[1]["sequence"], second["clipboard"]);
        assert_eq!(
            delivered
                .iter()
                .map(|value| value["text"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["first paste", "second paste", "newest update"]
        );
        assert!(!sender.pending());
    }

    #[tokio::test]
    async fn excess_distinct_paste_rejects_without_consuming_epoch_and_recovers_after_drain() {
        let mut sender = Sender::default();
        sender.encode(&key("ControlLeft", true)).unwrap();
        for index in 0..MAX_PINNED_CLIPBOARDS {
            clipboard(&mut sender, &index.to_string());
            sender.encode(&key("KeyV", true)).unwrap();
            sender.encode(&key("KeyV", false)).unwrap();
        }
        // Reusing an existing pin does not consume another distinct slot.
        assert_eq!(
            packet(&sender.encode(&key("KeyV", true)).unwrap())["clipboard"],
            16
        );
        sender.encode(&key("KeyV", false)).unwrap();
        clipboard(&mut sender, "seventeenth");
        assert_eq!(sender.pending_clipboards.len(), MAX_PINNED_CLIPBOARDS + 1);
        let before = sender.epoch;
        sender.pending_motion = Some("latest position".into());
        assert!(sender.encode(&key("KeyV", true)).is_err());
        assert_eq!(sender.epoch, before);
        assert!(!sender.keys.contains("KeyV"));
        assert_eq!(sender.paste_clipboard, 17);
        assert_eq!(sender.pending_motion.as_deref(), Some("latest position"));
        assert!(!sender.pending_clipboards.back().unwrap().pinned);

        let mut accepted = false;
        sender
            .flush_clipboards(|_| ready(Ok(!std::mem::replace(&mut accepted, true))))
            .await
            .unwrap();
        let paste = packet(&sender.encode(&key("KeyV", true)).unwrap());
        assert_eq!(paste["epoch"], before + 1);
        assert_eq!(paste["clipboard"], 17);
        assert!(
            sender
                .pending_clipboards
                .iter()
                .all(|pending| pending.pinned)
        );
        assert_eq!(sender.pending_clipboards.len(), MAX_PINNED_CLIPBOARDS);
    }

    #[tokio::test]
    async fn already_sent_clipboard_remains_referencable_without_a_pending_pin() {
        let mut sender = Sender::default();
        clipboard(&mut sender, "in the reliable channel");
        sender.flush_clipboards(|_| ready(Ok(true))).await.unwrap();
        sender.encode(&key("MetaRight", true)).unwrap();
        assert_eq!(
            packet(&sender.encode(&key("KeyV", true)).unwrap())["clipboard"],
            1
        );
        assert!(sender.pending_clipboards.is_empty());
    }

    #[test]
    fn rejected_synthetic_paste_releases_its_modifiers_and_preserves_earlier_pastes() {
        let mut sender = Sender::default();
        sender.encode(&key("ControlLeft", true)).unwrap();
        for index in 0..MAX_PINNED_CLIPBOARDS {
            clipboard(&mut sender, &index.to_string());
            sender.encode(&key("KeyV", true)).unwrap();
        }
        let events = crate::input_text::paste_events(
            "overflowing paste".into(),
            crate::input_text::PasteCode::ControlLeft,
            true,
        )
        .unwrap();
        let mut rejected = false;
        for event in events {
            let epoch = sender.epoch;
            if sender.encode(&event).is_err() {
                assert!(
                    matches!(event, InputEvent::Key { code, pressed: true, .. } if code == "KeyV")
                );
                assert_eq!(sender.epoch, epoch);
                assert!(sender.keys.contains("ControlLeft"));
                assert!(sender.keys.contains("ShiftLeft"));
                // Command::Text sends this separate accepted release on rejection.
                let release = packet(&sender.encode(&InputEvent::ReleaseAll).unwrap());
                assert_eq!(release["epoch"], epoch + 1);
                rejected = true;
                break;
            }
        }
        assert!(rejected);
        assert!(sender.keys.is_empty());
        assert_eq!(sender.paste_clipboard, 0);
        assert_eq!(sender.pending_clipboards.len(), MAX_PINNED_CLIPBOARDS);
        assert!(
            sender
                .pending_clipboards
                .iter()
                .all(|pending| pending.pinned)
        );
    }

    #[test]
    fn escaped_clipboard_rejection_does_not_reject_the_following_right_click() {
        for text in ["\n".repeat(32_768), "\u{1}".repeat(12_000)] {
            assert!(text.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES);
            assert!(
                Sender::default()
                    .encode(&InputEvent::Clipboard { text })
                    .is_err()
            );
            let click = InputEvent::PointerButton {
                button: 2,
                pressed: true,
                x: 0.5,
                y: 0.5,
            };
            let message = Sender::default().encode(&click).unwrap();
            let packet: serde_json::Value = serde_json::from_str(&message).unwrap();
            assert_eq!(
                serde_json::from_value::<InputEvent>(packet["event"].clone()).unwrap(),
                click
            );
        }
        assert!(
            Sender::default()
                .encode(&InputEvent::Clipboard {
                    text: "a".repeat(deskfleet_input::MAX_CLIPBOARD_BYTES),
                })
                .is_ok()
        );
    }
}
