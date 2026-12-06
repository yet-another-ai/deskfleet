//! Windows display discovery and D3D11 device setup.

#![allow(unsafe_code)]

use std::sync::Arc;
use std::time::Instant;

use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_UNKNOWN;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_VIDEO_SUPPORT, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11CreateDevice, ID3D11Device,
    ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, DXGI_ERROR_NOT_FOUND, IDXGIAdapter, IDXGIDevice, IDXGIFactory1,
    IDXGIOutput, IDXGIOutput1, IDXGIOutputDuplication,
};
use windows::Win32::Graphics::Gdi::{
    ENUM_CURRENT_SETTINGS, EnumDisplayMonitors, EnumDisplaySettingsW, GetMonitorInfoW, HDC,
    HMONITOR, MONITORINFOEXW,
};
use windows::core::Interface;

use crate::error::CaptureError;
use crate::surface::windows::TexturePool;
use crate::types::Display;

use super::display_metadata::DisplayMetadata;
use super::refresh::RefreshCadence;
use super::vblank::OutputVBlank;

/// Enumerate displays using the Win32 GDI API.
pub fn displays() -> Result<Vec<Display>, CaptureError> {
    deskfleet_windows_desktop::desktop::bind_input_desktop().map_err(|error| {
        CaptureError::Platform(format!("bind display discovery desktop: {error}"))
    })?;
    struct Enumeration {
        monitors: Vec<Display>,
        metadata: DisplayMetadata,
    }
    let mut enumeration = Enumeration {
        monitors: Vec::new(),
        metadata: DisplayMetadata::query(),
    };

    // SAFETY: Enumeration is synchronous; LPARAM points to the live context.
    unsafe {
        // EnumDisplayMonitors callback — pushes each monitor into the vec.
        unsafe extern "system" fn enum_cb(
            hmon: HMONITOR,
            _hdc: HDC,
            _rect: *mut windows::Win32::Foundation::RECT,
            lparam: windows::Win32::Foundation::LPARAM,
        ) -> windows::core::BOOL {
            // SAFETY: EnumDisplayMonitors receives the live context pointer below
            // and invokes this callback synchronously on the enumerating thread.
            let enumeration = unsafe { &mut *(lparam.0 as *mut Enumeration) };
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
            // SAFETY: Windows supplied hmon; info has its required size initialized.
            if unsafe { GetMonitorInfoW(hmon, &raw mut info as *mut _ as *mut _) }.as_bool() {
                let mut width = (info.monitorInfo.rcMonitor.right
                    - info.monitorInfo.rcMonitor.left)
                    .unsigned_abs();
                let mut height = (info.monitorInfo.rcMonitor.bottom
                    - info.monitorInfo.rcMonitor.top)
                    .unsigned_abs();
                let mut refresh_rate_hz = 0.0;
                let mut devmode = windows::Win32::Graphics::Gdi::DEVMODEW {
                    dmSize: size_of::<windows::Win32::Graphics::Gdi::DEVMODEW>() as u16,
                    ..Default::default()
                };
                // SAFETY: The device name is a terminated Win32 array and devmode
                // has its size initialized for EnumDisplaySettingsW.
                if unsafe {
                    EnumDisplaySettingsW(
                        windows::core::PCWSTR(info.szDevice.as_ptr()),
                        ENUM_CURRENT_SETTINGS,
                        &raw mut devmode,
                    )
                }
                .as_bool()
                {
                    if devmode.dmPelsWidth > 0 && devmode.dmPelsHeight > 0 {
                        width = devmode.dmPelsWidth;
                        height = devmode.dmPelsHeight;
                    }
                    let freq = devmode.dmDisplayFrequency;
                    if freq > 1 {
                        refresh_rate_hz = freq as f64;
                    }
                }
                let (name, display_number) = enumeration
                    .metadata
                    .for_display(&info.szDevice, enumeration.monitors.len());
                let refresh_rate_hz = enumeration
                    .metadata
                    .refresh_rate(&info.szDevice)
                    .unwrap_or(refresh_rate_hz);
                enumeration.monitors.push(Display {
                    id: hmon.0 as usize as u32,
                    name,
                    display_number,
                    width,
                    height,
                    refresh_rate_hz,
                });
            }
            windows::core::BOOL(1) // continue enumeration
        }

        let lp = windows::Win32::Foundation::LPARAM(std::ptr::addr_of_mut!(enumeration) as isize);
        let _ = EnumDisplayMonitors(None, None, Some(enum_cb), lp);
    }

    if enumeration.monitors.is_empty() {
        return Err(CaptureError::NoDisplays);
    }

    Ok(enumeration.monitors)
}

