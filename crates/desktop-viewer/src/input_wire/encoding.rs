use bytes::Bytes;
use deskfleet_input::InputEvent;
use deskfleet_native::rtc::MAX_DATA_MESSAGE_SIZE;
use prost::Message;
use serde_json::json;

use super::proto::{self, Position, input::Event};
use crate::Error;

fn checked(message: Vec<u8>) -> Result<Bytes, Error> {
    if message.len() > MAX_DATA_MESSAGE_SIZE {
        return Err("desktop input message exceeds the data channel size limit".into());
    }
    Ok(message.into())
}

pub(super) fn single(event: &InputEvent) -> Result<Bytes, Error> {
    checked(serde_json::to_vec(event)?)
}

/// Both split profiles assign the same sequence numbers and reliable barriers.
pub(super) struct Packet<'a> {
    pub epoch: u64,
    pub sequence: Option<u64>,
    pub pointer: Option<(f64, f64)>,
    pub clipboard: Option<u64>,
    pub event: &'a InputEvent,
}

impl Packet<'_> {
    pub(super) fn json(&self) -> Result<Bytes, Error> {
        let mut packet = if let Some(sequence) = self.sequence {
            let mut update = serde_json::to_value(self.event)?;
            update["epoch"] = json!(self.epoch);
            update["sequence"] = json!(sequence);
            update
        } else {
            json!({"type":"input", "epoch":self.epoch, "event":self.event})
        };
        if let Some((x, y)) = self.pointer {
            packet["pointer"] = json!({"x":x,"y":y});
        }
        if let Some(clipboard) = self.clipboard {
            packet["clipboard"] = json!(clipboard);
        }
        checked(serde_json::to_vec(&packet)?)
    }

    pub(super) fn protobuf(&self) -> Result<Bytes, Error> {
        let event = match self.event {
            &InputEvent::PointerMove { x, y } => Event::PointerMove(Position { x, y }),
            &InputEvent::PointerButton {
                button,
                pressed,
                x,
                y,
            } => Event::PointerButton(proto::Button {
                button: button.into(),
                pressed,
                position: Some(Position { x, y }),
            }),
            &InputEvent::Wheel { delta_x, delta_y } => {
                Event::Wheel(proto::Wheel { delta_x, delta_y })
            }
            InputEvent::Key {
                code,
                pressed,
                repeat,
            } => Event::Key(proto::Key {
                code: code.clone(),
                pressed: *pressed,
                repeat: *repeat,
            }),
            InputEvent::Clipboard { text } => Event::ClipboardText(text.clone()),
            InputEvent::Text { text } => Event::Text(text.clone()),
            InputEvent::SecureAttention => Event::SecureAttention(proto::Empty {}),
            InputEvent::ReleaseAll => Event::ReleaseAll(proto::Empty {}),
        };
        let packet = proto::Input {
            epoch: self.epoch,
            sequence: self.sequence,
            pointer: self.pointer.map(|(x, y)| Position { x, y }),
            clipboard: self.clipboard,
            event: Some(event),
        };
        checked(packet.encode_to_vec())
    }
}
