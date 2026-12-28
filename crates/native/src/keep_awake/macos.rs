#![allow(unsafe_code)] // IOKit IOPMAssertionCreateWithName FFI.

use std::io;

use objc2_core_foundation::CFString;
use objc2_io_kit::{
    IOPMAssertionCreateWithName, IOPMAssertionID, IOPMAssertionRelease, kIOPMAssertionLevelOn,
    kIOPMNullAssertionID, kIOReturnSuccess,
};

use super::KeepAwakeOutcome;

// PreventSystemSleep keeps AC-powered closed-lid MacBooks awake in DarkWake
// (CPU + network stay online) and yields automatically on battery.
const ASSERTION_SYSTEM_AC: &str = "PreventSystemSleep";
const ASSERTION_SYSTEM_IDLE: &str = "PreventUserIdleSystemSleep";
const ASSERTION_DISPLAY_IDLE: &str = "PreventUserIdleDisplaySleep";

const REASON_AGENT_WORK: &str = "DeskFleet Agent work";
const REASON_REMOTE_CONTROL: &str = "DeskFleet remote control";

#[derive(Default)]
pub(super) struct PlatformKeepAwake {
    system_ac: Option<IOPMAssertionID>,
    system_idle: Option<IOPMAssertionID>,
    display_idle: Option<IOPMAssertionID>,
}

fn create_assertion(
    assertion_type: &'static str,
    reason: &'static str,
) -> io::Result<IOPMAssertionID> {
    let assertion_type = CFString::from_static_str(assertion_type);
    let reason = CFString::from_static_str(reason);
    let mut id: IOPMAssertionID = kIOPMNullAssertionID;
    // SAFETY: Both `CFString` references are valid non-null strings and `id`
    // points to a valid writable `IOPMAssertionID`.
    let status = unsafe {
        IOPMAssertionCreateWithName(
            Some(&assertion_type),
            kIOPMAssertionLevelOn,
            Some(&reason),
            &raw mut id,
        )
    };
    if status == kIOReturnSuccess {
        Ok(id)
    } else {
        Err(io::Error::other(format!(
            "IOPMAssertionCreateWithName failed with status {status:#x}"
        )))
    }
}

fn release_assertion(slot: &mut Option<IOPMAssertionID>) {
    if let Some(id) = slot.take()
        && id != kIOPMNullAssertionID
    {
        let _ = IOPMAssertionRelease(id);
    }
}

impl PlatformKeepAwake {
    pub(super) async fn apply(
        &mut self,
        system: bool,
        display: bool,
    ) -> io::Result<KeepAwakeOutcome> {
        let mut created_idle = false;
        let mut created_ac = false;

        if system {
            if self.system_idle.is_none() {
                self.system_idle =
                    Some(create_assertion(ASSERTION_SYSTEM_IDLE, REASON_AGENT_WORK)?);
                created_idle = true;
            }
            if self.system_ac.is_none() {
                match create_assertion(ASSERTION_SYSTEM_AC, REASON_AGENT_WORK) {
                    Ok(id) => {
                        self.system_ac = Some(id);
                        created_ac = true;
                    }
                    Err(error) => {
                        tracing::warn!(
                            %error,
                            "macOS PreventSystemSleep assertion unavailable; falling back to idle assertion"
                        );
                    }
                }
            }
        } else {
            release_assertion(&mut self.system_ac);
            release_assertion(&mut self.system_idle);
        }

        if display {
            if self.display_idle.is_none() {
                match create_assertion(ASSERTION_DISPLAY_IDLE, REASON_REMOTE_CONTROL) {
                    Ok(id) => self.display_idle = Some(id),
                    Err(error) => {
                        if created_ac {
                            release_assertion(&mut self.system_ac);
                        }
                        if created_idle {
                            release_assertion(&mut self.system_idle);
                        }
                        return Err(error);
                    }
                }
            }
        } else {
            release_assertion(&mut self.display_idle);
        }

        Ok(KeepAwakeOutcome {
            system_active: self.system_idle.is_some() || self.system_ac.is_some(),
            display_active: self.display_idle.is_some(),
        })
    }
}
