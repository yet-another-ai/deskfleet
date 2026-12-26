//! Lock the local interactive session for the privacy screen emergency action.

#![allow(unsafe_code)]

use std::io;

/// Lock the current interactive OS session. Unlocking requires the local user's
/// normal OS credentials; this never sends input or changes the lock policy.
///
/// # Errors
/// Returns a platform failure when the lock request cannot be issued.
pub async fn lock_screen() -> io::Result<()> {
    #[cfg(target_os = "linux")]
    {
        commands::try_lock(
            &[
                ("loginctl", &["lock-session"]),
                ("xdg-screensaver", &["lock"]),
            ],
            std::time::Duration::from_secs(3),
        )
        .await
    }
    #[cfg(not(target_os = "linux"))]
    {
        tokio::task::spawn_blocking(platform::lock)
            .await
            .map_err(io::Error::other)?
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::{CString, c_char, c_void};
    use std::io;

    const RTLD_NOW: i32 = 2;
    const LOGIN_FRAMEWORK_PATHS: [&str; 2] = [
        "/System/Library/PrivateFrameworks/login.framework/login",
        "/System/Library/PrivateFrameworks/login.framework/Versions/A/login",
    ];

    unsafe extern "C" {
        fn dlopen(filename: *const c_char, flag: i32) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> i32;
    }

    pub(super) fn lock() -> io::Result<()> {
        let symbol = CString::new("SACLockScreenImmediate").map_err(io::Error::other)?;
        unsafe {
            for path in LOGIN_FRAMEWORK_PATHS {
                let filename = CString::new(path).map_err(io::Error::other)?;
                let handle = dlopen(filename.as_ptr(), RTLD_NOW);
                if handle.is_null() {
                    continue;
                }
                let function = dlsym(handle, symbol.as_ptr());
                if function.is_null() {
                    dlclose(handle);
                    continue;
                }
                // SAFETY: login.framework exports SACLockScreenImmediate as an
                // Objective-C C entry point with no arguments and an int status.
                let lock: extern "C" fn() -> i32 = std::mem::transmute(function);
                let status = lock();
                dlclose(handle);
                if status == 0 {
                    return Ok(());
                }
                return Err(io::Error::other(format!(
                    "SACLockScreenImmediate failed with status {status}"
                )));
            }
        }
        Err(io::Error::other(
            "macOS login.framework does not provide SACLockScreenImmediate",
        ))
    }
}

#[cfg(windows)]
mod platform {
    use std::io;

    pub(super) fn lock() -> io::Result<()> {
        // SAFETY: LockWorkStation has no preconditions and locks the current
        // interactive desktop session.
        unsafe { windows::Win32::System::Shutdown::LockWorkStation() }
            .map_err(|error| io::Error::other(error.to_string()))
    }
}

#[cfg(any(target_os = "linux", all(unix, test)))]
mod commands {
    use nix::sys::signal::{Signal, killpg};
    use nix::unistd::Pid;
    use std::io;
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::process::Command;
    use tokio::time::timeout;

    pub(super) async fn try_lock(attempts: &[(&str, &[&str])], limit: Duration) -> io::Result<()> {
        let mut last_error = io::Error::other("no lock command is available");
        for &(program, args) in attempts {
            match run(program, args, limit).await {
                Ok(()) => return Ok(()),
                Err(error) => last_error = error,
            }
        }
        Err(last_error)
    }

    async fn run(program: &str, args: &[&str], limit: Duration) -> io::Result<()> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?;
        let Ok(status) = timeout(limit, child.wait()).await else {
            // xdg-screensaver is a script. Stop its helpers as well, while
            // the unreaped child still owns this private process group ID.
            if let Some(id) = child.id().and_then(|id| i32::try_from(id).ok())
                && id > 1
                && killpg(Pid::from_raw(id), Signal::SIGKILL).is_ok()
            {
                child.wait().await?;
            } else {
                child.kill().await?;
            }
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("{program} timed out"),
            ));
        };
        let status = status?;
        if status.success() {
            Ok(())
        } else {
            Err(io::Error::other(format!(
                "{program} exited with status {status}"
            )))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[tokio::test]
        async fn timeout_is_reported_and_the_fallback_still_runs() {
            let limit = Duration::from_millis(100);
            let hung = ("sleep", &["30"][..]);
            let error = try_lock(&[hung], limit).await.unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);
            try_lock(&[hung, ("true", &[])], limit).await.unwrap();
        }

        #[tokio::test]
        async fn failed_commands_advance_only_until_success() {
            let limit = Duration::from_secs(3);
            let failure = ("false", &[][..]);
            assert!(try_lock(&[failure], limit).await.is_err());
            try_lock(&[failure, ("true", &[]), failure], limit)
                .await
                .unwrap();
        }
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
    use std::io;

    pub(super) fn lock() -> io::Result<()> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "locking the local screen is not supported on this platform",
        ))
    }
}
