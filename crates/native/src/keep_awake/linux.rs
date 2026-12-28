use std::io;
use std::time::Duration;

use zbus::{Connection, OwnedFd, Proxy};

use super::KeepAwakeOutcome;

const INHIBIT_TIMEOUT: Duration = Duration::from_secs(2);
const INHIBIT_WHAT: &str = "sleep:handle-lid-switch:idle";
const INHIBIT_WHO: &str = "DeskFleet";
const INHIBIT_WHY: &str = "Keep awake for DeskFleet";
const INHIBIT_MODE: &str = "block";

#[derive(Default)]
pub(super) struct PlatformKeepAwake {
    inhibit_fd: Option<OwnedFd>,
}

async fn acquire_logind_inhibit() -> zbus::Result<OwnedFd> {
    let connection = Connection::system().await?;
    let manager = Proxy::new(
        &connection,
        "org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
    )
    .await?;
    manager
        .call(
            "Inhibit",
            &(INHIBIT_WHAT, INHIBIT_WHO, INHIBIT_WHY, INHIBIT_MODE),
        )
        .await
}

async fn acquire_inhibit() -> io::Result<OwnedFd> {
    match tokio::time::timeout(INHIBIT_TIMEOUT, acquire_logind_inhibit()).await {
        Ok(Ok(fd)) => Ok(fd),
        Ok(Err(error)) => Err(io::Error::other(error.to_string())),
        Err(_) => Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "systemd-logind Inhibit timed out",
        )),
    }
}

impl PlatformKeepAwake {
    pub(super) async fn apply(
        &mut self,
        system: bool,
        _display: bool,
    ) -> io::Result<KeepAwakeOutcome> {
        if system {
            if self.inhibit_fd.is_none() {
                match acquire_inhibit().await {
                    Ok(fd) => self.inhibit_fd = Some(fd),
                    Err(error) => {
                        tracing::debug!(
                            %error,
                            "systemd-logind sleep inhibitor is unavailable"
                        );
                    }
                }
            }
        } else {
            self.inhibit_fd = None;
        }

        // Desktop display/screensaver inhibition on Linux is layered on top by
        // the desktop host (Electron powerSaveBlocker) when `display_active` is false.
        Ok(KeepAwakeOutcome {
            system_active: self.inhibit_fd.is_some(),
            display_active: false,
        })
    }
}
