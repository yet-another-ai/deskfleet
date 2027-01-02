//! No-op WebView backend used when the `webview` Cargo feature is disabled,
//! avoiding linking `libohweb.so` into apps that do not embed ArkWeb views.

use std::rc::Weak;

use nsh_core::{Command, WebProps};
use nsh_engine::EngineControl;

use crate::{
    interop::sdk::WebEvent,
    render::{
        geometry::Size,
        node::{Error, NativeNode, Node, Result},
    },
};

pub(crate) fn register_custom_scheme() {}

pub(crate) struct WebView {
    native: NativeNode,
}

impl WebView {
    pub(crate) fn new(_node: Weak<Node>) -> Result<Self> {
        Err(Error::Unsupported("WebView"))
    }

    pub(crate) fn native(&self) -> &NativeNode {
        &self.native
    }

    pub(crate) fn frame(&self, _size: Size) -> Result<()> {
        Ok(())
    }

    pub(crate) fn context(&self, _ready: bool) -> Result<()> {
        Ok(())
    }

    pub(crate) fn configure(&self, _props: WebProps) -> Result<()> {
        Ok(())
    }

    pub(crate) fn command(&self, _command: Command) -> Result<()> {
        Err(Error::Unsupported("WebView"))
    }

    pub(crate) fn close(&self) -> Result<()> {
        Ok(())
    }

    pub(crate) fn flush_mount_gate(&self, _node: &Node) -> Result<()> {
        Ok(())
    }
}

pub(crate) fn on_controller_attached(
    _target_id: u32,
    _native_tag: &str,
) -> napi_ohos::Result<bool> {
    Ok(false)
}

pub(crate) fn on_navigate(_target_id: u32, _url: &str) -> napi_ohos::Result<bool> {
    Ok(false)
}

pub(crate) fn download_allowed(_target_id: u32, _url: &str) -> napi_ohos::Result<bool> {
    Ok(false)
}

pub(crate) fn media_allowed(_target_id: u32, _kind: &str) -> napi_ohos::Result<bool> {
    Ok(false)
}

pub(crate) fn on_event(_event: WebEvent) -> napi_ohos::Result<bool> {
    Ok(false)
}

pub(crate) fn abort_evaluation(
    _control: &EngineControl,
    _node_id: nsh_core::NodeId,
    _request: u32,
) {
}
