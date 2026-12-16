//! The compatibility script supplies both released senders and reply parsers.
//! Only the peer transport is replaced. No platform input backend is linked.
#![allow(dead_code)]

extern crate self as deskfleet_input;
extern crate self as deskfleet_native;

use serde::{Deserialize, Serialize};
use std::sync::Mutex;

type Error = Box<dyn std::error::Error + Send + Sync>;

include!("input_event.rs");
mod current {
    use super::{Deserialize, Serialize};
    include!("current_event.rs");
}
mod reply33;
mod reply34;
mod reply_current;
mod wire33;
mod wire34;

mod protocol {
    pub fn emit(error: serde_json::Value) -> Result<(), crate::Error> {
        Err(error.to_string().into())
    }
}

pub mod rtc {
    use super::{Error, Mutex};

    pub const MAX_DATA_MESSAGE_SIZE: usize = 65_536;
    #[derive(Default)]
    pub struct Peer(pub Mutex<Vec<(String, String)>>);

    impl Peer {
        pub async fn send_text(&self, label: &str, text: &str) -> Result<(), Error> {
            self.0.lock().unwrap().push((label.into(), text.into()));
            Ok(())
        }

        pub async fn send_desktop_action(&self, text: &str) -> Result<(), Error> {
            self.send_text("deskfleet-input", text).await
        }

        pub async fn send_desktop_update(
            &self,
            clipboard: bool,
            text: &str,
        ) -> Result<bool, Error> {
            let label = if clipboard {
                "deskfleet-clipboard"
            } else {
                "deskfleet-pointer"
            };
            self.send_text(label, text).await?;
            Ok(true)
        }
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Error> {
    let input = std::io::read_to_string(std::io::stdin())?;
    if std::env::args().nth(1).as_deref() == Some("encode") {
        let single = rtc::Peer::default();
        let split = rtc::Peer::default();
        let mut sender = wire34::Sender::default();
        for event in serde_json::from_str::<Vec<InputEvent>>(&input)? {
            assert!(wire33::send(&single, &event).await?);
            assert!(sender.send(&split, &event).await?);
        }
        println!("{}", serde_json::to_string(&(single.0, split.0))?);
    } else {
        type Messages = Vec<(String, String)>;
        let (injected, replies): (Messages, Messages) = serde_json::from_str(&input)?;
        for (host, event) in injected {
            if host == "current" {
                serde_json::from_str::<current::InputEvent>(&event)?;
            } else {
                serde_json::from_str::<InputEvent>(&event)?;
            }
        }
        for (viewer, text) in replies {
            match viewer.as_str() {
                "0.33.0" => drop(reply33::parse(text.as_bytes(), true)?),
                "0.34.0" => drop(reply34::parse(text.as_bytes(), true)?),
                "current" => drop(reply_current::parse(text.as_bytes(), true)?),
                _ => panic!("unexpected viewer {viewer}"),
            }
        }
    }
    Ok(())
}
