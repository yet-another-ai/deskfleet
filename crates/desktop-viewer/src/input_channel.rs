//! A channel opening and an applied answer are both required to send input.

use deskfleet_native::rtc::PeerError;

use crate::Error;
use crate::input_reply::{self, Reply};
use crate::input_wire::Sender;
use crate::protocol::InputProtocol;

#[derive(Default, PartialEq, Eq)]
enum Phase {
    #[default]
    Closed,
    Open,
    Ready,
}

#[derive(Default)]
enum Selection {
    #[default]
    AwaitingAnswer,
    ViewOnly,
    Active(Sender),
}

#[derive(Default)]
pub(crate) struct InputChannel {
    phase: Phase,
    selection: Selection,
}

impl InputChannel {
    pub(crate) async fn answer(
        &mut self,
        protocol: InputProtocol,
        accept: impl Future<Output = Result<(), PeerError>>,
    ) -> Result<(), Error> {
        if !matches!(self.selection, Selection::AwaitingAnswer) {
            return Err("viewer already applied an answer".into());
        }
        accept.await?;
        self.selection = match protocol {
            InputProtocol::ViewOnly => Selection::ViewOnly,
            profile => Selection::Active(Sender::new(profile)),
        };
        Ok(())
    }

    pub(crate) fn view_only(&self) -> bool {
        matches!(self.selection, Selection::ViewOnly)
    }

    pub(crate) fn opened(&mut self) {
        self.phase = Phase::Open;
    }

    pub(crate) fn closed(&mut self, label: &str) -> bool {
        // We have to offer all three channels before we know the host profile.
        match label {
            "deskfleet-input" => {}
            "deskfleet-pointer" | "deskfleet-clipboard" if self.uses_split_channels() => {}
            _ => return false,
        }
        self.phase = Phase::Closed;
        true
    }

    fn uses_split_channels(&self) -> bool {
        matches!(&self.selection, Selection::Active(sender) if sender.protocol() != InputProtocol::JsonSingle)
    }

    pub(crate) fn is_open(&self) -> bool {
        self.phase != Phase::Closed && !matches!(self.selection, Selection::AwaitingAnswer)
    }

    pub(crate) fn accepts_reply(&self, label: &str) -> bool {
        self.is_open()
            && (label == "deskfleet-input" || (label == "deskfleet-clipboard" && !self.view_only()))
    }

    fn sender(&mut self) -> Option<&mut Sender> {
        match &mut self.selection {
            Selection::Active(sender) if self.phase != Phase::Closed => Some(sender),
            _ => None,
        }
    }

    pub(crate) fn mark_ready(&mut self) {
        if self.sender().is_some() {
            self.phase = Phase::Ready;
        }
    }

    pub(crate) fn pending_sender(&mut self) -> Option<&mut Sender> {
        self.sender().filter(|sender| sender.pending())
    }

    pub(crate) fn ready_sender(&mut self, control: bool) -> Option<&mut Sender> {
        if control && self.phase == Phase::Ready {
            self.sender()
        } else {
            None
        }
    }

