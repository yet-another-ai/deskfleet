//! Thin Node-API boundary for the TypeScript daemon and desktop integrations.

use napi_derive::napi;

mod catalog;
mod credential_pipe;
mod desktop_access;
mod git;
mod keep_awake;
mod local_applications;
mod media;
mod nat;
mod network_cost;
mod permissions;
mod rtc;
mod speech;
mod system_status;
mod terminal;

pub use catalog::{
    CatalogDirectory, CatalogSnapshot, CatalogWorkspace, CatalogWorkspaceSession, CatalogWorktree,
    NativeCatalog, open_catalog, open_in_memory_catalog,
};
pub use credential_pipe::{NativeCredentialPipe, create_credential_pipe, windows_askpass_launcher};
pub use desktop_access::{
    LinuxDesktopAccess, check_linux_desktop_access, close_linux_desktop_access,
    desktop_preview_supported, desktop_supported, linux_desktop_backend,
    request_linux_desktop_access, secure_attention_supported, wait_linux_desktop_access_change,
};
pub use git::{
    GitBranchConfig, GitPolicyPreflight, GitRemote, GitWatchState, git_expand_user_path,
    git_ignored_paths, git_inspect_policy, git_watch_state,
};
pub use keep_awake::{NativeKeepAwakeOutcome, NativeKeepAwakeRequest, set_keep_awake};
pub use local_applications::{
    LocalApplication, LocalApplicationKind, open_local_application, scan_local_applications,
};
pub use media::{
    AndroidEmulatorInfo, DesktopConfig, DesktopPreview, DesktopStreamPool, DisplayInfo,
    capture_displays, desktop_audio_supported, list_android_emulators,
    send_android_emulator_action, start_android_emulator, stop_all_android_emulators,
    stop_android_emulator, supported_video_codecs,
};
pub use nat::{NatFiltering, NatMapping, NatTestResult, NatTestStatus, test_nat};
pub use network_cost::is_network_metered;
pub use permissions::{
    LocalNetworkAccessRequest, NotificationPermission, check_accessibility_access,
    check_full_disk_access, check_notification_access, check_screen_capture_access,
    open_local_network_settings, request_accessibility_access, request_full_disk_access,
    request_local_network_access, request_notification_access, request_screen_capture_access,
};
pub use rtc::{
    IceCandidate, IceServer, NativePeer, PeerConfig, PeerEvent, VideoCodec, create_peer,
};
pub use speech::{
    NativeSpeech, NativeSpeechEvent, NativeSpeechStatus, create_speech, speech_status,
};
pub use system_status::{SystemStatus, system_status};
pub use terminal::{NativeTerminal, TerminalConfig, TerminalEvent, create_terminal};

/// Build information for the loaded native addon.
#[napi(object)]
pub struct NativeInfo {
    pub version: String,
    pub os: String,
    pub arch: String,
}

/// Lock the current interactive OS session for the privacy screen emergency action.
#[napi]
pub async fn lock_screen() -> napi::Result<()> {
    deskfleet_native::screen_lock::lock_screen()
        .await
        .map_err(|error| napi::Error::from_reason(error.to_string()))
}

/// Report the loaded addon version and platform without requiring a display.
#[napi]
pub fn native_info() -> NativeInfo {
    let platform = deskfleet_native::platform_info();
    NativeInfo {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        os: platform.os.to_owned(),
        arch: platform.arch.to_owned(),
    }
}
