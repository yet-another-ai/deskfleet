//! Select the same physical adapter as the presentation window on multi-GPU hosts.

use super::Device;
use crate::PyroWaveError;

impl Device {
    /// Open PyroWave on the renderer's adapter and driver.
    ///
    /// # Errors
    /// Returns an error if the renderer uses an incompatible backend or its
    /// adapter cannot run PyroWave.
    #[allow(unsafe_code)]
    pub fn for_renderer(renderer: &wgpu::Device) -> Result<Self, PyroWaveError> {
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            // SAFETY: retain the actual Metal device while the guard is live.
            let native = unsafe { renderer.as_hal::<wgpu::hal::api::Metal>() }
                .ok_or(PyroWaveError::Unavailable("renderer requires Metal"))?
                .raw_device()
                .clone();
            Self::from_metal_device(native)
        }
        #[cfg(any(target_os = "linux", target_os = "android", target_os = "windows"))]
        {
            #[cfg(windows)]
            // SAFETY: read only the LUID of the retained renderer adapter.
            if let Some(hal) = unsafe { renderer.as_hal::<wgpu::hal::api::Dx12>() } {
                // SAFETY: wgpu-hal 31's DX12 device is the same ID3D12Device COM
                // object as `windows` 0.101; only the crate version differs.
                let device = unsafe { com_from_hal(hal.raw_device()) };
                let luid = dx12_luid(&device);
                return Self::vulkan_device(None, None, Some(pyrowave_sys::pyrowave_luid { luid }));
            }
            // SAFETY: read the renderer adapter's immutable physical identifiers.
            let hal = unsafe { renderer.as_hal::<wgpu::hal::api::Vulkan>() }.ok_or(
                PyroWaveError::Unavailable("renderer requires a compatible GPU backend"),
            )?;
            let (device, driver) = vulkan_ids(&hal);
            Self::vulkan_device(
                Some(pyrowave_sys::pyrowave_uuid { uuid: device }),
                Some(pyrowave_sys::pyrowave_uuid { uuid: driver }),
                None,
            )
        }
        #[cfg(not(any(
            target_os = "macos",
            target_os = "ios",
            target_os = "linux",
            target_os = "windows",
            target_os = "android"
        )))]
        {
            let _ = renderer;
            Err(PyroWaveError::Unavailable(
                "PyroWave is not supported on this platform",
            ))
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "windows"))]
pub(crate) fn vulkan_ids(hal: &wgpu::hal::vulkan::Device) -> ([u8; 16], [u8; 16]) {
    let mut ids = ash::vk::PhysicalDeviceIDProperties::default();
    let mut props = ash::vk::PhysicalDeviceProperties2::default().push_next(&mut ids);
    // SAFETY: this physical device belongs to the instance; the out structures are live.
    #[allow(unsafe_code)]
    unsafe {
        hal.shared_instance()
            .raw_instance()
            .get_physical_device_properties2(hal.raw_physical_device(), &mut props);
    }
    (ids.device_uuid, ids.driver_uuid)
}

#[cfg(windows)]
pub(crate) fn dx12_luid(device: &windows::Win32::Graphics::Direct3D12::ID3D12Device) -> [u8; 8] {
    // SAFETY: the COM reference retains the device for this read.
    #[allow(unsafe_code)]
    let id = unsafe { device.GetAdapterLuid() };
    let mut luid = [0; 8];
    luid[..4].copy_from_slice(&id.LowPart.to_le_bytes());
    luid[4..].copy_from_slice(&id.HighPart.to_le_bytes());
    luid
}

/// Clone a wgpu-hal (`windows` 0.62) COM wrapper as this crate's `windows` 0.101 type.
///
/// # Safety
/// `hal` must be a `#[repr(transparent)]` COM wrapper over an `IUnknown*` for the
/// same interface as `To`. Both wrappers must `Drop` by calling `Release`.
#[cfg(windows)]
#[allow(unsafe_code)]
pub(crate) unsafe fn com_from_hal<From, To>(hal: &From) -> To
where
    To: windows::core::Interface,
{
    use std::ffi::c_void;
    use std::mem::{align_of, size_of};
    use windows::core::Interface;

    const {
        assert!(size_of::<From>() == size_of::<*mut c_void>());
        assert!(align_of::<From>() == align_of::<*mut c_void>());
    }
    // SAFETY: `From` is a pointer-sized COM wrapper; this reads the `IUnknown*`.
    let raw = unsafe { std::ptr::from_ref(hal).cast::<*mut c_void>().read() };
    // SAFETY: `raw` is the live COM pointer stored in `hal`. `clone` AddRefs so
    // the returned wrapper owns an independent reference.
    unsafe {
        To::from_raw_borrowed(&raw)
            .expect("wgpu-hal DX12 COM pointer is non-null")
            .clone()
    }
}

/// Move a `windows` 0.101 COM wrapper into wgpu-hal's `windows` 0.62 type.
///
/// # Safety
/// `To` must be a `#[repr(transparent)]` COM wrapper over the same `IUnknown*`
/// interface as `From`, and must `Drop` by calling `Release`.
#[cfg(windows)]
#[allow(unsafe_code)]
pub(crate) unsafe fn com_into_hal<From, To>(from: From) -> To
where
    From: windows::core::Interface,
{
    use std::ffi::c_void;
    use std::mem::{align_of, size_of};
    use windows::core::Interface;

    const {
        assert!(size_of::<To>() == size_of::<*mut c_void>());
        assert!(align_of::<To>() == align_of::<*mut c_void>());
    }
    let raw = from.into_raw();
    // SAFETY: `To` is a transparent COM pointer wrapper; `from` transferred
    // ownership of `raw` without `Release`.
    unsafe { std::ptr::from_ref(&raw).cast::<To>().read() }
}
