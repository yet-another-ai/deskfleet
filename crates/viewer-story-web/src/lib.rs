//! Minimal WebAssembly NSH runtime for DeskFleet viewer controls in component stories.
//!
//! Registers `nsh/base` and `ViewerIcon` (`deskfleet/viewer`); state snapshots,
//! live patches, and `ToolbarAction` events flow over `nsh/host`.

#![cfg(target_arch = "wasm32")]

use deskfleet_viewer_controls::icons::ViewerIcon;
use nsh_core::element::Registry;

fn viewer_registry() -> Registry {
    let mut registry = Registry::ui_set("deskfleet/viewer");
    registry.register::<ViewerIcon>();
    registry
}

#[allow(unsafe_code)]
mod init {
    nsh_platform_web::ui_sets!(vec![nsh_base::registry(), super::viewer_registry()]);
}
