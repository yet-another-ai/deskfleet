//! Raw FFI declarations matching `vendor/pyrowave/pyrowave.h` (Vulkan backend).

use core::ffi::{c_char, c_int, c_void};

pub const PYROWAVE_API_VERSION_MAJOR: u32 = 1;
pub const PYROWAVE_API_VERSION_MINOR: u32 = 0;
pub const PYROWAVE_API_VERSION_PATCH: u32 = 0;
pub const PYROWAVE_MAX_FRAME_CONTEXTS: c_int = 2;

pub const VK_UUID_SIZE: usize = 16;
pub const VK_LUID_SIZE: usize = 8;

pub const VK_QUEUE_GLOBAL_PRIORITY_LOW: i32 = 128;
pub const VK_QUEUE_GLOBAL_PRIORITY_MEDIUM: i32 = 256;
pub const VK_QUEUE_GLOBAL_PRIORITY_HIGH: i32 = 512;
pub const VK_QUEUE_GLOBAL_PRIORITY_REALTIME: i32 = 1024;

pub const VK_QUEUE_GRAPHICS_BIT: u32 = 0x0000_0001;
pub const VK_QUEUE_COMPUTE_BIT: u32 = 0x0000_0002;

pub type VkInstance = *mut c_void;
pub type VkPhysicalDevice = *mut c_void;
pub type VkDevice = *mut c_void;
pub type VkQueue = *mut c_void;
pub type VkCommandBuffer = *mut c_void;

/// Non-dispatchable Vulkan handle (64-bit on all targets).
pub type VkImage = u64;
/// Non-dispatchable Vulkan handle (64-bit on all targets).
pub type VkSemaphore = u64;

pub type VkFormat = i32;
pub type VkImageAspectFlagBits = u32;
pub type VkComponentSwizzle = i32;
pub type VkImageLayout = i32;
pub type VkImageUsageFlagBits = u32;
pub type VkQueueGlobalPriority = i32;
pub type VkQueueFlagBits = u32;
pub type VkExternalSemaphoreHandleTypeFlagBits = u32;
pub type VkSemaphoreType = i32;
pub type VkSemaphoreImportFlags = u32;
pub type VkExternalMemoryHandleTypeFlagBits = u32;
pub type VkColorSpaceKHR = i32;
pub type VkSamplerYcbcrRange = i32;
pub type PFN_vkGetInstanceProcAddr =
    Option<unsafe extern "system" fn(VkInstance, *const c_char) -> *const c_void>;

pub type pyrowave_os_handle = usize;
pub type pyrowave_message_cb =
    Option<unsafe extern "C" fn(userdata: *mut c_void, msg: *const c_char)>;
pub type pyrowave_queue_lock_cb = Option<unsafe extern "C" fn(userdata: *mut c_void)>;

#[repr(C)]
pub struct pyrowave_encoder_opaque {
    _private: [u8; 0],
}
#[repr(C)]
pub struct pyrowave_decoder_opaque {
    _private: [u8; 0],
}
#[repr(C)]
pub struct pyrowave_device_opaque {
    _private: [u8; 0],
}
#[repr(C)]
pub struct pyrowave_sync_object_opaque {
    _private: [u8; 0],
}
#[repr(C)]
pub struct pyrowave_image_opaque {
    _private: [u8; 0],
}

pub type pyrowave_encoder = *mut pyrowave_encoder_opaque;
pub type pyrowave_decoder = *mut pyrowave_decoder_opaque;
pub type pyrowave_device = *mut pyrowave_device_opaque;
pub type pyrowave_sync_object = *mut pyrowave_sync_object_opaque;
pub type pyrowave_image = *mut pyrowave_image_opaque;

