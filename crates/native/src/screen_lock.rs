//! Lock the local interactive session for the privacy screen emergency action.

#![allow(unsafe_code)]

use std::io;

/// Lock the current interactive OS session. Unlocking requires the local user's
/// normal OS credentials; this never sends input or changes the lock policy.
///
/// # Errors
/// Returns a platform failure when the lock request cannot be issued.
pub fn lock_screen() -> io::Result<()> {
    platform::lock()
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

#[cfg(target_os = "linux")]
mod platform {
    use std::io;
    use std::process::Command;

    pub(super) fn lock() -> io::Result<()> {
        let attempts: [(&str, &[&str]); 2] = [
            ("loginctl", &["lock-session"]),
            ("xdg-screensaver", &["lock"]),
        ];
        let mut last_error = None;
        for (program, args) in attempts {
            match Command::new(program).args(args).status() {
                Ok(status) if status.success() => return Ok(()),
                Ok(status) => {
                    last_error = Some(io::Error::other(format!(
                        "{program} exited with status {status}"
                    )));
                }
                Err(error) => last_error = Some(error),
            }
        }
        Err(last_error.unwrap_or_else(|| io::Error::other("no lock command is available")))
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