/// Create a D3D11 device on the adapter that owns the selected display.
///
/// This does not create a duplication session or capture any desktop pixels.
pub fn create_d3d11_device(
    monitor_id: u32,
) -> Result<(ID3D11Device, ID3D11DeviceContext), CaptureError> {
    deskfleet_windows_desktop::desktop::bind_input_desktop()
        .map_err(|error| CaptureError::Platform(format!("bind video device desktop: {error}")))?;
    let adapter = find_display_adapter(monitor_id)?;
    let mut device = None;
    let mut context = None;

    // SAFETY: The retained adapter owns this monitor; UNKNOWN is required for an
    // explicit adapter. Out pointers reference live Options, with no software module.
    unsafe {
        D3D11CreateDevice(
            &adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            HMODULE::default(), // no software module
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            None, // default feature levels
            D3D11_SDK_VERSION,
            Some(&raw mut device),
            None, // actual feature level out
            Some(&raw mut context),
        )
        .map_err(|e| CaptureError::Platform(format!("D3D11CreateDevice failed: {e}")))?;
    }

    let device = device.ok_or(CaptureError::Platform("D3D11 device was null".into()))?;
    let context = context.ok_or(CaptureError::Platform("D3D11 context was null".into()))?;

    let multithread: ID3D11Multithread = context
        .cast()
        .map_err(|error| CaptureError::Platform(format!("D3D11 multithread interface: {error}")))?;
    // SAFETY: The live device context supports this interface. Protection is enabled
    // before its references are shared by capture, surface readback, and encoding.
    unsafe {
        let _ = multithread.SetMultithreadProtected(true);
    }
    Ok((device, context))
}

fn find_display_adapter(monitor_id: u32) -> Result<IDXGIAdapter, CaptureError> {
    // SAFETY: This creates a new factory interface without caller-owned pointers.
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }
        .map_err(|e| CaptureError::Platform(format!("CreateDXGIFactory1: {e}")))?;
    let mut index = 0;
    loop {
        // SAFETY: The factory remains alive; out-of-range indexes return NOT_FOUND.
        let adapter = match unsafe { factory.EnumAdapters(index) } {
            Ok(adapter) => adapter,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
            Err(error) => {
                return Err(CaptureError::Platform(format!("EnumAdapters: {error}")));
            }
        };
        if find_adapter_output(&adapter, monitor_id)?.is_some() {
            return Ok(adapter);
        }
        index += 1;
    }
    Err(CaptureError::Platform(format!(
        "no DXGI adapter found for monitor 0x{monitor_id:x}"
    )))
}

/// Locate the DXGI output whose `HMONITOR` matches `monitor_id`.
///
/// Returns the output cast to `IDXGIOutput1` (required for `DuplicateOutput`).
fn find_dxgi_output(device: &ID3D11Device, monitor_id: u32) -> Result<IDXGIOutput1, CaptureError> {
    let dxgi_device: IDXGIDevice = device
        .cast()
        .map_err(|e| CaptureError::Platform(format!("cast to IDXGIDevice: {e}")))?;

    // SAFETY: dxgi_device is a live interface obtained from the retained device.
    let adapter: IDXGIAdapter = unsafe { dxgi_device.GetAdapter() }
        .map_err(|e| CaptureError::Platform(format!("GetAdapter: {e}")))?;

    find_adapter_output(&adapter, monitor_id)?.ok_or_else(|| {
        CaptureError::Platform(format!("no DXGI output found for monitor 0x{monitor_id:x}"))
    })
}

fn find_adapter_output(
    adapter: &IDXGIAdapter,
    monitor_id: u32,
) -> Result<Option<IDXGIOutput1>, CaptureError> {
    let hmon = HMONITOR(monitor_id as isize as *mut _);

    let mut idx = 0u32;
    loop {
        // SAFETY: adapter remains retained and an absent index returns an error.
        let output: IDXGIOutput = match unsafe { adapter.EnumOutputs(idx) } {
            Ok(o) => o,
            Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => return Ok(None),
            Err(error) => {
                return Err(CaptureError::Platform(format!("EnumOutputs: {error}")));
            }
        };
        idx += 1;

        // SAFETY: output is retained for this immutable description query.
        let desc = unsafe { output.GetDesc() }
            .map_err(|e| CaptureError::Platform(format!("GetDesc: {e}")))?;

        if desc.Monitor == hmon {
            let output1: IDXGIOutput1 = output
                .cast()
                .map_err(|e| CaptureError::Platform(format!("cast to IDXGIOutput1: {e}")))?;
            return Ok(Some(output1));
        }
    }
}

/// Keep the vertical blank source and duplicated bitmap on the same output.
pub(super) struct DuplicatedOutput {
    output: IDXGIOutput1,
    clock: std::cell::OnceCell<Option<OutputVBlank>>,
    pub duplication: IDXGIOutputDuplication,
    pub cadence: RefreshCadence,
    pub pending: Option<crate::Frame>,
    pub next_fallback_sample: Instant,
    pub sampled_without_fence: bool,
}

