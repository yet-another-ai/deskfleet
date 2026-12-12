//! Shared Vulkan image import for the encoder conversion and decoder presentation devices.
#![allow(unsafe_code)]

#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd as OsHandle};
#[cfg(windows)]
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle as OsHandle};

use ash::vk;
use wgpu::hal::{self, api::Vulkan};

use crate::{PyroWaveError, error::check_result};

#[cfg(unix)]
const INVALID_HANDLE: usize = usize::MAX;
#[cfg(windows)]
const INVALID_HANDLE: usize = 0;
#[cfg(unix)]
const HANDLE_TYPE: vk::ExternalMemoryHandleTypeFlags = vk::ExternalMemoryHandleTypeFlags::OPAQUE_FD;
#[cfg(windows)]
const HANDLE_TYPE: vk::ExternalMemoryHandleTypeFlags =
    vk::ExternalMemoryHandleTypeFlags::OPAQUE_WIN32;

pub(crate) struct Plane {
    handle: OsHandle,
    allocation_size: u32,
    memory_type: u32,
}

pub(crate) fn empty_frame() -> pyrowave_sys::deskfleet_vulkan_frame {
    pyrowave_sys::deskfleet_vulkan_frame {
        planes: [pyrowave_sys::deskfleet_vulkan_plane {
            handle: INVALID_HANDLE,
            allocation_size: 0,
            memory_type: 0,
        }; 3],
        device_uuid: [0; 16],
        driver_uuid: [0; 16],
        image_usage: 0,
    }
}

/// # Safety
/// Each populated slot must own one handle newly exported by the codec.
pub(crate) unsafe fn take_planes(
    output: &mut pyrowave_sys::deskfleet_vulkan_frame,
    result: pyrowave_sys::pyrowave_result,
) -> Result<[Plane; 3], PyroWaveError> {
    // Take ownership even when native allocation/export failed partway through.
    let planes = output.planes.each_mut().map(|p| {
        let raw = std::mem::replace(&mut p.handle, INVALID_HANDLE);
        if raw == INVALID_HANDLE {
            return None;
        }
        // SAFETY: each populated slot transfers its one newly exported OS handle.
        #[cfg(unix)]
        let handle = unsafe { OsHandle::from_raw_fd(raw as i32) };
        #[cfg(windows)]
        let handle = unsafe { OsHandle::from_raw_handle(raw as *mut _) };
        Some(Plane {
            handle,
            allocation_size: p.allocation_size,
            memory_type: p.memory_type,
        })
    });
    check_result(result, "PyroWave external image export")?;
    let [Some(y), Some(u), Some(v)] = planes else {
        return Err(PyroWaveError::ExternalHandle("missing exported plane"));
    };
    Ok([y, u, v])
}

pub(crate) fn import_plane(
    device: &wgpu::Device,
    plane: Plane,
    desc: &wgpu::TextureDescriptor<'_>,
    uses: wgpu::TextureUses,
    initial_state: wgpu::TextureUses,
    usage: vk::ImageUsageFlags,
) -> Result<(wgpu::Texture, vk::Image), PyroWaveError> {
    let width = desc.size.width;
    let height = desc.size.height;
    // SAFETY: the device guard outlives all
    // raw allocations below and ownership then passes to the wgpu texture.
    let hal = unsafe { device.as_hal::<Vulkan>() }
        .ok_or(PyroWaveError::ExternalHandle("renderer requires Vulkan"))?;
    let raw = hal.raw_device();
    let mut external = vk::ExternalMemoryImageCreateInfo::default().handle_types(HANDLE_TYPE);
    let info = vk::ImageCreateInfo::default()
        .push_next(&mut external)
        .image_type(vk::ImageType::TYPE_2D)
        .format(vk::Format::R8_UNORM)
        .extent(vk::Extent3D {
            width,
            height,
            depth: 1,
        })
        .mip_levels(1)
        .array_layers(1)
        .samples(vk::SampleCountFlags::TYPE_1)
        .tiling(vk::ImageTiling::OPTIMAL)
        .usage(usage)
        .sharing_mode(vk::SharingMode::EXCLUSIVE)
        .initial_layout(vk::ImageLayout::UNDEFINED);
    // SAFETY: image creation exactly mirrors the exporting VkImageCreateInfo.
    let image = unsafe { raw.create_image(&info, None) }
        .map_err(|_| PyroWaveError::ExternalHandle("create imported image"))?;
    // SAFETY: image was created on this device.
    let reqs = unsafe { raw.get_image_memory_requirements(image) };
    if reqs.size > u64::from(plane.allocation_size)
        || (reqs.memory_type_bits & (1 << plane.memory_type)) == 0
    {
        unsafe {
            raw.destroy_image(image, None);
        }
        return Err(PyroWaveError::ExternalHandle(
            "incompatible imported allocation",
        ));
    }
    let mut dedicated = vk::MemoryDedicatedAllocateInfo::default().image(image);
    #[cfg(unix)]
    let mut import = vk::ImportMemoryFdInfoKHR::default()
        .handle_type(HANDLE_TYPE)
        .fd(plane.handle.as_raw_fd());
    #[cfg(windows)]
    let mut import = vk::ImportMemoryWin32HandleInfoKHR::default()
        .handle_type(HANDLE_TYPE)
        .handle(plane.handle.as_raw_handle() as isize);
    let allocation = vk::MemoryAllocateInfo::default()
        .allocation_size(u64::from(plane.allocation_size))
        .memory_type_index(plane.memory_type)
        .push_next(&mut dedicated)
        .push_next(&mut import);
    // SAFETY: UUID, allocation size, dedicated image and memory type match the exporter.
    let memory = match unsafe { raw.allocate_memory(&allocation, None) } {
        Ok(memory) => memory,
        Err(_) => {
            unsafe {
                raw.destroy_image(image, None);
            }
            return Err(PyroWaveError::ExternalHandle("import Vulkan memory"));
        }
    };
    // Successful POSIX imports transfer ownership to Vulkan. NT handles remain ours.
    #[cfg(unix)]
    let _ = plane.handle.into_raw_fd();
    // SAFETY: the dedicated allocation matches image at offset zero.
    if unsafe { raw.bind_image_memory(image, memory, 0) }.is_err() {
        unsafe {
            raw.destroy_image(image, None);
            raw.free_memory(memory, None);
        }
        return Err(PyroWaveError::ExternalHandle("bind imported image memory"));
    }
    let hal_desc = hal::TextureDescriptor {
        label: desc.label,
        size: desc.size,
        mip_level_count: 1,
        sample_count: 1,
        dimension: desc.dimension,
        format: desc.format,
        usage: uses,
        memory_flags: hal::MemoryFlags::empty(),
        view_formats: Vec::new(),
        texture_binding_view_dimension: None,
    };
    // SAFETY: HAL takes ownership of both the dedicated memory and the matching image.
    let texture = unsafe {
        hal.texture_from_raw(
            image,
            &hal_desc,
            None,
            hal::vulkan::TextureMemory::Dedicated(memory),
        )
    };
    drop(hal);
    // SAFETY: both codec export paths initialize the allocation before release.
    // The caller supplies the tracked state matching its initial image layout.
    // wgpu 31+: `cleared: true` because those paths leave defined image contents.
    let texture =
        unsafe { device.create_texture_from_hal::<Vulkan>(texture, desc, initial_state, true) };
    Ok((texture, image))
}
