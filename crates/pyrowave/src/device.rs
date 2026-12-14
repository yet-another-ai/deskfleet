//! Shared PyroWave GPU device handle with reference-counted lifetime safety.

use std::sync::Arc;
#[cfg(not(target_env = "ohos"))]
use std::sync::OnceLock;

use crate::PyroWaveError;

#[cfg(any(
    target_os = "windows",
    target_os = "linux",
    target_os = "android",
    target_os = "macos",
    target_os = "ios"
))]
use crate::error::check_result;

#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2::{rc::Retained, runtime::ProtocolObject};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use objc2_metal::{MTLCreateSystemDefaultDevice, MTLDevice};

/// Return the compiled PyroWave C API semantic version `(major, minor, patch)`.
#[must_use]
pub fn api_version() -> (u32, u32, u32) {
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    {
        let mut major = 0u32;
        let mut minor = 0u32;
        let mut patch = 0u32;
        // SAFETY: Output pointers are valid local variables.
        #[allow(unsafe_code)]
        unsafe {
            pyrowave_sys::pyrowave_get_api_version(&mut major, &mut minor, &mut patch);
        }
        (major, minor, patch)
    }
    #[cfg(not(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    )))]
    {
        (0, 0, 0)
    }
}

/// Probe whether the current machine has a working GPU device for PyroWave.
///
/// Respects `DESKFLEET_PYROWAVE=0` / `false` as an immediate runtime opt-out.
/// Hardware capability probing is cached per process to avoid repeatedly
/// creating Vulkan/Metal devices during capability discovery.
#[must_use]
pub fn is_available() -> bool {
    #[cfg(target_env = "ohos")]
    {
        false
    }
    #[cfg(not(target_env = "ohos"))]
    {
        if matches!(
            std::env::var("DESKFLEET_PYROWAVE").as_deref(),
            Ok("0" | "false" | "FALSE" | "off" | "OFF")
        ) {
            return false;
        }
        static AVAILABLE: OnceLock<bool> = OnceLock::new();
        *AVAILABLE.get_or_init(|| match Device::default_device() {
            Ok(_) => true,
            Err(error) => {
                tracing::debug!(%error, "PyroWave GPU device probe unavailable");
                false
            }
        })
    }
}

/// Reference-counted handle to a PyroWave GPU device (Vulkan or Metal).
///
/// Cloning is cheap and guarantees the underlying native device outlives every
/// [`Encoder`](crate::Encoder) and [`Decoder`](crate::Decoder) created from it.
#[derive(Clone)]
pub struct Device {
    inner: Arc<DeviceInner>,
}

struct DeviceInner {
    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    raw: pyrowave_sys::pyrowave_device,
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    mtl_device: Retained<ProtocolObject<dyn MTLDevice>>,
}

// SAFETY: `pyrowave_device` is an immutable GPU device handle once created.
// Individual encoder/decoder instances enforce exclusive `&mut self` access
// and hold an `Arc<DeviceInner>` so destruction occurs only after all child
// objects are destroyed.
#[allow(unsafe_code)]
unsafe impl Send for DeviceInner {}
#[allow(unsafe_code)]
unsafe impl Sync for DeviceInner {}

impl Drop for DeviceInner {
    fn drop(&mut self) {
        #[cfg(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        ))]
        {
            if !self.raw.is_null() {
                // SAFETY: Every child encoder/decoder holds an `Arc<DeviceInner>`,
                // so all child objects have already been destroyed before drop runs.
                #[allow(unsafe_code)]
                unsafe {
                    pyrowave_sys::pyrowave_device_destroy(self.raw);
                }
            }
        }
    }
}

impl std::fmt::Debug for Device {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Device").finish_non_exhaustive()
    }
}

