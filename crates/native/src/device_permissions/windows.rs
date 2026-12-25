#![allow(unsafe_code)] // Read-only registry queries and ShellExecuteExW require Win32 FFI.

use std::io;

use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS};
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RegGetValueW,
};
use windows::Win32::UI::Shell::{SHELLEXECUTEINFOW, ShellExecuteExW};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
use windows::core::{PCWSTR, w};

use super::{DevicePermissionStatus, evaluate_windows_microphone_consent};

const CONSENT_ROOT: PCWSTR = w!(
    "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone"
);
const NON_PACKAGED_CONSENT: PCWSTR = w!(
    "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged"
);

pub(super) fn check_microphone() -> io::Result<DevicePermissionStatus> {
    let device = read_consent_value(HKEY_LOCAL_MACHINE, CONSENT_ROOT)?;
    let user = read_consent_value(HKEY_CURRENT_USER, CONSENT_ROOT)?;
    let desktop = read_consent_value(HKEY_CURRENT_USER, NON_PACKAGED_CONSENT)?;
    Ok(evaluate_windows_microphone_consent([
        device.as_deref(),
        user.as_deref(),
        desktop.as_deref(),
    ]))
}

pub(super) fn open_microphone_settings() -> io::Result<()> {
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        lpVerb: w!("open"),
        lpFile: w!("ms-settings:privacy-microphone"),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    // SAFETY: Fixed UTF-16 literals outlive this synchronous ShellExecuteExW call.
    unsafe { ShellExecuteExW(&mut info) }.map_err(|error| io::Error::other(error.to_string()))?;
    Ok(())
}

fn read_consent_value(root: HKEY, subkey: PCWSTR) -> io::Result<Option<String>> {
    let mut size = 0u32;
    // SAFETY: Fixed registry key and value names; querying the required byte size
    // passes a null output buffer and valid size pointer.
    let status = unsafe {
        RegGetValueW(
            root,
            subkey,
            w!("Value"),
            RRF_RT_REG_SZ,
            None,
            None,
            Some(&raw mut size),
        )
    };
    if matches!(status, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status.0 as i32));
    }
    if size < 2 {
        return Ok(Some(String::new()));
    }
    let mut buffer = vec![0u16; (size as usize).div_ceil(2)];
    let mut byte_len = u32::try_from(buffer.len() * size_of::<u16>())
        .map_err(|_| io::Error::other("registry value exceeds supported size"))?;
    // SAFETY: Buffer owns `byte_len` writable bytes aligned for UTF-16 output.
    let status = unsafe {
        RegGetValueW(
            root,
            subkey,
            w!("Value"),
            RRF_RT_REG_SZ,
            None,
            Some(buffer.as_mut_ptr().cast()),
            Some(&raw mut byte_len),
        )
    };
    if matches!(status, ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status.0 as i32));
    }
    let units = (byte_len as usize / 2).min(buffer.len());
    let text = String::from_utf16_lossy(&buffer[..units]);
    Ok(Some(text.trim_end_matches('\0').to_owned()))
}
