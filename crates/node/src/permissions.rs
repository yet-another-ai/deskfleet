//! Thin system permission adapters for the calling daemon or desktop client.

use deskfleet_native::{
    device_permissions, filesystem_permissions, input, local_network, media,
    notification_permissions,
};
use napi::Result;
use napi_derive::napi;

use crate::rtc::native_error;

#[napi(string_enum = "kebab-case")]
pub enum DevicePermissionStatus {
    Default,
    Granted,
    Denied,
    Unsupported,
}

fn map_device_permission(
    status: device_permissions::DevicePermissionStatus,
) -> DevicePermissionStatus {
    match status {
        device_permissions::DevicePermissionStatus::Default => DevicePermissionStatus::Default,
        device_permissions::DevicePermissionStatus::Granted => DevicePermissionStatus::Granted,
        device_permissions::DevicePermissionStatus::Denied => DevicePermissionStatus::Denied,
        device_permissions::DevicePermissionStatus::Unsupported => {
            DevicePermissionStatus::Unsupported
        }
    }
}

/// Check microphone authorization without prompting; null on unsupported platforms.
#[napi]
pub async fn check_microphone_access() -> Result<Option<DevicePermissionStatus>> {
    Ok(device_permissions::check_microphone_access()
        .await
        .map_err(native_error)?
        .map(map_device_permission))
}

/// Request microphone authorization in the calling process; null elsewhere.
#[napi]
pub async fn request_microphone_access() -> Result<Option<DevicePermissionStatus>> {
    Ok(device_permissions::request_microphone_access()
        .await
        .map_err(native_error)?
        .map(map_device_permission))
}

/// Open OS microphone privacy settings; a no-op on unsupported platforms.
#[napi]
pub async fn open_microphone_settings() -> Result<()> {
    device_permissions::open_microphone_settings()
        .await
        .map_err(native_error)
}

/// Check speech recognition authorization without prompting; null outside macOS.
#[napi]
pub async fn check_speech_recognition_access() -> Result<Option<DevicePermissionStatus>> {
    Ok(device_permissions::check_speech_recognition_access()
        .await
        .map_err(native_error)?
        .map(map_device_permission))
}

/// Request speech recognition authorization in the calling process; null outside macOS.
#[napi]
pub async fn request_speech_recognition_access() -> Result<Option<DevicePermissionStatus>> {
    Ok(device_permissions::request_speech_recognition_access()
        .await
        .map_err(native_error)?
        .map(map_device_permission))
}

/// Open macOS Speech Recognition settings; a no-op elsewhere.
#[napi]
pub async fn open_speech_recognition_settings() -> Result<()> {
    device_permissions::open_speech_recognition_settings()
        .await
        .map_err(native_error)
}

/// Open macOS Screen & System Audio Recording settings; a no-op elsewhere.
#[napi]
pub async fn open_screen_capture_settings() -> Result<()> {
    device_permissions::open_screen_capture_settings()
        .await
        .map_err(native_error)
}

#[napi(string_enum = "kebab-case")]
pub enum NotificationPermission {
    Default,
    Granted,
    Denied,
    Unsupported,
}

fn map_notification_permission(
    permission: notification_permissions::NotificationPermission,
) -> NotificationPermission {
    match permission {
        notification_permissions::NotificationPermission::Default => {
            NotificationPermission::Default
        }
        notification_permissions::NotificationPermission::Granted => {
            NotificationPermission::Granted
        }
        notification_permissions::NotificationPermission::Denied => NotificationPermission::Denied,
        notification_permissions::NotificationPermission::Unsupported => {
            NotificationPermission::Unsupported
        }
    }
}

/// Check system notification authorization without prompting; null elsewhere.
#[napi]
pub async fn check_notification_access() -> Result<Option<NotificationPermission>> {
    Ok(notification_permissions::check_notification_access()
        .await
        .map_err(native_error)?
        .map(map_notification_permission))
}

/// Request system notification authorization in the calling process; null elsewhere.
#[napi]
pub async fn request_notification_access() -> Result<Option<NotificationPermission>> {
    Ok(notification_permissions::request_notification_access()
        .await
        .map_err(native_error)?
        .map(map_notification_permission))
}

#[napi(string_enum = "kebab-case")]
pub enum LocalNetworkAccessRequest {
    Attempted,
    Unavailable,
    NotRequired,
}

/// Try to trigger macOS local-network consent; never reports a permission grant.
#[napi]
pub async fn request_local_network_access() -> Result<LocalNetworkAccessRequest> {
    Ok(
        match local_network::request_local_network_access()
            .await
            .map_err(native_error)?
        {
            local_network::LocalNetworkAccessRequest::Attempted => {
                LocalNetworkAccessRequest::Attempted
            }
            local_network::LocalNetworkAccessRequest::Unavailable => {
                LocalNetworkAccessRequest::Unavailable
            }
            local_network::LocalNetworkAccessRequest::NotRequired => {
                LocalNetworkAccessRequest::NotRequired
            }
        },
    )
}

/// Open macOS Local Network settings for the calling app; a no-op elsewhere.
#[napi]
pub async fn open_local_network_settings() -> Result<()> {
    local_network::open_local_network_settings()
        .await
        .map_err(native_error)
}

/// Check this process's Full Disk Access without opening macOS settings.
/// Resolves with null on platforms without an upfront permission request.
#[napi]
pub async fn check_full_disk_access() -> Result<Option<bool>> {
    filesystem_permissions::check_full_disk_access()
        .await
        .map_err(native_error)
}

/// Check screen/system-audio access without prompting or starting capture.
/// Resolves with null on platforms without an upfront permission request.
#[napi]
pub async fn check_screen_capture_access() -> Result<Option<bool>> {
    media::check_screen_capture_access()
        .await
        .map_err(native_error)
}

/// Check Accessibility access without prompting or initializing input.
/// Resolves with null on platforms without an upfront permission request.
#[napi]
pub async fn check_accessibility_access() -> Result<Option<bool>> {
    input::check_accessibility_access()
        .await
        .map_err(native_error)
}

/// Check this process's Full Disk Access and open macOS settings when denied.
/// Resolves with false while user authorization is required, or null elsewhere.
#[napi]
pub async fn request_full_disk_access() -> Result<Option<bool>> {
    filesystem_permissions::request_full_disk_access()
        .await
        .map_err(native_error)
}

/// Request this process's screen/system-audio access without starting capture.
/// Resolves with null on platforms without an upfront permission request.
#[napi]
pub async fn request_screen_capture_access() -> Result<Option<bool>> {
    media::request_screen_capture_access()
        .await
        .map_err(native_error)
}

/// Request this process's Accessibility access without initializing input.
/// Resolves with null on platforms without an upfront permission request.
#[napi]
pub async fn request_accessibility_access() -> Result<Option<bool>> {
    input::request_accessibility_access()
        .await
        .map_err(native_error)
}
