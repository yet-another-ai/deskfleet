//! Daemon-owned Linux desktop access, independent of viewer lifetimes.

#[cfg(target_os = "linux")]
use deskfleet_linux_desktop::{Backend, backend};

/// Capture and input access in the selected Linux graphical session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DesktopAccess {
    pub screen_capture: bool,
    pub control: bool,
}

/// Identify the process's Linux session without connecting or requesting access.
#[must_use]
pub fn linux_backend() -> Option<&'static str> {
    #[cfg(target_os = "linux")]
    {
        backend().as_str()
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// Probe Windows Ctrl+Alt+Del support without starting capture or modifying
/// policy. Other platforms return false.
///
/// # Errors
/// Returns service-manager, registry, or worker errors.
pub async fn secure_attention_supported() -> Result<bool, String> {
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(deskfleet_windows_desktop::secure_attention_available)
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(windows))]
    {
        Ok(false)
    }
}

/// Check an already-supported desktop for access to raw pixels. The bridge and
/// scrcpy supply only encoded video and must never fall back to a host screen.
pub async fn preview_supported() -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    if crate::android_scrcpy::is_configured() {
        return Ok(false);
    }
    if crate::screen_bridge::supported().await?.is_some() {
        return Ok(false);
    }
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(deskfleet_windows_desktop::preview_supported)
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
    #[cfg(not(windows))]
    {
        Ok(true)
    }
}

/// Discover capture and encoding without requesting OS authorization.
pub async fn supported() -> Result<bool, String> {
    #[cfg(target_os = "linux")]
    if crate::android_scrcpy::is_configured() {
        return crate::android_scrcpy::supported().await;
    }
    if let Some(supported) = crate::screen_bridge::supported().await? {
        return Ok(supported);
    }
    #[cfg(target_os = "linux")]
    {
        let selected = backend();
        if selected == Backend::Unavailable {
            return Ok(false);
        }
        if selected == Backend::Wayland
            && !deskfleet_wayland::supported()
                .await
                .map_err(|error| error.to_string())?
        {
            return Ok(false);
        }
        tokio::task::spawn_blocking(move || {
            let capture = match selected {
                Backend::Wayland => {
                    deskfleet_wayland::wlr_capture_available()
                        || deskfleet_gstreamer_media::capture_available()
                }
                Backend::X11 => deskfleet_x11::probe().is_ok_and(|access| access.screen_capture),
                Backend::Unavailable => false,
            };
            capture && deskfleet_gstreamer_media::encoding_available()
        })
        .await
        .map_err(|error| error.to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(cfg!(any(target_os = "macos", target_os = "windows")))
    }
}

/// Request a shared Wayland grant or check X11 access without a Portal dialog.
/// Only Wayland persists a restoration token under the daemon directory.
/// `reselect_sources` replaces Wayland's grant with a fresh local screen selection.
pub async fn request_linux(
    directory: String,
    reselect_sources: bool,
) -> Result<DesktopAccess, String> {
    #[cfg(target_os = "linux")]
    {
        if crate::android_scrcpy::is_configured() {
            let _ = directory;
            return crate::android_scrcpy::check_access().await;
        }
        if let Some(access) = crate::screen_bridge::check_access().await? {
            let _ = directory;
            return Ok(access);
        }
        match backend() {
            Backend::Wayland => {
                let access =
                    match deskfleet_wayland::request_access(directory.into(), reselect_sources)
                        .await
                    {
                        Ok(access) => access,
                        Err(
                            deskfleet_wayland::Error::Cancelled
                            | deskfleet_wayland::Error::PermissionDenied,
                        ) => {
                            return Ok(DesktopAccess::default());
                        }
                        Err(error) => return Err(error.to_string()),
                    };
                Ok(DesktopAccess {
                    screen_capture: access.screen_capture,
                    control: access.control,
                })
            }
            Backend::X11 | Backend::Unavailable => check_linux().await,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (directory, reselect_sources);
        Ok(DesktopAccess::default())
    }
}

/// Inspect existing access without prompting or starting a media consumer.
pub async fn check_linux() -> Result<DesktopAccess, String> {
    #[cfg(target_os = "linux")]
    {
        if crate::android_scrcpy::is_configured() {
            return crate::android_scrcpy::check_access().await;
        }
        if let Some(access) = crate::screen_bridge::check_access().await? {
            return Ok(access);
        }
        match backend() {
            Backend::Wayland => {
                let access = deskfleet_wayland::check_access();
                Ok(DesktopAccess {
                    screen_capture: access.screen_capture,
                    control: access.control,
                })
            }
            Backend::X11 => tokio::task::spawn_blocking(|| {
                let access = deskfleet_x11::probe().map_err(|error| error.to_string())?;
                Ok(DesktopAccess {
                    screen_capture: access.screen_capture,
                    control: access.control,
                })
            })
            .await
            .map_err(|error| error.to_string())?,
            Backend::Unavailable => Err("no Linux graphical session is available".into()),
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(DesktopAccess::default())
    }
}

/// Wait for shared authorization changes. X11 has no retained Portal grant.
pub async fn wait_linux(seen: u32) -> Option<u32> {
    #[cfg(target_os = "linux")]
    if !crate::android_scrcpy::is_configured()
        && !crate::screen_bridge::has_self_bridge_candidate()
        && backend() == Backend::Wayland
    {
        return deskfleet_wayland::wait_for_access_change(seen).await;
    }
    let _ = seen;
    None
}

/// Cancel pending authorization and close daemon-owned Portal resources.
/// X11 connections are scoped to their capture/input workers instead.
pub async fn close_linux() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if !crate::android_scrcpy::is_configured()
        && !crate::screen_bridge::has_self_bridge_candidate()
        && backend() == Backend::Wayland
    {
        return deskfleet_wayland::shutdown()
            .await
            .map_err(|error| error.to_string());
    }
    Ok(())
}