    pub(crate) fn reply(&self, label: &str, data: &[u8], is_string: bool) -> Result<Reply, Error> {
        let mut reply = input_reply::parse(data, is_string)?;
        if self.view_only()
            && let Reply::Configured { control, .. } | Reply::ConfigurationError { control, .. } =
                &mut reply
        {
            *control = false;
        }
        let expected = if self.uses_split_channels() && matches!(reply, Reply::Clipboard { .. }) {
            "deskfleet-clipboard"
        } else {
            "deskfleet-input"
        };
        if label != expected {
            return Err("desktop reply is on the wrong channel".into());
        }
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use std::future::ready;

    use super::*;
    use crate::protocol::Command;

    #[test]
    fn answer_defaults_only_when_the_controller_omits_the_protocol() {
        for (field, expected) in [
            ("", InputProtocol::JsonSplit),
            (r#","inputProtocol":"none""#, InputProtocol::ViewOnly),
            (
                r#","inputProtocol":"json-single""#,
                InputProtocol::JsonSingle,
            ),
            (r#","inputProtocol":"json-split""#, InputProtocol::JsonSplit),
            (
                r#","inputProtocol":"protobuf-v1""#,
                InputProtocol::ProtobufV1,
            ),
        ] {
            let command = format!(r#"{{"type":"answer","sdp":"sdp"{field}}}"#);
            assert!(matches!(
                serde_json::from_str::<Command>(&command).unwrap(),
                Command::Answer { input_protocol, .. } if input_protocol == expected
            ));
        }
        assert!(
            serde_json::from_str::<Command>(
                r#"{"type":"answer","sdp":"sdp","inputProtocol":"protobuf-v2"}"#
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn an_early_open_or_failed_answer_cannot_activate_or_change_the_sender() {
        let mut channel = InputChannel::default();
        channel.opened();
        channel.mark_ready();
        assert!(channel.sender().is_none());
        assert!(channel.ready_sender(true).is_none());
        assert!(
            channel
                .answer(InputProtocol::JsonSingle, ready(Err(PeerError::Closed)))
                .await
                .is_err()
        );
        assert!(!channel.is_open());
        channel
            .answer(InputProtocol::ProtobufV1, ready(Ok(())))
            .await
            .unwrap();
        assert!(channel.is_open());
        assert!(channel.ready_sender(true).is_none());
        channel.mark_ready();
        assert!(
            channel
                .answer(InputProtocol::JsonSplit, async {
                    panic!("duplicate answer applied")
                })
                .await
                .is_err()
        );
        assert_eq!(
            channel.ready_sender(true).unwrap().protocol(),
            InputProtocol::ProtobufV1
        );
    }

    #[tokio::test]
    async fn view_only_keeps_audio_configuration_without_ever_opening_an_input_sender() {
        let mut channel = InputChannel::default();
        channel
            .answer(InputProtocol::ViewOnly, ready(Ok(())))
            .await
            .unwrap();
        channel.opened();
        assert!(channel.accepts_reply("deskfleet-input"));
        assert!(!channel.accepts_reply("deskfleet-clipboard"));
        assert!(channel.sender().is_none());
        let reply = channel
            .reply(
                "deskfleet-input",
                br#"{"type":"configured","requestId":1,"audio":true,"control":true}"#,
                true,
            )
            .unwrap();
        assert!(matches!(
            reply,
            Reply::Configured {
                audio: true,
                control: false,
                ..
            }
        ));
        channel.mark_ready();
        assert!(channel.ready_sender(true).is_none());
        assert!(!channel.closed("deskfleet-clipboard"));
        assert!(channel.is_open());
    }

    #[tokio::test]
    async fn clipboard_replies_and_required_channels_follow_the_answer() {
        let clipboard = br#"{"type":"clipboard","text":"hello"}"#;
        for protocol in [
            InputProtocol::JsonSingle,
            InputProtocol::JsonSplit,
            InputProtocol::ProtobufV1,
        ] {
            let mut channel = InputChannel::default();
            channel.answer(protocol, ready(Ok(()))).await.unwrap();
            assert!(channel.sender().is_none());
            channel.opened();
            assert!(
                channel
                    .reply("deskfleet-input", br#"{"type":"ready"}"#, true)
                    .is_ok()
            );
            channel.mark_ready();
            assert!(channel.ready_sender(false).is_none());
            let single = protocol == InputProtocol::JsonSingle;
            assert_eq!(
                channel.reply("deskfleet-input", clipboard, true).is_ok(),
                single
            );
            assert_eq!(
                channel
                    .reply("deskfleet-clipboard", clipboard, true)
                    .is_ok(),
                !single
            );
            assert!(
                channel
                    .reply("deskfleet-input", br#"{"type":"ready"}"#, false)
                    .is_err()
            );
            assert_eq!(channel.closed("deskfleet-pointer"), !single);
            assert_eq!(channel.ready_sender(true).is_some(), single);
            assert!(channel.closed("deskfleet-input"));
            assert!(channel.sender().is_none());
        }
    }
}
