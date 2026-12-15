//! Reject individual oversized input messages before they reach the transport.

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::{MAX_DATA_MESSAGE_SIZE, Peer};
use serde_json::json;

use crate::{Error, protocol};

#[derive(Default)]
pub(crate) struct Sender {
    epoch: u64,
    motion: u64,
    clipboard: u64,
    paste_clipboard: u64,
    position: Option<(f64, f64)>,
    keys: std::collections::HashSet<String>,
    pending_motion: Option<String>,
    pending_clipboard: Option<String>,
}

impl Sender {
    fn encode(&mut self, event: &InputEvent) -> Result<String, Error> {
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
                if matches!(event, InputEvent::Key { code, pressed: true, .. } if code == "KeyV")
                    && self.paste_clipboard > 0
                    && ["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"]
                        .iter()
                        .any(|code| self.keys.contains(*code))
                {
                    packet["clipboard"] = json!(self.paste_clipboard);
                }
                packet
            }
        };
        let message = serde_json::to_string(&packet)?;
        if message.len() > MAX_DATA_MESSAGE_SIZE {
            return Err("desktop input message exceeds the data channel size limit".into());
        }
        match event {
            InputEvent::PointerMove { .. } => {}
            InputEvent::Clipboard { .. } => {
                self.clipboard += 1;
                self.paste_clipboard = self.clipboard;
            }
            _ => {
                self.epoch += 1;
                self.pending_motion = None;
                match event {
                    InputEvent::ReleaseAll => {
                        self.position = None;
                        self.keys.clear();
                        self.pending_clipboard = None;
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

    /// False rejects one oversized operation; transport failures remain fatal.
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
            InputEvent::Clipboard { .. } => self.pending_clipboard = Some(message),
            _ => peer.send_desktop_action(&message).await?,
        }
        self.flush(peer).await?;
        Ok(true)
    }

    pub(crate) fn pending(&self) -> bool {
        self.pending_motion.is_some() || self.pending_clipboard.is_some()
    }

    pub(crate) async fn flush(&mut self, peer: &Peer) -> Result<(), Error> {
        if let Some(message) = &self.pending_motion
            && peer.send_desktop_update(false, message).await?
        {
            self.pending_motion = None;
        }
        if let Some(message) = &self.pending_clipboard
            && peer.send_desktop_update(true, message).await?
        {
            self.pending_clipboard = None;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        sender.pending_clipboard = Some("discard".into());
        sender.encode(&InputEvent::ReleaseAll).unwrap();
        assert!(sender.keys.is_empty());
        assert!(sender.pending_clipboard.is_none());
        sender.encode(&key("MetaLeft")).unwrap();
        let paste: serde_json::Value =
            serde_json::from_str(&sender.encode(&key("KeyV")).unwrap()).unwrap();
        assert!(paste.get("clipboard").is_none());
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