impl Device {
    /// Create a default PyroWave GPU device for the current platform.
    ///
    /// # Errors
    /// Returns [`PyroWaveError::Unavailable`] when no compatible Vulkan 1.1+
    /// (Windows/Linux/Android) or Apple7+ Metal (macOS/iOS) GPU is available.
    pub fn default_device() -> Result<Self, PyroWaveError> {
        #[cfg(target_env = "ohos")]
        {
            Err(PyroWaveError::Unavailable(
                "PyroWave Vulkan probing is disabled on OpenHarmony (GLES3 renderer)",
            ))
        }

        #[cfg(all(
            any(target_os = "windows", target_os = "linux", target_os = "android"),
            not(target_env = "ohos")
        ))]
        {
            Self::vulkan_device(None, None, None)
        }

        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let mtl_device = MTLCreateSystemDefaultDevice().ok_or(PyroWaveError::Unavailable(
                "no Metal GPU device is available",
            ))?;
            Self::from_metal_device(mtl_device)
        }

        #[cfg(not(any(
            target_os = "windows",
            target_os = "linux",
            target_os = "android",
            target_os = "macos",
            target_os = "ios"
        )))]
        {
            Err(PyroWaveError::Unavailable(
                "PyroWave is not supported on this platform",
            ))
        }
    }

    #[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
    fn vulkan_device(
        device: Option<pyrowave_sys::pyrowave_uuid>,
        driver: Option<pyrowave_sys::pyrowave_uuid>,
        luid: Option<pyrowave_sys::pyrowave_luid>,
    ) -> Result<Self, PyroWaveError> {
        use std::ptr::{from_ref, null, null_mut};
        let mut raw = null_mut();
        // SAFETY: the optional identifiers and out pointer live through the call.
        #[allow(unsafe_code)]
        let result = unsafe {
            pyrowave_sys::pyrowave_create_device_by_compat(
                0,
                0,
                device.as_ref().map_or(null(), from_ref),
                driver.as_ref().map_or(null(), from_ref),
                luid.as_ref().map_or(null(), from_ref),
                pyrowave_sys::VK_QUEUE_GLOBAL_PRIORITY_MEDIUM,
                &mut raw,
            )
        };
        check_result(result, "pyrowave_create_device_by_compat")?;
        if raw.is_null() {
            return Err(PyroWaveError::Unavailable("device creation returned null"));
        }
        Ok(Self {
            inner: Arc::new(DeviceInner { raw }),
        })
    }

    /// Create a codec device on the supplied renderer's native Metal device.
    ///
    /// # Errors
    /// Returns an error if the device does not support the PyroWave shaders.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    pub fn from_metal_device(
        mtl_device: Retained<ProtocolObject<dyn MTLDevice>>,
    ) -> Result<Self, PyroWaveError> {
        let mtl_ptr = Retained::as_ptr(&mtl_device)
            .cast_mut()
            .cast::<core::ffi::c_void>();
        // SAFETY: `mtl_ptr` points to a live retained `id<MTLDevice>`.
        #[allow(unsafe_code)]
        let supported = unsafe { pyrowave_sys::pyrowave_device_is_supported(mtl_ptr) };
        if !supported {
            return Err(PyroWaveError::Unavailable(
                "Apple7+ Metal GPU is required for PyroWave",
            ));
        }
        let info = pyrowave_sys::pyrowave_device_create_info {
            mtl_device: mtl_ptr,
            message_callback: None,
            message_userdata: std::ptr::null_mut(),
        };
        let mut raw: pyrowave_sys::pyrowave_device = std::ptr::null_mut();
        // SAFETY: `info` references a live `MTLDevice` and `raw` is a valid out-pointer.
        #[allow(unsafe_code)]
        let res = unsafe { pyrowave_sys::pyrowave_device_create(&info, &mut raw) };
        check_result(res, "pyrowave_device_create")?;
        if raw.is_null() {
            return Err(PyroWaveError::Unavailable("device creation returned null"));
        }
        Ok(Self {
            inner: Arc::new(DeviceInner { raw, mtl_device }),
        })
    }

    /// Return whether the device prefers PyroWave's fragment-shader iDWT path
    /// (typically mobile Vulkan GPUs with weaker compute queues).
    #[must_use]
    pub fn prefers_fragment_decode(&self) -> bool {
        #[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
        {
            // SAFETY: `self.inner.raw` is a valid live `pyrowave_device`.
            #[allow(unsafe_code)]
            unsafe {
                pyrowave_sys::pyrowave_decoder_device_prefers_fragment_path(self.inner.raw)
            }
        }
        #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "android")))]
        {
            false
        }
    }

    #[cfg(any(
        target_os = "windows",
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios"
    ))]
    pub(crate) fn raw(&self) -> pyrowave_sys::pyrowave_device {
        self.inner.raw
    }

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    /// Native device used for allocating compatible Metal presentation resources.
    pub fn metal_device(&self) -> &ProtocolObject<dyn MTLDevice> {
        &self.inner.mtl_device
    }
}

#[cfg(feature = "wgpu")]
pub(crate) mod renderer;
