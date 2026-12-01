//! Error types for the safe `pyrowave` wrapper.

/// Errors returned by PyroWave device, encoder, and decoder operations.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum PyroWaveError {
    /// Caller supplied invalid dimensions, strides, buffer sizes, or parameters.
    #[error("invalid pyrowave argument: {0}")]
    InvalidArgument(&'static str),

    /// Host GPU or platform runtime does not support PyroWave.
    #[error("pyrowave is unavailable: {0}")]
    Unavailable(&'static str),

    /// Host memory allocation failed inside PyroWave.
    #[error("pyrowave out of host memory")]
    OutOfHostMemory,

    /// GPU device memory allocation failed inside PyroWave.
    #[error("pyrowave out of device memory")]
    OutOfDeviceMemory,

    /// Bitstream packet was malformed or could not be parsed.
    #[error("corrupt pyrowave bitstream")]
    CorruptBitstream,

    /// GPU shader pipeline compilation failed.
    #[error("pyrowave shader compilation failed")]
    ShaderCompilation,

    /// External GPU memory or synchronization handle error.
    #[error("pyrowave external handle error: {0}")]
    ExternalHandle(&'static str),

    /// Operation timed out waiting for GPU synchronization.
    #[error("pyrowave operation timed out")]
    Timeout,

    /// Requested feature is not implemented on this backend.
    #[error("pyrowave feature not implemented")]
    NotImplemented,

    /// Unclassified backend error code.
    #[error("pyrowave {operation} failed with status {code}")]
    Backend {
        /// Raw C API status code.
        code: i32,
        /// Operation that failed.
        operation: &'static str,
    },
}

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "android"))]
pub(crate) fn check_result(
    res: pyrowave_sys::pyrowave_result,
    operation: &'static str,
) -> Result<(), PyroWaveError> {
    use pyrowave_sys::pyrowave_result as R;
    match res {
        R::PYROWAVE_SUCCESS => Ok(()),
        R::PYROWAVE_TIMEOUT => Err(PyroWaveError::Timeout),
        R::PYROWAVE_ERROR_INVALID_ARGUMENT => Err(PyroWaveError::InvalidArgument(operation)),
        R::PYROWAVE_ERROR_OUT_OF_HOST_MEMORY => Err(PyroWaveError::OutOfHostMemory),
        R::PYROWAVE_ERROR_OUT_OF_DEVICE_MEMORY => Err(PyroWaveError::OutOfDeviceMemory),
        R::PYROWAVE_ERROR_NO_VULKAN => Err(PyroWaveError::Unavailable(
            "no compatible Vulkan 1.1+ compute device found",
        )),
        R::PYROWAVE_ERROR_NOT_IMPLEMENTED => Err(PyroWaveError::NotImplemented),
        R::PYROWAVE_ERROR_UNSUPPORTED_EXTERNAL_HANDLE => {
            Err(PyroWaveError::ExternalHandle("unsupported handle type"))
        }
        R::PYROWAVE_ERROR_FAILED_EXTERNAL_HANDLE => {
            Err(PyroWaveError::ExternalHandle("handle import/export failed"))
        }
        other => Err(PyroWaveError::Backend {
            code: other as i32,
            operation,
        }),
    }
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
pub(crate) fn check_result(
    res: pyrowave_sys::pyrowave_result,
    operation: &'static str,
) -> Result<(), PyroWaveError> {
    use pyrowave_sys::pyrowave_result as R;
    match res {
        R::PYROWAVE_SUCCESS => Ok(()),
        R::PYROWAVE_ERROR_INVALID_ARGUMENT => Err(PyroWaveError::InvalidArgument(operation)),
        R::PYROWAVE_ERROR_OUT_OF_HOST_MEMORY => Err(PyroWaveError::OutOfHostMemory),
        R::PYROWAVE_ERROR_OUT_OF_DEVICE_MEMORY => Err(PyroWaveError::OutOfDeviceMemory),
        R::PYROWAVE_ERROR_UNSUPPORTED_DEVICE => Err(PyroWaveError::Unavailable(
            "Apple7+ Metal GPU is required for PyroWave",
        )),
        R::PYROWAVE_ERROR_SHADER_COMPILATION => Err(PyroWaveError::ShaderCompilation),
        R::PYROWAVE_ERROR_CORRUPT_BITSTREAM => Err(PyroWaveError::CorruptBitstream),
        other => Err(PyroWaveError::Backend {
            code: other as i32,
            operation,
        }),
    }
}
