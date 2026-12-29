//! Raw FFI declarations matching `vendor/pyrowave/metal/pyrowave_metal.h` (Metal backend).

use core::ffi::{c_char, c_int, c_void};

#[path = "common.rs"]
mod common;
pub use common::*;

pub type pyrowave_mtl_device = *mut c_void;
pub type pyrowave_mtl_command_queue = *mut c_void;
pub type pyrowave_mtl_command_buffer = *mut c_void;
pub type pyrowave_mtl_texture = *mut c_void;
pub type pyrowave_iosurface = *mut c_void;

#[repr(i32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum pyrowave_result {
    PYROWAVE_SUCCESS = 0,
    PYROWAVE_ERROR_GENERIC = -1,
    PYROWAVE_ERROR_INVALID_ARGUMENT = -2,
    PYROWAVE_ERROR_OUT_OF_HOST_MEMORY = -3,
    PYROWAVE_ERROR_OUT_OF_DEVICE_MEMORY = -4,
    PYROWAVE_ERROR_UNSUPPORTED_DEVICE = -5,
    PYROWAVE_ERROR_SHADER_COMPILATION = -6,
    PYROWAVE_ERROR_CORRUPT_BITSTREAM = -7,
    PYROWAVE_ERROR_INT_MAX = 0x7fff_ffff,
}

#[repr(i32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum pyrowave_cpu_buffer_format {
    PYROWAVE_CPU_BUFFER_FORMAT_NV12 = 0,
    PYROWAVE_CPU_BUFFER_FORMAT_YUV420P = 1,
    PYROWAVE_CPU_BUFFER_FORMAT_YUV444P = 2,
    PYROWAVE_CPU_BUFFER_FORMAT_INT_MAX = 0x7fff_ffff,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_device_create_info {
    pub mtl_device: pyrowave_mtl_device,
    pub message_callback: pyrowave_message_cb,
    pub message_userdata: *mut c_void,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_gpu_input {
    pub planes: [pyrowave_iosurface; 3],
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_decoder_create_info {
    pub device: pyrowave_device,
    pub width: c_int,
    pub height: c_int,
    pub chroma: pyrowave_chroma_subsampling,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_gpu_buffers {
    pub planes: [pyrowave_mtl_texture; 3],
}

unsafe extern "C" {
    pub fn pyrowave_result_to_string(result: pyrowave_result) -> *const c_char;

    pub fn pyrowave_device_is_supported(mtl_device: pyrowave_mtl_device) -> bool;
    pub fn pyrowave_device_create(
        info: *const pyrowave_device_create_info,
        device: *mut pyrowave_device,
    ) -> pyrowave_result;

    pub fn pyrowave_encoder_encode_gpu(
        encoder: pyrowave_encoder,
        input: *const pyrowave_gpu_input,
        rate_control: *const pyrowave_rate_control,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_encode_metal444(
        encoder: pyrowave_encoder,
        producer_queue: pyrowave_mtl_command_queue,
        planes: *const pyrowave_mtl_texture,
        rate_control: *const pyrowave_rate_control,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_encode_cpu(
        encoder: pyrowave_encoder,
        input: *const pyrowave_cpu_buffer,
        rate_control: *const pyrowave_rate_control,
    ) -> pyrowave_result;

    pub fn pyrowave_decoder_decode_gpu_buffer(
        decoder: pyrowave_decoder,
        command_buffer: pyrowave_mtl_command_buffer,
        buffers: *const pyrowave_gpu_buffers,
    ) -> pyrowave_result;
}
