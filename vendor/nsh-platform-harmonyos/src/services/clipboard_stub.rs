//! No-op clipboard backend used when the `clipboard` Cargo feature is disabled,
//! avoiding linking `libpasteboard.so` into apps that do not use clipboard APIs.

use std::sync::{Arc, Weak, atomic::Ordering};

use nsh_core::{EventKind, EventPayload, PayloadValue};

use crate::app::{
    runtime::{Dispatcher, Message},
    session::Services,
};

#[derive(Default)]
pub(crate) struct Clipboard;

impl Clipboard {
    pub(crate) fn write_text(
        &self,
        route: Weak<Dispatcher>,
        _text: String,
        _html: Option<String>,
    ) -> napi_ohos::Result<()> {
        if let Some(route) = route.upgrade()
            && route.live.load(Ordering::Acquire)
        {
            route.send(Message::HostEvent(
                EventKind::ClipboardWrite,
                EventPayload::Map(vec![("written", PayloadValue::Bool(false))]),
            ));
        }
        Ok(())
    }

    pub(crate) fn copy_text(&self, _text: String, _html: Option<String>) -> napi_ohos::Result<()> {
        Ok(())
    }

    pub(crate) fn write_image(&self, _uri: String) -> napi_ohos::Result<()> {
        Ok(())
    }

    pub(crate) fn read_text(
        &self,
        _host: Arc<Services>,
        route: Weak<Dispatcher>,
        id: u32,
        _has_only: bool,
    ) -> napi_ohos::Result<()> {
        send_unavailable(route, id);
        Ok(())
    }

    pub(crate) fn read_image(
        &self,
        _host: Arc<Services>,
        route: Weak<Dispatcher>,
        id: u32,
        _has_only: bool,
    ) -> napi_ohos::Result<()> {
        send_unavailable(route, id);
        Ok(())
    }

    pub(crate) fn read_files(
        &self,
        _host: Arc<Services>,
        route: Weak<Dispatcher>,
        id: u32,
    ) -> napi_ohos::Result<()> {
        send_unavailable(route, id);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn paste_to_input(
        &self,
        _host: Arc<Services>,
        _route: Weak<Dispatcher>,
        _node_id: u32,
        _report_only: bool,
        _paste_max_size: Option<u64>,
        _expected_edit_gen: u64,
    ) -> napi_ohos::Result<()> {
        Ok(())
    }

    #[cfg(feature = "dev")]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn paste_to_input_for_test(
        &self,
        _host: Arc<Services>,
        _route: Weak<Dispatcher>,
        _node_id: u32,
        _report_only: bool,
        _paste_max_size: Option<u64>,
        _expected_edit_gen: u64,
    ) -> napi_ohos::Result<()> {
        Ok(())
    }
}

#[cfg(feature = "dev")]
pub(crate) fn write_text_sync(_text: &str, _html: Option<&str>) -> Result<(), String> {
    Err("clipboard is disabled in this build".into())
}

fn send_unavailable(route: Weak<Dispatcher>, id: u32) {
    if let Some(route) = route.upgrade()
        && route.live.load(Ordering::Acquire)
    {
        route.send(Message::HostEvent(
            EventKind::Clipboard,
            EventPayload::Map(vec![
                ("id", PayloadValue::Number(f64::from(id))),
                ("has", PayloadValue::Bool(false)),
            ]),
        ));
    }
}
