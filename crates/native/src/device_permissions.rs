//! Device permission queries, prompts, and settings deep-links for desktop clients.

use std::io;

#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

/// Authorization state of a desktop device permission for the calling process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DevicePermissionStatus {
    /// The user has not been asked for this permission yet.
    Default,
    /// Access is allowed.
    Granted,
    /// Access is blocked in system settings or restricted by policy.
    Denied,
    /// Access is unavailable in this process context.
    Unsupported,
}

#[derive(Debug, thiserror::Error)]
pub enum DevicePermissionError {
    #[error("device permission worker failed: {0}")]
    Worker(#[from] tokio::task::JoinError),
    #[error("cannot open {pane} settings: {source}")]
    OpenSettings {
        pane: &'static str,
        #[source]
        source: io::Error,
    },
    #[error("cannot read microphone privacy settings: {0}")]
    QuerySettings(#[source] io::Error),
}

/// Check this process's microphone authorization without prompting.
///
/// Returns `None` on platforms without a desktop microphone privacy setting.
///
/// # Errors
/// Returns an error if the blocking worker or Windows privacy settings query fails.
pub async fn check_microphone_access()
-> Result<Option<DevicePermissionStatus>, DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        Ok(Some(
            tokio::task::spawn_blocking(macos::check_microphone).await?,
        ))
    }
    #[cfg(windows)]
    {
        Ok(Some(
            tokio::task::spawn_blocking(windows::check_microphone)
                .await?
                .map_err(DevicePermissionError::QuerySettings)?,
        ))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(None)
    }
}

/// Request microphone authorization for this process.
///
/// On macOS, prompts only when authorization has not been determined yet and opens
/// System Settings when access was already denied. On Windows, opens Microphone
/// privacy settings when access is denied. Returns `None` on other platforms.
///
/// # Errors
/// Returns an error if the blocking worker, settings query, or opening settings fails.
pub async fn request_microphone_access()
-> Result<Option<DevicePermissionStatus>, DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        Ok(Some(
            tokio::task::spawn_blocking(|| {
                resolve_request(macos::check_microphone(), macos::request_microphone, || {
                    crate::permission_settings::open("Privacy_Microphone").map_err(|source| {
                        DevicePermissionError::OpenSettings {
                            pane: "Microphone",
                            source,
                        }
                    })
                })
            })
            .await??,
        ))
    }
    #[cfg(windows)]
    {
        Ok(Some(
            tokio::task::spawn_blocking(|| {
                let current =
                    windows::check_microphone().map_err(DevicePermissionError::QuerySettings)?;
                if current == DevicePermissionStatus::Denied {
                    windows::open_microphone_settings().map_err(|source| {
                        DevicePermissionError::OpenSettings {
                            pane: "Microphone",
                            source,
                        }
                    })?;
                }
                Ok::<_, DevicePermissionError>(current)
            })
            .await??,
        ))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        Ok(None)
    }
}

/// Open the OS microphone privacy settings pane; a no-op on unsupported platforms.
///
/// # Errors
/// Returns an error if System Settings cannot be opened or the worker fails.
pub async fn open_microphone_settings() -> Result<(), DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(|| {
            crate::permission_settings::open("Privacy_Microphone").map_err(|source| {
                DevicePermissionError::OpenSettings {
                    pane: "Microphone",
                    source,
                }
            })
        })
        .await??;
    }
    #[cfg(windows)]
    {
        tokio::task::spawn_blocking(|| {
            windows::open_microphone_settings().map_err(|source| {
                DevicePermissionError::OpenSettings {
                    pane: "Microphone",
                    source,
                }
            })
        })
        .await??;
    }
    Ok(())
}

/// Check this process's speech recognition authorization without prompting.
///
/// Returns `None` outside macOS.
///
/// # Errors
/// Returns an error if the blocking worker fails to complete.
pub async fn check_speech_recognition_access()
-> Result<Option<DevicePermissionStatus>, DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        Ok(Some(
            tokio::task::spawn_blocking(macos::check_speech_recognition).await?,
        ))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(None)
    }
}

/// Request speech recognition authorization for this process.
///
/// On macOS, prompts only when authorization has not been determined yet and opens
/// Speech Recognition settings when access was already denied. Returns `None` elsewhere.
///
/// # Errors
/// Returns an error if the blocking worker or opening System Settings fails.
pub async fn request_speech_recognition_access()
-> Result<Option<DevicePermissionStatus>, DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        Ok(Some(
            tokio::task::spawn_blocking(|| {
                resolve_request(
                    macos::check_speech_recognition(),
                    macos::request_speech_recognition,
                    || {
                        crate::permission_settings::open("Privacy_SpeechRecognition").map_err(
                            |source| DevicePermissionError::OpenSettings {
                                pane: "Speech Recognition",
                                source,
                            },
                        )
                    },
                )
            })
            .await??,
        ))
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(None)
    }
}

/// Open the macOS Speech Recognition privacy pane; a no-op on other platforms.
///
/// # Errors
/// Returns an error if System Settings cannot be opened or the worker fails.
pub async fn open_speech_recognition_settings() -> Result<(), DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(|| {
            crate::permission_settings::open("Privacy_SpeechRecognition").map_err(|source| {
                DevicePermissionError::OpenSettings {
                    pane: "Speech Recognition",
                    source,
                }
            })
        })
        .await??;
    }
    Ok(())
}

