#![allow(unsafe_code)] // Win32 PowerCreateRequest/PowerSetRequest FFI.

use std::io;

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Power::{
    PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired,
    PowerRequestExecutionRequired, PowerRequestSystemRequired, PowerSetRequest,
};
use windows::Win32::System::Threading::{
    POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0,
};
use windows::core::PWSTR;

use super::KeepAwakeOutcome;

const POWER_REQUEST_CONTEXT_VERSION: u32 = 0;

struct PowerRequestHandle(HANDLE);

// SAFETY: Win32 power request handles are kernel objects synchronized by the
// enclosing `Mutex` and may be used or closed from any thread in the process.
unsafe impl Send for PowerRequestHandle {}

impl Drop for PowerRequestHandle {
    fn drop(&mut self) {
        // SAFETY: `self.0` is an owned valid handle created by `PowerCreateRequest`.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

#[derive(Default)]
pub(super) struct PlatformKeepAwake {
    handle: Option<PowerRequestHandle>,
    system_active: bool,
    execution_active: bool,
    display_active: bool,
}

fn create_power_request() -> io::Result<PowerRequestHandle> {
    let mut reason: Vec<u16> = "DeskFleet keep awake"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let context = REASON_CONTEXT {
        Version: POWER_REQUEST_CONTEXT_VERSION,
        Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
        Reason: REASON_CONTEXT_0 {
            SimpleReasonString: PWSTR::from_raw(reason.as_mut_ptr()),
        },
    };
    // SAFETY: `context` points to a valid null-terminated UTF-16 string for the
    // duration of the synchronous `PowerCreateRequest` call.
    let handle = unsafe { PowerCreateRequest(&raw const context) }
        .map_err(|error| io::Error::other(error.to_string()))?;
    Ok(PowerRequestHandle(handle))
}

impl PlatformKeepAwake {
    pub(super) async fn apply(
        &mut self,
        system: bool,
        display: bool,
    ) -> io::Result<KeepAwakeOutcome> {
        if !system && !display {
            self.release_all();
            return Ok(KeepAwakeOutcome::default());
        }

        if self.handle.is_none() {
            self.handle = Some(create_power_request()?);
        }
        let handle = self
            .handle
            .as_ref()
            .expect("power request handle was initialized")
            .0;

        let mut added_system = false;
        let mut added_execution = false;

        if system {
            if !self.system_active {
                // SAFETY: `handle` is an owned valid power request handle.
                unsafe { PowerSetRequest(handle, PowerRequestSystemRequired) }
                    .map_err(|error| io::Error::other(error.to_string()))?;
                self.system_active = true;
                added_system = true;
            }
            if !self.execution_active {
                // SAFETY: `handle` is an owned valid power request handle.
                match unsafe { PowerSetRequest(handle, PowerRequestExecutionRequired) } {
                    Ok(()) => {
                        self.execution_active = true;
                        added_execution = true;
                    }
                    Err(error) => {
                        tracing::debug!(
                            %error,
                            "PowerRequestExecutionRequired unavailable; keeping PowerRequestSystemRequired"
                        );
                    }
                }
            }
        } else {
            if self.execution_active {
                // SAFETY: `handle` is valid and `PowerRequestExecutionRequired` was set.
                let _ = unsafe { PowerClearRequest(handle, PowerRequestExecutionRequired) };
                self.execution_active = false;
            }
            if self.system_active {
                // SAFETY: `handle` is valid and `PowerRequestSystemRequired` was set.
                let _ = unsafe { PowerClearRequest(handle, PowerRequestSystemRequired) };
                self.system_active = false;
            }
        }

        if display {
            if !self.display_active {
                // SAFETY: `handle` is an owned valid power request handle.
                if let Err(error) = unsafe { PowerSetRequest(handle, PowerRequestDisplayRequired) }
                {
                    if added_execution {
                        let _ = unsafe { PowerClearRequest(handle, PowerRequestExecutionRequired) };
                        self.execution_active = false;
                    }
                    if added_system {
                        let _ = unsafe { PowerClearRequest(handle, PowerRequestSystemRequired) };
                        self.system_active = false;
                    }
                    if !self.system_active && !self.execution_active && !self.display_active {
                        self.handle = None;
                    }
                    return Err(io::Error::other(error.to_string()));
                }
                self.display_active = true;
            }
        } else if self.display_active {
            // SAFETY: `handle` is valid and `PowerRequestDisplayRequired` was set.
            let _ = unsafe { PowerClearRequest(handle, PowerRequestDisplayRequired) };
            self.display_active = false;
        }

        Ok(KeepAwakeOutcome {
            system_active: self.system_active || self.execution_active,
            display_active: self.display_active,
        })
    }

    fn release_all(&mut self) {
        if let Some(ref handle) = self.handle {
            if self.display_active {
                // SAFETY: handle is valid and request type was set.
                let _ = unsafe { PowerClearRequest(handle.0, PowerRequestDisplayRequired) };
                self.display_active = false;
            }
            if self.execution_active {
                // SAFETY: handle is valid and request type was set.
                let _ = unsafe { PowerClearRequest(handle.0, PowerRequestExecutionRequired) };
                self.execution_active = false;
            }
            if self.system_active {
                // SAFETY: handle is valid and request type was set.
                let _ = unsafe { PowerClearRequest(handle.0, PowerRequestSystemRequired) };
                self.system_active = false;
            }
        }
        self.handle = None;
    }
}
