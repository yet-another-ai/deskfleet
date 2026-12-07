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
                let luid = dx12_luid(hal.raw_device());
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