/// Open the macOS Screen & System Audio Recording privacy pane; a no-op elsewhere.
///
/// # Errors
/// Returns an error if System Settings cannot be opened or the worker fails.
pub async fn open_screen_capture_settings() -> Result<(), DevicePermissionError> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(|| {
            crate::permission_settings::open("Privacy_ScreenCapture").map_err(|source| {
                DevicePermissionError::OpenSettings {
                    pane: "Screen Recording",
                    source,
                }
            })
        })
        .await??;
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn from_macos_tag(tag: u8) -> DevicePermissionStatus {
    match tag {
        1 => DevicePermissionStatus::Default,
        2 => DevicePermissionStatus::Granted,
        3 => DevicePermissionStatus::Denied,
        _ => DevicePermissionStatus::Unsupported,
    }
}

#[cfg(any(target_os = "macos", test))]
fn resolve_request(
    previous: DevicePermissionStatus,
    request: impl FnOnce() -> DevicePermissionStatus,
    open_settings: impl FnOnce() -> Result<(), DevicePermissionError>,
) -> Result<DevicePermissionStatus, DevicePermissionError> {
    match previous {
        DevicePermissionStatus::Default => Ok(request()),
        DevicePermissionStatus::Denied => {
            open_settings()?;
            Ok(DevicePermissionStatus::Denied)
        }
        DevicePermissionStatus::Granted | DevicePermissionStatus::Unsupported => Ok(previous),
    }
}

#[cfg(any(windows, test))]
fn evaluate_windows_microphone_consent<'a>(
    values: impl IntoIterator<Item = Option<&'a str>>,
) -> DevicePermissionStatus {
    for value in values.into_iter().flatten() {
        if value.trim().eq_ignore_ascii_case("deny") {
            return DevicePermissionStatus::Denied;
        }
    }
    DevicePermissionStatus::Granted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn macos_status_tags_map_known_values_and_default_unknown_to_unsupported() {
        assert_eq!(from_macos_tag(0), DevicePermissionStatus::Unsupported);
        assert_eq!(from_macos_tag(1), DevicePermissionStatus::Default);
        assert_eq!(from_macos_tag(2), DevicePermissionStatus::Granted);
        assert_eq!(from_macos_tag(3), DevicePermissionStatus::Denied);
        assert_eq!(from_macos_tag(99), DevicePermissionStatus::Unsupported);
    }

    #[test]
    fn resolve_request_prompts_only_from_default_and_opens_settings_when_already_denied() {
        let mut prompted = false;
        let mut opened = false;
        let granted = resolve_request(
            DevicePermissionStatus::Default,
            || {
                prompted = true;
                DevicePermissionStatus::Granted
            },
            || {
                opened = true;
                Ok(())
            },
        )
        .expect("default request succeeds");
        assert_eq!(granted, DevicePermissionStatus::Granted);
        assert!(prompted);
        assert!(!opened);

        let mut opened_after_initial_deny = false;
        let denied = resolve_request(
            DevicePermissionStatus::Default,
            || DevicePermissionStatus::Denied,
            || {
                opened_after_initial_deny = true;
                Ok(())
            },
        )
        .expect("initial denial does not fail");
        assert_eq!(denied, DevicePermissionStatus::Denied);
        assert!(!opened_after_initial_deny);

        let mut prompted_when_denied = false;
        let mut opened_when_denied = false;
        let still_denied = resolve_request(
            DevicePermissionStatus::Denied,
            || {
                prompted_when_denied = true;
                DevicePermissionStatus::Granted
            },
            || {
                opened_when_denied = true;
                Ok(())
            },
        )
        .expect("denied request opens settings");
        assert_eq!(still_denied, DevicePermissionStatus::Denied);
        assert!(!prompted_when_denied);
        assert!(opened_when_denied);

        for terminal in [
            DevicePermissionStatus::Granted,
            DevicePermissionStatus::Unsupported,
        ] {
            let result = resolve_request(
                terminal,
                || panic!("terminal status must not prompt"),
                || panic!("terminal status must not open settings"),
            )
            .expect("terminal status returns unchanged");
            assert_eq!(result, terminal);
        }
    }

    #[test]
    fn windows_microphone_consent_requires_no_denials_across_device_user_and_desktop_keys() {
        assert_eq!(
            evaluate_windows_microphone_consent([Some("Allow"), Some("Allow"), Some("Allow")]),
            DevicePermissionStatus::Granted,
        );
        assert_eq!(
            evaluate_windows_microphone_consent([None, None, None]),
            DevicePermissionStatus::Granted,
        );
        assert_eq!(
            evaluate_windows_microphone_consent([Some("Deny"), Some("Allow"), Some("Allow")]),
            DevicePermissionStatus::Denied,
        );
        assert_eq!(
            evaluate_windows_microphone_consent([Some("Allow"), Some("deny"), Some("Allow")]),
            DevicePermissionStatus::Denied,
        );
        assert_eq!(
            evaluate_windows_microphone_consent([Some("Allow"), None, Some("  DENY ")]),
            DevicePermissionStatus::Denied,
        );
    }
}
