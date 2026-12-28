//! Keep clipboard values alive until the paste actions referencing them can arrive.

use std::collections::{HashSet, VecDeque};
use std::future::Future;
use std::time::{Duration, Instant};

use bytes::Bytes;
use deskfleet_input::InputEvent;
use deskfleet_native::rtc::Peer;
use serde_json::json;

use crate::Error;
use crate::protocol::InputProtocol;

mod encoding;
#[path = "generated/deskfleet.desktop.v1.rs"]
mod proto;

const MAX_PINNED_CLIPBOARDS: usize = 16;
// Keep high-polling mice from filling the SCTP window in one event burst.
const MOTION_INTERVAL: Duration = Duration::from_millis(8);

struct PendingClipboard {
    sequence: u64,
    message: Bytes,
    pinned: bool,
}

#[derive(Default)]
pub(crate) struct Sender {
    protocol: InputProtocol,
    epoch: u64,
    motion: u64,
    clipboard: u64,
    paste_clipboard: u64,
    position: Option<(f64, f64)>,
    keys: HashSet<String>,
    pending_motion: Option<Bytes>,
    next_motion: Option<Instant>,
    pending_clipboards: VecDeque<PendingClipboard>,
}

impl Sender {
    pub(crate) fn new(protocol: InputProtocol) -> Self {
        Self {
            protocol,
            ..Self::default()
        }
    }

    pub(crate) fn protocol(&self) -> InputProtocol {
        self.protocol
    }

    fn encode(&mut self, event: &InputEvent) -> Result<Bytes, Error> {
        if let InputEvent::Clipboard { text } = event
            && (text.is_empty() || text.len() > deskfleet_input::MAX_CLIPBOARD_BYTES)
        {
            return Err("desktop clipboard text is empty or exceeds the byte limit".into());
        }
        if let InputEvent::Text { text } = event {
            if self.protocol != InputProtocol::ProtobufV1 {
                return Err("direct desktop text injection requires protobuf-v1".into());
            }
            if text.is_empty()
                || text.len() > deskfleet_input::MAX_TEXT_BYTES
                || text.contains('\0')
            {
                return Err(
                    "desktop text input is empty, contains NUL, or exceeds the byte limit".into(),
                );
            }
        }
        if self.protocol == InputProtocol::JsonSingle {
            // A single ordered stream needs neither motion fences nor paste barriers.
            return encoding::single(event);
        }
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
        let (epoch, sequence) = match event {
            InputEvent::PointerMove { .. } => (self.epoch, Some(self.motion + 1)),
            InputEvent::Clipboard { .. } => (self.epoch, Some(self.clipboard + 1)),
            _ => (self.epoch + 1, None),
        };
        let packet = encoding::Packet {
            epoch,
            sequence,
            pointer: if matches!(event, InputEvent::Wheel { .. }) {
                self.position
            } else {
                None
            },
            clipboard: paste.then_some(self.paste_clipboard),
            event,
        };
        let message = if self.protocol == InputProtocol::ProtobufV1 {
            packet.protobuf()?
        } else {
            packet.json()?
        };
        if let Some(index) = pin {
            self.pending_clipboards[index].pinned = true;
        }
        match event {
            InputEvent::PointerMove { x, y } => {
                self.position = Some((*x, *y));
                self.motion += 1;
                self.pending_motion = Some(message.clone());
            }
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
                    message: message.clone(),
                    pinned: false,
                });
            }
            _ => {
                self.epoch = epoch;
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
    pub(crate) async fn send(
        &mut self,
        sink: &crate::protocol::Sink,
        peer: &Peer,
        event: &InputEvent,
    ) -> Result<bool, Error> {
        if let InputEvent::Text { text } = event
            && self.protocol != InputProtocol::ProtobufV1
        {
            // Legacy 0.33/0.34 JSON hosts lack InputEvent::Text; degrade to
            // direct ASCII keystrokes without touching the remote clipboard.
            for legacy in crate::input_text::legacy_secure_key_events(text) {
                if !self.send_single(sink, peer, &legacy).await? {
                    return Ok(false);
                }
            }
            return Ok(true);
        }
        self.send_single(sink, peer, event).await
    }

    async fn send_single(
        &mut self,
        sink: &crate::protocol::Sink,
        peer: &Peer,
        event: &InputEvent,
    ) -> Result<bool, Error> {
        let message = match self.encode(event) {
            Ok(message) => message,
            Err(error) => {
                sink.emit(json!({"type":"inputError", "error":error.to_string()}))?;
                return Ok(false);
            }
        };
        if self.protocol == InputProtocol::JsonSingle {
            peer.send_text("deskfleet-input", std::str::from_utf8(&message)?)
                .await?;
            return Ok(true);
        }
        match event {
            InputEvent::PointerMove { .. } | InputEvent::Clipboard { .. } => {}
            _ if self.protocol == InputProtocol::ProtobufV1 => {
                peer.send_desktop_action_data(message).await?
            }
            _ => {
                peer.send_desktop_action(std::str::from_utf8(&message)?)
                    .await?
            }
        }
        self.flush(peer).await?;
        Ok(true)
    }

    pub(crate) fn pending(&self) -> bool {
        self.pending_motion.is_some() || !self.pending_clipboards.is_empty()
    }

    fn due_motion(&mut self, now: Instant) -> Option<Bytes> {
        let message = self.pending_motion.as_ref()?;
        if self.next_motion.is_some_and(|next| now < next) {
            return None;
        }
        // A blocked send retains only the latest position for an input event
        // or the periodic flush to retry, even after the mouse stops moving.
        self.next_motion = Some(now + MOTION_INTERVAL);
        Some(message.clone())
    }

    pub(crate) async fn flush(&mut self, peer: &Peer) -> Result<(), Error> {
        let protocol = self.protocol;
        if let Some(message) = self.due_motion(Instant::now())
            && send_update(peer, protocol, false, message).await?
        {
            self.pending_motion = None;
        }
        self.flush_clipboards(|message| send_update(peer, protocol, true, message))
            .await
    }

    async fn flush_clipboards<F, SendResult>(&mut self, mut send: F) -> Result<(), Error>
    where
        F: FnMut(Bytes) -> SendResult + Send,
        SendResult: Future<Output = Result<bool, Error>> + Send,
    {
        while let Some(pending) = self.pending_clipboards.front() {
            if !send(pending.message.clone()).await? {
                break;
            }
            self.pending_clipboards.pop_front();
        }
        Ok(())
    }
}

