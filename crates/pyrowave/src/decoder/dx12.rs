//! Vulkan writes directly into shareable textures allocated by the DX12 renderer.
#![allow(unsafe_code)]

use std::os::windows::io::{FromRawHandle, IntoRawHandle, OwnedHandle};

use wgpu::hal::{self, api::Dx12};
use windows::Win32::{
    Foundation::GENERIC_ALL,
    Graphics::{
        Direct3D12::{
            D3D12_HEAP_FLAG_SHARED, D3D12_HEAP_PROPERTIES, D3D12_HEAP_TYPE_DEFAULT,
            D3D12_RESOURCE_DESC, D3D12_RESOURCE_DIMENSION_TEXTURE2D,
            D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET, D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS,
            D3D12_RESOURCE_FLAGS, D3D12_RESOURCE_STATE_COMMON, D3D12_TEXTURE_LAYOUT_UNKNOWN,
            ID3D12Device, ID3D12Resource,
        },
        Dxgi::Common::{DXGI_FORMAT_R8_UNORM, DXGI_SAMPLE_DESC},
    },
};
use windows::core::PCWSTR;

use super::{PyroWaveDecoder, plane_descriptor};
use crate::{ChromaSubsampling, PyroWaveError, error::check_result};

impl PyroWaveDecoder {
    /// Decode the current packet set into the given DX12 renderer's YUV textures.
    ///
    /// # Errors
    /// Returns an error if the devices, adapter LUID or external image format are
    /// incompatible, or GPU allocation or decoding failed.
    pub fn decode_dx12_frame(
        &mut self,
        device: &wgpu::Device,
    ) -> Result<[wgpu::Texture; 3], PyroWaveError> {
        let width = self.config.width;
        let height = self.config.height;
        if width.max(height) > device.limits().max_texture_dimension_2d {
            return Err(PyroWaveError::ExternalHandle(
                "decoded frame exceeds renderer limits",
            ));
        }
        // SAFETY: the guard is used only to retain the DX12 device.
        let raw = {
            let hal = unsafe { device.as_hal::<Dx12>() }
                .ok_or(PyroWaveError::ExternalHandle("renderer requires DX12"))?;
            // SAFETY: wgpu-hal 31's ID3D12Device is the same COM object as
            // `windows` 0.101; only the crate version differs.
            unsafe { crate::device::renderer::com_from_hal(hal.raw_device()) }
        };
        let luid = crate::device::renderer::dx12_luid(&raw);
        let (cw, ch) = match self.config.chroma {
            ChromaSubsampling::Yuv420 => (width / 2, height / 2),
            ChromaSubsampling::Yuv444 => (width, height),
        };
        let flags = if self._device.prefers_fragment_decode() {
            D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET
        } else {
            D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS
        };
        let planes = [
            create_plane(&raw, width, height, flags)?,
            create_plane(&raw, cw, ch, flags)?,
            create_plane(&raw, cw, ch, flags)?,
        ];
        let [(y, y_handle), (u, u_handle), (v, v_handle)] = planes;
        let mut handles =
            [y_handle, u_handle, v_handle].map(|handle| handle.into_raw_handle() as usize);
        // SAFETY: each NT handle references the associated live resource. The native
        // decoder closes and zeroes successful imports, then waits for completion
        // of all Vulkan writes and releases to external ownership in GENERAL.
        let result = unsafe {
            pyrowave_sys::deskfleet_decode_d3d12_frame(
                self.raw,
                luid.as_ptr(),
                handles.as_mut_ptr(),
            )
        };
        for handle in handles {
            if handle != 0 {
                // SAFETY: the unconsumed handle is still uniquely owned here.
                drop(unsafe { OwnedHandle::from_raw_handle(handle as *mut _) });
            }
        }
        check_result(result, "PyroWave DX12 shared texture decode")?;
        Ok(
            [(y, width, height), (u, cw, ch), (v, cw, ch)].map(|(resource, w, h)| {
                let desc = plane_descriptor(w, h);
                // SAFETY: dedicated 2D R8 resource on the given device. The producer
                // released it to COMMON and waited for all writes. On DX12 the PRESENT
                // state maps to COMMON. wgpu owns the COM reference through rendering.
                // `com_into_hal` retargets the same ID3D12Resource IUnknown* to
                // wgpu-hal's `windows` 0.62 wrapper.
                unsafe {
                    // wgpu 31+: optional drop callback notifies when wgpu releases the
                    // shared COM ref; the producer already waited on GENERAL → COMMON.
                    let texture = hal::dx12::Device::texture_from_raw(
                        crate::device::renderer::com_into_hal(resource),
                        desc.format,
                        desc.dimension,
                        desc.size,
                        1,
                        1,
                        None,
                    );
                    // wgpu 31+: `cleared: true` — the DX12 decode path wrote valid plane data.
                    device.create_texture_from_hal::<Dx12>(
                        texture,
                        &desc,
                        wgpu::TextureUses::PRESENT,
                        true,
                    )
                }
            }),
        )
    }
}

fn create_plane(
    device: &ID3D12Device,
    width: u32,
    height: u32,
    flags: D3D12_RESOURCE_FLAGS,
) -> Result<(ID3D12Resource, OwnedHandle), PyroWaveError> {
    let heap = D3D12_HEAP_PROPERTIES {
        Type: D3D12_HEAP_TYPE_DEFAULT,
        CreationNodeMask: 1,
        VisibleNodeMask: 1,
        ..Default::default()
    };
    let desc = D3D12_RESOURCE_DESC {
        Dimension: D3D12_RESOURCE_DIMENSION_TEXTURE2D,
        Width: u64::from(width),
        Height: height,
        DepthOrArraySize: 1,
        MipLevels: 1,
        Format: DXGI_FORMAT_R8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Layout: D3D12_TEXTURE_LAYOUT_UNKNOWN,
        Flags: flags,
        ..Default::default()
    };
    let mut resource: Option<ID3D12Resource> = None;
    // SAFETY: valid heap and image descriptors and initialized out pointer.
    unsafe {
        device.CreateCommittedResource(
            &heap,
            D3D12_HEAP_FLAG_SHARED,
            &desc,
            D3D12_RESOURCE_STATE_COMMON,
            None,
            &mut resource,
        )
    }
    .map_err(|_| PyroWaveError::ExternalHandle("allocate shared DX12 texture"))?;
    let resource = resource.ok_or(PyroWaveError::ExternalHandle("missing shared DX12 texture"))?;
    // SAFETY: this committed resource was created on this device's shared heap.
    let handle =
        unsafe { device.CreateSharedHandle(&resource, None, GENERIC_ALL.0, PCWSTR::null()) }
            .map_err(|_| PyroWaveError::ExternalHandle("create DX12 shared handle"))?;
    // SAFETY: successful CreateSharedHandle transferred a new owned NT handle.
    Ok((resource, unsafe { OwnedHandle::from_raw_handle(handle.0) }))
}
