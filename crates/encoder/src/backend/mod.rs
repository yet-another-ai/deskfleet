use crate::{EncoderError, types::Codec};

#[cfg(any(target_os = "macos", target_os = "windows", test))]
mod fallback;

#[cfg(target_os = "macos")]
mod macos;

#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
mod linux;

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod stub;

#[cfg(target_os = "macos")]
pub use macos::PlatformEncoder;

#[cfg(target_os = "windows")]
pub use windows::PlatformEncoder;

#[cfg(target_os = "linux")]
pub(crate) use linux::{PlatformEncoder, va_capture_available};

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub(crate) use stub::PlatformEncoder;

#[cfg(target_os = "linux")]
pub(crate) fn platform_supported_codecs(display_id: u32) -> Result<Vec<Codec>, EncoderError> {
    let source_exists = deskfleet_capture::displays()
        .map_err(|error| EncoderError::Platform(error.to_string()))?
        .iter()
        .any(|display| display.id == display_id);
    Ok(if source_exists {
        linux::supported_codecs()
    } else {
        Vec::new()
    })
}

#[cfg(target_os = "macos")]
pub fn platform_supported_codecs(_display_id: u32) -> Result<Vec<Codec>, EncoderError> {
    macos::supported_codecs()
}

#[cfg(target_os = "windows")]
pub fn platform_supported_codecs(display_id: u32) -> Result<Vec<Codec>, EncoderError> {
    windows::supported_codecs(display_id)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub(crate) fn platform_supported_codecs(_display_id: u32) -> Result<Vec<Codec>, EncoderError> {
    Ok(Vec::new())
}

#[cfg(target_os = "linux")]
pub(crate) fn platform_supported_codecs_for_host() -> Result<Vec<Codec>, EncoderError> {
    Ok(linux::supported_codecs())
}

#[cfg(target_os = "macos")]
pub(crate) fn platform_supported_codecs_for_host() -> Result<Vec<Codec>, EncoderError> {
    macos::supported_codecs()
}

#[cfg(target_os = "windows")]
pub(crate) fn platform_supported_codecs_for_host() -> Result<Vec<Codec>, EncoderError> {
    windows::supported_codecs_for_host()
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
pub(crate) fn platform_supported_codecs_for_host() -> Result<Vec<Codec>, EncoderError> {
    Ok(Vec::new())
}