#[repr(i32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum pyrowave_result {
    PYROWAVE_SUCCESS = 0,
    PYROWAVE_TIMEOUT = 1,
    PYROWAVE_ERROR_GENERIC = -1,
    PYROWAVE_ERROR_INVALID_ARGUMENT = -2,
    PYROWAVE_ERROR_OUT_OF_HOST_MEMORY = -3,
    PYROWAVE_ERROR_OUT_OF_DEVICE_MEMORY = -4,
    PYROWAVE_ERROR_NO_VULKAN = -5,
    PYROWAVE_ERROR_NOT_IMPLEMENTED = -6,
    PYROWAVE_ERROR_UNSUPPORTED_EXTERNAL_HANDLE = -7,
    PYROWAVE_ERROR_FAILED_EXTERNAL_HANDLE = -8,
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
    PYROWAVE_CPU_BUFFER_FORMAT_YUV420P10 = 3,
    PYROWAVE_CPU_BUFFER_FORMAT_YUV444P10 = 4,
    PYROWAVE_CPU_BUFFER_FORMAT_YUV420P16 = 5,
    PYROWAVE_CPU_BUFFER_FORMAT_YUV444P16 = 6,
    PYROWAVE_CPU_BUFFER_FORMAT_INT_MAX = 0x7fff_ffff,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct VkOffset2D {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct VkExtent2D {
    pub width: u32,
    pub height: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct VkRect2D {
    pub offset: VkOffset2D,
    pub extent: VkExtent2D,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_device_create_queue_info {
    pub queue: VkQueue,
    pub familyIndex: u32,
    pub index: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_device_create_info {
    pub GetInstanceProcAddr: PFN_vkGetInstanceProcAddr,
    pub instance: VkInstance,
    pub physical_device: VkPhysicalDevice,
    pub device: VkDevice,
    pub instance_create_info: *const c_void,
    pub device_create_info: *const c_void,
    pub queue_info: *mut pyrowave_device_create_queue_info,
    pub queue_info_count: u32,
    pub queue_lock_callback: pyrowave_queue_lock_cb,
    pub queue_unlock_callback: pyrowave_queue_lock_cb,
    pub userdata: *mut c_void,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct pyrowave_uuid {
    pub uuid: [u8; VK_UUID_SIZE],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct pyrowave_luid {
    pub luid: [u8; VK_LUID_SIZE],
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_sync_object_create_info {
    pub device: pyrowave_device,
    pub external_handle: pyrowave_os_handle,
    pub handle_type: VkExternalSemaphoreHandleTypeFlagBits,
    pub semaphore_type: VkSemaphoreType,
    pub import_flags: VkSemaphoreImportFlags,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_image_view {
    pub image: VkImage,
    pub width: u32,
    pub height: u32,
    pub image_format: VkFormat,
    pub view_format: VkFormat,
    pub mip_level: u32,
    pub layer: u32,
    pub aspect: VkImageAspectFlagBits,
    pub swizzle: VkComponentSwizzle,
    pub layout: VkImageLayout,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_image_create_info {
    pub device: pyrowave_device,
    pub external_handle: pyrowave_os_handle,
    pub handle_type: VkExternalMemoryHandleTypeFlagBits,
    pub image_create_info: *const c_void,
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
pub struct pyrowave_sync_point {
    pub semaphore: VkSemaphore,
    pub value: u64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_gpu_external_reference {
    pub image: pyrowave_image,
    pub queue_family_index: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_gpu_buffers {
    pub planes: [pyrowave_image_view; 3],
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_gpu_sync_operation {
    pub images: *const pyrowave_gpu_external_reference,
    pub num_images: usize,
    pub sync: pyrowave_sync_point,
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
pub struct pyrowave_rate_control {
    pub maximum_bitstream_size: usize,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_scaled_encode_info {
    pub view: pyrowave_image_view,
    pub input_color_space: VkColorSpaceKHR,
    pub output_color_space: VkColorSpaceKHR,
    pub intermediate_plane_format: VkFormat,
    pub ycbcr_chroma_midpoint: f32,
    pub force_linear_filtering: bool,
    pub skip_dither: bool,
    pub crop_rect: *const VkRect2D,
    pub ycbcr_range: VkSamplerYcbcrRange,
    pub ycbcr_range_bit_depth: u32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct pyrowave_decoder_create_info {
    pub device: pyrowave_device,
    pub width: c_int,
    pub height: c_int,
    pub chroma: pyrowave_chroma_subsampling,
    pub fragment_path: bool,
}

unsafe extern "C" {
    pub fn pyrowave_get_api_version(major: *mut u32, minor: *mut u32, patch: *mut u32);

    pub fn pyrowave_create_default_device(device: *mut pyrowave_device) -> pyrowave_result;
    pub fn pyrowave_create_device(
        info: *const pyrowave_device_create_info,
        device: *mut pyrowave_device,
    ) -> pyrowave_result;
    pub fn pyrowave_create_device_by_compat(
        vid: u32,
        pid: u32,
        device_uuid: *const pyrowave_uuid,
        driver_uuid: *const pyrowave_uuid,
        device_luid: *const pyrowave_luid,
        global_priority: VkQueueGlobalPriority,
        device: *mut pyrowave_device,
    ) -> pyrowave_result;
    pub fn pyrowave_device_get_global_priority(device: pyrowave_device) -> VkQueueGlobalPriority;
    pub fn pyrowave_device_report_performance_stats(
        device: pyrowave_device,
        cb: pyrowave_message_cb,
        userdata: *mut c_void,
        reset: bool,
    );
    pub fn pyrowave_device_get_vk_device_handles(
        device: pyrowave_device,
        vk_instance: *mut VkInstance,
        vk_physical_device: *mut VkPhysicalDevice,
        vk_device: *mut VkDevice,
    );
    pub fn pyrowave_device_set_command_buffer(device: pyrowave_device, cmd: VkCommandBuffer);
    pub fn pyrowave_device_set_queue_type(
        device: pyrowave_device,
        queue_flags: VkQueueFlagBits,
    ) -> pyrowave_result;
    pub fn pyrowave_device_confirm_interop_support(device: pyrowave_device) -> bool;
    pub fn pyrowave_device_destroy(device: pyrowave_device);

    pub fn pyrowave_sync_object_create(
        info: *const pyrowave_sync_object_create_info,
        sync: *mut pyrowave_sync_object,
    ) -> pyrowave_result;
    pub fn pyrowave_sync_object_get_semaphore(sync: pyrowave_sync_object) -> VkSemaphore;
    pub fn pyrowave_sync_object_export_handle(
        sync: pyrowave_sync_object,
        handle: *mut pyrowave_os_handle,
    ) -> pyrowave_result;
    pub fn pyrowave_sync_object_cpu_wait(
        sync: pyrowave_sync_object,
        value: u64,
        timeout: u64,
    ) -> pyrowave_result;
    pub fn pyrowave_sync_object_cpu_signal(
        sync: pyrowave_sync_object,
        value: u64,
    ) -> pyrowave_result;
    pub fn pyrowave_sync_object_destroy(sync: pyrowave_sync_object);

    pub fn pyrowave_image_create(
        info: *const pyrowave_image_create_info,
        image: *mut pyrowave_image,
    ) -> pyrowave_result;
    pub fn pyrowave_image_get_handle(image: pyrowave_image) -> VkImage;
    pub fn pyrowave_image_get_image_view(
        image: pyrowave_image,
        aspect: VkImageAspectFlagBits,
        usage: VkImageUsageFlagBits,
        view: *mut pyrowave_image_view,
    ) -> pyrowave_result;
    pub fn pyrowave_image_destroy(image: pyrowave_image);

    pub fn pyrowave_encoder_create(
        info: *const pyrowave_encoder_create_info,
        encoder: *mut pyrowave_encoder,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_set_ycbcr_scaling_factor(encoder: pyrowave_encoder, factor: f32);
    pub fn pyrowave_encoder_encode_gpu(
        encoder: pyrowave_encoder,
        acquire: *const pyrowave_gpu_sync_operation,
        release: *const pyrowave_gpu_sync_operation,
        buffers: *const pyrowave_gpu_buffers,
        rate_control: *const pyrowave_rate_control,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_set_frame_context(
        encoder: pyrowave_encoder,
        context: c_int,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_encode_gpu_scaled(
        encoder: pyrowave_encoder,
        acquire: *const pyrowave_gpu_sync_operation,
        release: *const pyrowave_gpu_sync_operation,
        scaling_info: *const pyrowave_scaled_encode_info,
        rate_control: *const pyrowave_rate_control,
    ) -> pyrowave_result;
    pub fn pyrowave_encoder_encode_cpu(
        encoder: pyrowave_encoder,
        buffers: *const pyrowave_cpu_buffer,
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
    pub fn pyrowave_encoder_destroy(encoder: pyrowave_encoder);

    pub fn pyrowave_decoder_device_prefers_fragment_path(device: pyrowave_device) -> bool;
    pub fn pyrowave_decoder_create(
        info: *const pyrowave_decoder_create_info,
        decoder: *mut pyrowave_decoder,
    ) -> pyrowave_result;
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
        acquire: *const pyrowave_gpu_sync_operation,
        release: *const pyrowave_gpu_sync_operation,
        buffers: *const pyrowave_gpu_buffers,
    ) -> pyrowave_result;
    pub fn pyrowave_decoder_decode_cpu_buffer_synchronous(
        decoder: pyrowave_decoder,
        buffers: *const pyrowave_cpu_buffer,
    ) -> pyrowave_result;
    pub fn pyrowave_decoder_decode_cpu_buffer_async(
        decoder: pyrowave_decoder,
        buffers: *const pyrowave_cpu_buffer,
        context: c_int,
    ) -> pyrowave_result;
    pub fn pyrowave_decoder_decode_cpu_buffer_complete(
        decoder: pyrowave_decoder,
        buffers: *const pyrowave_cpu_buffer,
        context: c_int,
    ) -> pyrowave_result;
    pub fn pyrowave_decoder_set_ycbcr_scaling_factor(decoder: pyrowave_decoder, factor: f32);
    pub fn pyrowave_decoder_destroy(decoder: pyrowave_decoder);
}

/// Dedicated image allocation exported from a PyroWave device.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct deskfleet_vulkan_plane {
    pub handle: usize,
    pub allocation_size: u32,
    pub memory_type: u32,
}

#[repr(C)]
pub struct deskfleet_vulkan_frame {
    pub planes: [deskfleet_vulkan_plane; 3],
    pub device_uuid: [u8; 16],
    pub driver_uuid: [u8; 16],
    pub image_usage: u32,
}

unsafe extern "C" {
    /// Initialize handle slots with the platform invalid handle. The caller owns
    /// every populated slot, including on failure.
    pub fn deskfleet_decode_external_frame(
        decoder: pyrowave_decoder,
        frame: *mut deskfleet_vulkan_frame,
    ) -> pyrowave_result;
}

#[cfg(windows)]
unsafe extern "C" {
    /// Decode into shared DX12 textures on the adapter identified by luid.
    /// Imported handles are closed and their slots set to zero, including on
    /// partial failure. The caller retains ownership of all other slots.
    pub fn deskfleet_decode_d3d12_frame(
        decoder: pyrowave_decoder,
        luid: *const u8,
        handles: *mut usize,
    ) -> pyrowave_result;
}

#[repr(C)]
pub struct deskfleet_encode_targets {
    _private: [u8; 0],
}

unsafe extern "C" {
    pub fn deskfleet_create_encode_targets(
        device: pyrowave_device,
        width: u32,
        height: u32,
        frame: *mut deskfleet_vulkan_frame,
        targets: *mut *mut deskfleet_encode_targets,
    ) -> pyrowave_result;
    pub fn deskfleet_encode_shared_planes(
        encoder: pyrowave_encoder,
        targets: *mut deskfleet_encode_targets,
        rate_control: *const pyrowave_rate_control,
    ) -> pyrowave_result;
    pub fn deskfleet_destroy_encode_targets(targets: *mut deskfleet_encode_targets);
}
