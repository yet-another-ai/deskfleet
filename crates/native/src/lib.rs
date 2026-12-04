//! Native platform capabilities, independent of Node.js and the HTTP server.

#[cfg(any(target_os = "linux", test))]
pub(crate) mod android_scrcpy;
pub mod credential_pipe;
pub mod desktop_access;
pub mod filesystem_permissions;
#[cfg(feature = "git")]
pub mod git;
pub mod input;
pub mod local_applications;
pub mod local_network;
pub mod media;
pub mod nat;
pub mod network_cost;
pub mod notification_permissions;
#[cfg(target_os = "macos")]
mod permission_settings;
pub mod rtc;
pub(crate) mod screen_bridge;
pub mod speech;
pub mod system_status;
pub mod terminal;
#[cfg(any(windows, test))]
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
