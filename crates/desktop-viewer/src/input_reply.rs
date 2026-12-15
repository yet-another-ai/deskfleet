//! The input channel opening does not mean the remote OS controller is ready.

use serde::Deserialize;

use crate::Error;

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum Reply {
    Ready,
    ResetInput,
    Error {
        error: String,
        #[serde(default)]
        reason: Option<String>,
    },
    InputError {
        error: String,
    },
    Configured {
        #[serde(rename = "requestId")]
        request_id: u64,
        control: bool,
        audio: bool,
    },
    ConfigurationError {
        #[serde(rename = "requestId")]
        request_id: u64,
        control: bool,
        audio: bool,
        error: String,
    },
    Clipboard {
        text: String,
    },
    TextInputFocus {
        focused: bool,
        #[serde(default)]
        secure: bool,
        #[serde(default)]
        activated: bool,
    },
}

pub(crate) fn parse(data: &[u8], is_string: bool) -> Result<Reply, Error> {
    if !is_string {
        return Err("invalid binary desktop input response".into());
    }
    Ok(serde_json::from_slice(data)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_ordered_input_reset_requests_and_rejects_binary_resets() {
        assert!(matches!(
            parse(br#"{"type":"resetInput"}"#, true).unwrap(),
            Reply::ResetInput
        ));
        assert!(parse(br#"{"type":"resetInput"}"#, false).is_err());
        assert!(parse(br#"{"type":"reset_input"}"#, true).is_err());
    }

    #[test]
    fn accepts_only_ready_and_preserves_remote_errors() {
        assert!(parse(br#"{"type":"ready"}"#, true).is_ok());
        let error = parse(br#"{"type":"error","error":"access denied"}"#, true).unwrap();
        assert!(matches!(error, Reply::Error { error, reason: None } if error == "access denied"));
        let classified = parse(
            br#"{"type":"error","error":"bandwidth dropped","reason":"lowBandwidth"}"#,
            true,
        )
        .unwrap();
        assert!(matches!(
            classified,
            Reply::Error { error, reason: Some(reason) }
                if error == "bandwidth dropped" && reason == "lowBandwidth"
        ));
        let rejected = parse(
            br#"{"type":"inputError","error":"unsupported input"}"#,
            true,
        )
        .unwrap();
        assert!(matches!(rejected, Reply::InputError { error } if error == "unsupported input"));
        let clip = parse(br#"{"type":"clipboard","text":"copied"}"#, true).unwrap();
        assert!(matches!(clip, Reply::Clipboard { text } if text == "copied"));
        let focus = parse(
            br#"{"type":"textInputFocus","focused":true,"secure":true,"activated":true}"#,
            true,
        )
        .unwrap();
        assert!(matches!(
            focus,
            Reply::TextInputFocus {
                focused: true,
                secure: true,
                activated: true,
            }
        ));
        let blur = parse(br#"{"type":"textInputFocus","focused":false}"#, true).unwrap();
        assert!(matches!(
            blur,
            Reply::TextInputFocus {
                focused: false,
                secure: false,
                activated: false,
            }
        ));
        let configured = parse(
            br#"{"type":"configured","requestId":1,"control":true,"audio":false}"#,
            true,
        )
        .unwrap();
        assert!(matches!(
            configured,
            Reply::Configured {
                request_id: 1,
                control: true,
                audio: false,
            }
        ));
        let rejected_config = parse(
            br#"{"type":"configurationError","requestId":2,"control":false,"audio":true,"error":"denied"}"#,
            true,
        )
        .unwrap();
        assert!(matches!(
            rejected_config,
            Reply::ConfigurationError {
                request_id: 2,
                control: false,
                audio: true,
                error,
            } if error == "denied"
        ));
        for data in [
            br#"{"type":"unknown"}"#.as_slice(),
            br#"{"type":"error"}"#,
            b"invalid",
        ] {
            assert!(parse(data, true).is_err());
        }
        assert!(parse(br#"{"type":"ready"}"#, false).is_err());
    }
}