async fn send_update(
    peer: &Peer,
    protocol: InputProtocol,
    clipboard: bool,
    message: Bytes,
) -> Result<bool, Error> {
    Ok(if protocol == InputProtocol::ProtobufV1 {
        peer.send_desktop_update_data(clipboard, message).await?
    } else {
        peer.send_desktop_update(clipboard, std::str::from_utf8(&message)?)
            .await?
    })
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

    fn packet(message: &[u8]) -> serde_json::Value {
        serde_json::from_slice(message).unwrap()
    }

    #[test]
    fn negotiated_senders_match_the_shared_desktop_input_fixtures() {
        #[derive(serde::Deserialize)]
        struct Fixture {
            packet: serde_json::Value,
            bytes: Vec<u8>,
        }
        let fixtures: Vec<Fixture> =
            serde_json::from_str(include_str!("../../../proto/fixtures/desktop-input.json"))
                .unwrap();
        let mut binary = Sender::new(InputProtocol::ProtobufV1);
        let mut legacy = Sender::new(InputProtocol::JsonSingle);
        for Fixture { mut packet, bytes } in fixtures {
            // The fixture holds a full split packet. Recompute its fences, position
            // and paste dependency from the input stream, never from the fixture.
            let event = if packet["type"] == "input" {
                packet["event"].take()
            } else {
                let update = packet.as_object_mut().unwrap();
                update.remove("epoch");
                update.remove("sequence");
                packet
            };
            let event: InputEvent = serde_json::from_value(event).unwrap();
            assert_eq!(binary.encode(&event).unwrap().as_ref(), bytes, "{event:?}");
            let bare = legacy.encode(&event).unwrap();
            assert_eq!(serde_json::from_slice::<InputEvent>(&bare).unwrap(), event);
        }
        assert!(!legacy.pending());
        assert_eq!(legacy.epoch, 0);
        assert_eq!(binary.pending_clipboards.len(), 1);
        assert!(binary.pending_clipboards[0].pinned);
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
    fn movement_replaces_a_blocked_sample_and_never_crosses_a_key_boundary() {
        let start = Instant::now();
        for protocol in [InputProtocol::JsonSplit, InputProtocol::ProtobufV1] {
            let mut sender = Sender::new(protocol);
            let first = sender
                .encode(&InputEvent::PointerMove { x: 0.3, y: 0.1 })
                .unwrap();
            assert_eq!(sender.due_motion(start), Some(first));
            sender
                .encode(&InputEvent::PointerMove { x: 0.4, y: 0.1 })
                .unwrap();
            let tail = sender
                .encode(&InputEvent::PointerMove { x: 0., y: 0. })
                .unwrap();
            assert!(
                sender
                    .due_motion(start + Duration::from_millis(1))
                    .is_none()
            );
            assert_eq!(sender.due_motion(start + MOTION_INTERVAL), Some(tail));
            sender.encode(&key("ShiftLeft", true)).unwrap();
            assert!(sender.due_motion(start + MOTION_INTERVAL * 2).is_none());
            assert!(!sender.pending());
        }
    }

    #[test]
    fn reliable_actions_fence_motion_and_keep_wheel_position_after_a_dropped_move() {
        let mut sender = Sender::default();
        sender
            .encode(&InputEvent::PointerMove { x: 0.2, y: 0.3 })
            .unwrap();
        let wheel: serde_json::Value = serde_json::from_slice(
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
        let motion: serde_json::Value = serde_json::from_slice(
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
            serde_json::from_slice(&sender.encode(&key("KeyV")).unwrap()).unwrap();
        assert!(typing.get("clipboard").is_none());
        sender.encode(&key("MetaLeft")).unwrap();
        let paste: serde_json::Value =
            serde_json::from_slice(&sender.encode(&key("KeyV")).unwrap()).unwrap();
        assert_eq!(paste["clipboard"], 1);
        clipboard(&mut sender, "discard");
        sender.encode(&InputEvent::ReleaseAll).unwrap();
        assert!(sender.keys.is_empty());
        assert_eq!(pending(&sender), [(1, "hello".into(), true)]);
        sender.encode(&key("MetaLeft")).unwrap();
        let paste: serde_json::Value =
            serde_json::from_slice(&sender.encode(&key("KeyV")).unwrap()).unwrap();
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
        assert_eq!(
            sender.pending_motion.as_deref(),
            Some(&b"latest position"[..])
        );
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
    fn protobuf_clipboard_uses_the_raw_utf8_limit_and_does_not_consume_a_rejected_sequence() {
        use prost::Message;

        let mut sender = Sender::new(InputProtocol::ProtobufV1);
        let text = "a".repeat(deskfleet_input::MAX_CLIPBOARD_BYTES + 1);
        assert!(sender.encode(&InputEvent::Clipboard { text }).is_err());
        assert!(!sender.pending());
        let event = InputEvent::Clipboard {
            text: "\n".repeat(deskfleet_input::MAX_CLIPBOARD_BYTES),
        };
        let packet = proto::Input::decode(sender.encode(&event).unwrap()).unwrap();
        assert_eq!(packet.sequence, Some(1));
        assert_eq!(packet.epoch, 0);
        assert!(
            Sender::new(InputProtocol::JsonSingle)
                .encode(&event)
                .is_err()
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
            let packet: serde_json::Value = serde_json::from_slice(&message).unwrap();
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

    #[test]
    fn protobuf_encodes_direct_text_and_legacy_json_rejects_raw_text_encoding() {
        use prost::Message;

        let mut binary = Sender::new(InputProtocol::ProtobufV1);
        let event = InputEvent::Text {
            text: "p@ss-密码é".into(),
        };
        let encoded = binary.encode(&event).unwrap();
        let decoded = proto::Input::decode(encoded).unwrap();
        assert_eq!(decoded.epoch, 1);
        assert_eq!(decoded.sequence, None);
        assert_eq!(
            decoded.event,
            Some(proto::input::Event::Text("p@ss-密码é".into()))
        );

        assert!(
            Sender::new(InputProtocol::JsonSingle)
                .encode(&event)
                .is_err()
        );
        assert!(
            Sender::new(InputProtocol::JsonSplit)
                .encode(&event)
                .is_err()
        );
    }
}