impl DuplicatedOutput {
    // Only synchronous video streaming needs a refresh fence. Open it on
    // the polling thread after it has bound the input desktop.
    pub fn clock(&mut self, device: &ID3D11Device) -> &mut Option<OutputVBlank> {
        self.clock.get_or_init(|| {
            // SAFETY: The output is retained alongside this duplication session.
            let desc = unsafe { self.output.GetDesc() }.ok()?;
            let (adapter, target) = DisplayMetadata::query().active_target(&desc.DeviceName)?;
            OutputVBlank::new(device, adapter, target).inspect_err(|error| {
                tracing::debug!(%error, "display refresh fence unavailable; sampling desktop updates");
            }).ok()
        });
        self.clock.get_mut().expect("initialized above")
    }
}

/// Create a DXGI output duplication for the given monitor.
pub(super) fn create_duplication(
    device: &ID3D11Device,
    display_id: u32,
    target_fps: f64,
) -> Result<DuplicatedOutput, CaptureError> {
    let output = find_dxgi_output(device, display_id)?;
    // SAFETY: This output was found on the supplied D3D11 device's adapter.
    let duplication = unsafe { output.DuplicateOutput(device) }
        .map_err(|e| CaptureError::Platform(format!("DuplicateOutput: {e}")))?;
    // SAFETY: GetDesc reads the mode of this live duplication object.
    let rate = unsafe { duplication.GetDesc() }.ModeDesc.RefreshRate;
    let refresh_hz = if rate.Numerator > 0 && rate.Denominator > 0 {
        f64::from(rate.Numerator) / f64::from(rate.Denominator)
    } else {
        // Some drivers omit the duplication mode's rate. Re-query the current
        // display mode on rebind; the previous desktop can have a different rate.
        displays()
            .ok()
            .and_then(|displays| {
                displays
                    .into_iter()
                    .find(|display| display.id == display_id)
            })
            .map_or(0.0, |display| display.refresh_rate_hz)
    };
    Ok(DuplicatedOutput {
        output,
        clock: Default::default(),
        duplication,
        cadence: RefreshCadence::new(target_fps, refresh_hz),
        pending: None,
        next_fallback_sample: Instant::now(),
        sampled_without_fence: false,
    })
}

/// Recreate the output duplication after `DXGI_ERROR_ACCESS_LOST`.
///
/// Updates `width`, `height`, and `texture_pool` if the resolution changed.
pub(super) fn try_recreate_duplication(
    device: &ID3D11Device,
    display_id: u32,
    target_fps: f64,
    width: &mut u32,
    height: &mut u32,
    texture_pool: &mut Arc<TexturePool>,
) -> Result<DuplicatedOutput, CaptureError> {
    let dup = create_duplication(device, display_id, target_fps)?;
    // SAFETY: dup is a live duplication interface and returns its mode description by value.
    let dup_desc = unsafe { dup.duplication.GetDesc() };
    let new_w = dup_desc.ModeDesc.Width;
    let new_h = dup_desc.ModeDesc.Height;

    if new_w != *width || new_h != *height {
        tracing::info!(
            "display resolution changed: {}x{} -> {}x{}",
            *width,
            *height,
            new_w,
            new_h,
        );
        *width = new_w;
        *height = new_h;
        // Create a fresh pool sized for the new dimensions.
        *texture_pool = Arc::new(TexturePool::new());
        pre_allocate_pool(device, texture_pool, *width, *height);
    }

    Ok(dup)
}

/// Pre-allocate textures in the pool to avoid per-frame `CreateTexture2D`.
pub(super) fn pre_allocate_pool(
    device: &ID3D11Device,
    pool: &TexturePool,
    width: u32,
    height: u32,
) {
    let desc = D3D11_TEXTURE2D_DESC {
        Width: width,
        Height: height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_DEFAULT,
        BindFlags: 0,
        CPUAccessFlags: 0,
        MiscFlags: 0,
    };

    // Pre-allocate 8 textures to cover the in-flight pipeline depth:
    // mpsc channel + tokio channel (capacity 3) + encoder + headroom.
    for _ in 0..8 {
        if let Ok(tex) = create_pool_texture(device, &desc) {
            pool.release(tex);
        }
    }
}

/// Create a `D3D11_USAGE_DEFAULT` texture for GPU-to-GPU copies.
pub(super) fn create_pool_texture(
    device: &ID3D11Device,
    desc: &D3D11_TEXTURE2D_DESC,
) -> Result<ID3D11Texture2D, CaptureError> {
    // SAFETY: desc describes a supported BGRA texture and tex is a valid out pointer.
    unsafe {
        let mut tex: Option<ID3D11Texture2D> = None;
        device
            .CreateTexture2D(desc, None, Some(&raw mut tex))
            .map_err(|e| CaptureError::Platform(format!("CreateTexture2D pool: {e}")))?;
        tex.ok_or_else(|| CaptureError::Platform("pool texture was null".into()))
    }
}
