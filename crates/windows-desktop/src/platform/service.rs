use parking_lot::Mutex;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};

use windows::Win32::System::Services::*;
use windows::core::{PCWSTR, PWSTR};

use super::{MAINTENANCE_SERVICE_NAME, SERVICE_NAME, broker, error, maintenance, wide};

// Each executable dispatches exactly one SERVICE_WIN32_OWN_PROCESS service.
// SCM control callbacks and the blocking dispatcher share that process's state.

static STOP: AtomicBool = AtomicBool::new(false);
static FAILURE: Mutex<Option<String>> = Mutex::new(None);

pub(super) fn run() -> io::Result<()> {
    dispatch(SERVICE_NAME, desktop_main)
}

pub(super) fn run_maintenance() -> io::Result<()> {
    dispatch(MAINTENANCE_SERVICE_NAME, maintenance_main)
}

fn dispatch(name: &str, entry: unsafe extern "system" fn(u32, *mut PWSTR)) -> io::Result<()> {
    STOP.store(false, Ordering::Release);
    let mut name = wide(name);
    let table = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: PWSTR(name.as_mut_ptr()),
            lpServiceProc: Some(entry),
        },
        SERVICE_TABLE_ENTRYW::default(),
    ];
    // SAFETY: The terminated service table and function pointer remain valid for
    // the blocking dispatcher lifetime; callbacks never unwind across the ABI.
    unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) }.map_err(error)?;
    if let Some(failure) = FAILURE.lock().take() {
        return Err(io::Error::other(failure));
    }
    Ok(())
}

unsafe extern "system" fn desktop_main(_: u32, _: *mut PWSTR) {
    service_main(SERVICE_NAME, "desktop service panicked", |ready| {
        broker::serve(&STOP, ready)
    });
}

unsafe extern "system" fn maintenance_main(_: u32, _: *mut PWSTR) {
    service_main(
        MAINTENANCE_SERVICE_NAME,
        "maintenance service panicked",
        |ready| maintenance::serve(&STOP, ready),
    );
}

fn service_main(
    name: &str,
    panic_message: &str,
    serve: impl FnOnce(&dyn Fn() -> io::Result<()>) -> io::Result<()> + std::panic::UnwindSafe,
) {
    let result = std::panic::catch_unwind(|| {
        let name = wide(name);
        // SAFETY: The service name is null terminated and the callback is static.
        let handle =
            unsafe { RegisterServiceCtrlHandlerExW(PCWSTR(name.as_ptr()), Some(control), None) }
                .map_err(error)?;
        report(handle, SERVICE_START_PENDING, 0)?;
        let result = serve(&|| report(handle, SERVICE_RUNNING, 0));
        let code = if result.is_ok() { 0 } else { 1066 };
        report(handle, SERVICE_STOPPED, code)?;
        result
    });
    let failure = match result {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(error.to_string()),
        Err(_) => Some(panic_message.into()),
    };
    *FAILURE.lock() = failure;
}

unsafe extern "system" fn control(
    code: u32,
    _: u32,
    _: *mut std::ffi::c_void,
    _: *mut std::ffi::c_void,
) -> u32 {
    match code {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            STOP.store(true, Ordering::Release);
            0
        }
        SERVICE_CONTROL_INTERROGATE => 0,
        _ => 120,
    }
}

fn report(
    handle: SERVICE_STATUS_HANDLE,
    state: SERVICE_STATUS_CURRENT_STATE,
    exit_code: u32,
) -> io::Result<()> {
    let status = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
        } else {
            0
        },
        dwWin32ExitCode: exit_code,
        dwServiceSpecificExitCode: u32::from(exit_code != 0),
        dwWaitHint: if state == SERVICE_START_PENDING {
            10_000
        } else {
            0
        },
        ..Default::default()
    };
    // SAFETY: The handler and status structure are valid for the synchronous call.
    unsafe { SetServiceStatus(handle, &status) }.map_err(error)
}
