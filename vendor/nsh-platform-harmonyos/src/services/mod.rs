pub(crate) mod assets;
pub(crate) mod audio;
pub(crate) mod camera;
#[cfg_attr(not(feature = "clipboard"), path = "clipboard_stub.rs")]
pub(crate) mod clipboard;
pub(crate) mod desktop;
pub(crate) mod dialog_policy;
pub(crate) mod dialogs;
pub(crate) mod executor;
pub(crate) mod location;
pub(crate) mod net;
pub(crate) mod network_monitor;
pub(crate) mod photos;
pub(crate) mod push;
pub(crate) mod share;
pub(crate) mod speech;
pub(crate) mod system;
