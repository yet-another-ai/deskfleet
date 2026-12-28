//! Native operating-system sleep prevention for DeskFleet hosts.

use std::io;
use std::sync::LazyLock;

use tokio::sync::Mutex;

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

/// Desired OS keep-awake state for the local machine.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct KeepAwakeRequest {
    /// Keep the system and network awake while allowing the display to sleep.
    pub system: bool,
    /// Keep the display awake for remote desktop viewing and control.
    pub display: bool,
}

impl KeepAwakeRequest {
    /// Normalize so display keep-awake always implies system keep-awake.
    #[must_use]
    pub const fn normalized(self) -> Self {
        Self {
            system: self.system || self.display,
            display: self.display,
        }
    }
}

/// Active native OS keep-awake capabilities after applying a request.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct KeepAwakeOutcome {
    /// Whether native OS system keep-awake is active.
    pub system_active: bool,
    /// Whether native OS display keep-awake is active.
    pub display_active: bool,
}

#[cfg(all(target_os = "linux", not(target_env = "ohos")))]
type ActivePlatform = linux::PlatformKeepAwake;
#[cfg(target_os = "macos")]
type ActivePlatform = macos::PlatformKeepAwake;
#[cfg(windows)]
type ActivePlatform = windows::PlatformKeepAwake;

#[cfg(not(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "macos",
    windows
)))]
#[derive(Default)]
struct ActivePlatform;

#[cfg(not(any(
    all(target_os = "linux", not(target_env = "ohos")),
    target_os = "macos",
    windows
)))]
impl ActivePlatform {
    async fn apply(&mut self, _system: bool, _display: bool) -> io::Result<KeepAwakeOutcome> {
        Ok(KeepAwakeOutcome::default())
    }
}

static STATE: LazyLock<Mutex<ActivePlatform>> =
    LazyLock::new(|| Mutex::new(ActivePlatform::default()));

/// Apply the desired OS keep-awake state for this process.
///
/// Repeated calls update assertions idempotently; passing `system: false, display: false`
/// releases all held assertions.
///
/// # Errors
/// Returns an I/O error if the platform rejects creating a required power assertion.
pub async fn set_keep_awake(request: KeepAwakeRequest) -> io::Result<KeepAwakeOutcome> {
    let normalized = request.normalized();
    let mut state = STATE.lock().await;
    state.apply(normalized.system, normalized.display).await
}

#[cfg(all(test, any(target_os = "macos", windows)))]
mod tests {
    use super::{KeepAwakeOutcome, KeepAwakeRequest, set_keep_awake};

    #[tokio::test]
    async fn toggle_and_release_native_keep_awake() {
        let off = set_keep_awake(KeepAwakeRequest {
            system: false,
            display: false,
        })
        .await
        .expect("releasing idle keep-awake succeeds");
        assert_eq!(off, KeepAwakeOutcome::default());

        let system_only = set_keep_awake(KeepAwakeRequest {
            system: true,
            display: false,
        })
        .await
        .expect("enabling system keep-awake succeeds");
        assert_eq!(
            system_only,
            KeepAwakeOutcome {
                system_active: true,
                display_active: false,
            }
        );

        let with_display = set_keep_awake(KeepAwakeRequest {
            system: true,
            display: true,
        })
        .await
        .expect("enabling display keep-awake succeeds");
        assert_eq!(
            with_display,
            KeepAwakeOutcome {
                system_active: true,
                display_active: true,
            }
        );

        let released = set_keep_awake(KeepAwakeRequest {
            system: false,
            display: false,
        })
        .await
        .expect("releasing keep-awake succeeds");
        assert_eq!(released, KeepAwakeOutcome::default());
    }
}
