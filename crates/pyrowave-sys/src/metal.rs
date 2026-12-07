//! Raw FFI declarations matching `vendor/pyrowave/metal/pyrowave_metal.h` (Metal backend).

use core::ffi::{c_char, c_int, c_void};

pub const PYROWAVE_API_VERSION_MAJOR: u32 = 1;
pub const PYROWAVE_API_VERSION_MINOR: u32 = 0;
pub const PYROWAVE_API_VERSION_PATCH: u32 = 0;

pub type pyrowave_mtl_device = *mut c_void;
pub type pyrowave_mtl_command_queue = *mut c_void;
pub type pyrowave_mtl_command_buffer = *mut c_void;
pub type pyrowave_mtl_texture = *mut c_void;
pub type pyrowave_iosurface = *mut c_void;
pub type pyrowave_message_cb =
    Option<unsafe extern "C" fn(userdata: *mut c_void, msg: *const c_char)>;

#[repr(C)]
pub struct pyrowave_device_opaque {
    _private: [u8; 0],
}
#[repr(C)]
pub struct pyrowave_decoder_opaque {
    _private: [u8; 0],
}
#[repr(C)]
pub struct pyrowave_encoder_opaque {
    _private: [u8; 0],
}

pub type pyrowave_device = *mut pyrowave_device_opaque;
pub type pyrowave_decoder = *mut pyrowave_decoder_opaque;
pub type pyrowave_encoder = *mut pyrowave_encoder_opaque;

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
pub enum pyrowave_chroma_subsampling {
    PYROWAVE_CHROMA_SUBSAMPLING_420 = 0,
    PYROWAVE_CHROMA_SUBSAMPLING_444 = 1,
    PYROWAVE_CHROMA_SUBSAMPLING_INT_MAX = 0x7fff_ffff,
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
pub struct pyrowave_encoder_create_info {
    pub device: pyrowave_device,
    pub width: c_int,
    pub height: c_int,
    pub chroma: pyrowave_chroma_subsampling,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct pyrowave_packet {
    pub offset: usize,
    pub size: usize,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_rate_control {
    pub maximum_bitstream_size: usize,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_cpu_buffer {
    pub data: [*mut c_void; 3],
    pub row_stride_in_bytes: [usize; 3],
    pub plane_size_in_bytes: [usize; 3],
    pub width: c_int,
    pub height: c_int,
    pub format: pyrowave_cpu_buffer_format,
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
    pub fn pyrowave_get_api_version(major: *mut u32, minor: *mut u32, patch: *mut u32);
    pub fn pyrowave_result_to_string(result: pyrowave_result) -> *const c_char;

    pub fn pyrowave_create_default_device(device: *mut pyrowave_device) -> pyrowave_result;
    pub fn pyrowave_device_is_supported(mtl_device: pyrowave_mtl_device) -> bool;
    pub fn pyrowave_device_create(
        info: *const pyrowave_device_create_info,
        device: *mut pyrowave_device,
    ) -> pyrowave_result;
    pub fn pyrowave_device_destroy(device: pyrowave_device);
    pub fn pyrowave_device_report_performance_stats(
        device: pyrowave_device,
        cb: pyrowave_message_cb,
        userdata: *mut c_void,
        reset: bool,
    );

    pub fn pyrowave_encoder_create(
        info: *const pyrowave_encoder_create_info,
        encoder: *mut pyrowave_encoder,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_destroy(encoder: pyrowave_encoder);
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
    pub fn pyrowave_encoder_compute_num_packets(
        encoder: pyrowave_encoder,
        packet_boundary: usize,
        num_packets: *mut usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_compute_num_packets_with_padding(
        encoder: pyrowave_encoder,
        packet_boundary: usize,
        padding_size: usize,
        num_packets: *mut usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_compute_num_critical_packets(
        encoder: pyrowave_encoder,
        bands: c_int,
        packet_boundary: usize,
        padding_size: usize,
        num_packets: *mut usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_packetize(
        encoder: pyrowave_encoder,
        packets: *mut pyrowave_packet,
        packet_boundary: usize,
        out_packets: *mut usize,
        bitstream: *mut c_void,
        size: usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_packetize_with_padding(
        encoder: pyrowave_encoder,
        packets: *mut pyrowave_packet,
        packet_boundary: usize,
        padding_size: usize,
        out_packets: *mut usize,
        bitstream: *mut c_void,
        size: usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_get_mapped_raw_bitstream(
        encoder: pyrowave_encoder,
        mapped_bitstream: *mut *const c_void,
        mapped_bitstream_size: *mut usize,
        mapped_metadata: *mut *const c_void,
        mapped_metadata_size: *mut usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_get_num_active_blocks(
        encoder: pyrowave_encoder,
        bands: c_int,
        num_active_blocks: *mut usize,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_compute_block_active_words(
        encoder: pyrowave_encoder,
        bands: c_int,
        words: *mut u32,
        word_count: usize,
    ) -> pyrowave_result;

    pub fn pyrowave_decoder_create(
        info: *const pyrowave_decoder_create_info,
        decoder: *mut pyrowave_decoder,
    ) -> pyrowave_result;
    pub fn pyrowave_decoder_destroy(decoder: pyrowave_decoder);
    pub fn pyrowave_decoder_clear(decoder: pyrowave_decoder);
    pub fn pyrowave_decoder_push_packet(
        decoder: pyrowave_decoder,
        data: *const c_void,
        size: usize,
    ) -> pyrowave_result;
    pub fn pyrowave_decoder_decode_is_ready(
        decoder: pyrowave_decoder,
        allow_partial_frame: bool,
    ) -> bool;
    pub fn pyrowave_decoder_decode_is_ready_with_sideband(
        decoder: pyrowave_decoder,
        allow_partial_frame: bool,
        num_pristine_bands: c_int,
        minimum_packet_ratio: f32,
        active_block_mask: *const u32,
        word_count: usize,
    ) -> bool;
    pub fn pyrowave_decoder_decode_gpu_buffer(
        decoder: pyrowave_decoder,
        command_buffer: pyrowave_mtl_command_buffer,
        buffers: *const pyrowave_gpu_buffers,
    ) -> pyrowave_result;
}
