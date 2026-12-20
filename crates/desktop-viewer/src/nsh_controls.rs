//! Shared NSH controls host state and action contract.

#[path = "nsh_controls_state.rs"]
mod state;
pub(crate) use state::{ToolbarAction, ToolbarState};

#[cfg(test)]
#[path = "nsh_controls_tests.rs"]
mod tests;
