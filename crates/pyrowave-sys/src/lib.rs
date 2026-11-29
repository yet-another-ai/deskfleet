//! Low-level static FFI bindings to `Themaister/pyrowave`.
//!
//! - On Windows, Linux, and Android this links PyroWave's Vulkan compute backend
//!   with Granite's minimal Vulkan subset and `volk` runtime loader.
//! - On macOS and iOS this links PyroWave's native Metal backend (Apple7+ GPUs)
//!   plus a thin CPU-readback decoder helper.

#![allow(
    non_camel_case_types,
    non_snake_case,
    non_upper_case_globals,
    unsafe_code
)]

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
pub mod vulkan;

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub mod metal;

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
pub use vulkan::*;

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub use metal::*;

#[cfg(test)]
mod tests {
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    #[test]
    fn api_version_matches_header_constants() {
        let mut major = 0u32;
        let mut minor = 0u32;
        let mut patch = 0u32;
        // SAFETY: Output pointers are valid and properly aligned.
        unsafe {
            crate::pyrowave_get_api_version(&mut major, &mut minor, &mut patch);
        }
        assert_eq!(major, crate::PYROWAVE_API_VERSION_MAJOR);
        assert_eq!(minor, crate::PYROWAVE_API_VERSION_MINOR);
        assert_eq!(patch, crate::PYROWAVE_API_VERSION_PATCH);
    }
}
