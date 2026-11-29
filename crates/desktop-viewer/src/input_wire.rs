//! Reject individual oversized input messages before they reach the transport.

use deskfleet_input::InputEvent;
use deskfleet_native::rtc::{MAX_DATA_MESSAGE_SIZE, Peer};
use serde_json::json;

use crate::{Error, protocol};

fn encode(event: &InputEvent) -> Result<String, Error> {
    let message = serde_json::to_string(event)?;
    // The clipboard's text limit precedes JSON escaping. A valid raw text can
    // still exceed the DataChannel limit after quotes/control bytes expand.
    if message.len() > MAX_DATA_MESSAGE_SIZE {
        return Err("desktop input message exceeds the data channel size limit".into());
    }
    Ok(message)
}

/// False means only this input was rejected. Transport failures remain fatal.
pub(crate) async fn send(peer: &Peer, event: &InputEvent) -> Result<bool, Error> {
    let message = match encode(event) {
        Ok(message) => message,
        Err(error) => {
            protocol::emit(json!({"type":"inputError", "error":error.to_string()}))?;
            return Ok(false);
        }
    };
    peer.send_text("deskfleet-input", &message).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escaped_clipboard_rejection_does_not_reject_the_following_right_click() {
        for text in ["\n".repeat(32_768), "\u{1}".repeat(12_000)] {
            assert!(text.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES);
            assert!(encode(&InputEvent::Clipboard { text }).is_err());
            let click = InputEvent::PointerButton {
                button: 2,
                pressed: true,
                x: 0.5,
                y: 0.5,
            };
            let message = encode(&click).unwrap();
            assert_eq!(serde_json::from_str::<InputEvent>(&message).unwrap(), click);
        }
        assert!(
            encode(&InputEvent::Clipboard {
                text: "a".repeat(deskfleet_input::MAX_CLIPBOARD_BYTES),
            })
            .is_ok()
        );
    }
}
