//! Native platform capabilities, independent of Node.js and the HTTP server.

pub mod nat;
pub mod network_cost;
pub mod rtc;

#[cfg(any(feature = "host", test))]
pub(crate) mod android_emulator_state;
#[cfg(test)]
#[path = "../../../scripts/quint-traces.rs"]
pub(crate) mod quint_traces;

#[cfg(feature = "host")]
pub mod android_emulator;
#[cfg(all(feature = "host", any(target_os = "linux", test)))]
pub(crate) mod android_scrcpy;
#[cfg(feature = "host")]
pub mod credential_pipe;
#[cfg(feature = "host")]
pub mod desktop_access;
#[cfg(feature = "host")]
pub mod filesystem_permissions;
#[cfg(feature = "git")]
pub mod git;
#[cfg(feature = "host")]
pub mod input;
#[cfg(feature = "host")]
pub mod keep_awake;
#[cfg(feature = "host")]
pub mod local_applications;
#[cfg(feature = "host")]
pub mod local_network;
#[cfg(feature = "host")]
pub mod media;
#[cfg(feature = "host")]
pub mod notification_permissions;
#[cfg(all(feature = "host", target_os = "macos"))]
mod permission_settings;
#[cfg(feature = "host")]
pub(crate) mod screen_bridge;
#[cfg(feature = "host")]
pub mod screen_lock;
#[cfg(feature = "host")]
pub mod speech;
#[cfg(feature = "host")]
pub mod system_status;
#[cfg(feature = "host")]
pub mod terminal;
#[cfg(all(feature = "host", any(windows, test)))]
pub mod windows_desktop;

/// The operating system and architecture this library was built for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlatformInfo {
    pub os: &'static str,
    pub arch: &'static str,
}

/// Return build-target information without initializing any graphical subsystem.
pub const fn platform_info() -> PlatformInfo {
    PlatformInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
    }
}
