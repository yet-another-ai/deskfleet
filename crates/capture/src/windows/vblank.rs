use std::time::Duration;

use windows::Devices::Display::Core::{DisplayManager, DisplayManagerOptions};
use windows::Win32::Foundation::{
    E_UNEXPECTED, GENERIC_ALL, HANDLE, LUID, RPC_E_CHANGED_MODE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Device5, ID3D11Fence};
use windows::Win32::Graphics::Dxgi::{DXGI_ERROR_DEVICE_REMOVED, DXGI_ERROR_NOT_FOUND};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::WinRT::Display::IDisplayDeviceInterop;
use windows::Win32::System::WinRT::{
    RO_INIT_MULTITHREADED, RO_INIT_SINGLETHREADED, RoInitialize, RoUninitialize,
};
use windows::core::{Error, HSTRING, Interface, Owned, Result};

use super::DISPLAY_POLL_TIMEOUT;

/// A fence incremented by Windows at vertical blank on the selected display target.
pub(super) struct OutputVBlank {
    fence: ID3D11Fence,
    event: Owned<HANDLE>,
    pending: Option<u64>,
}

impl OutputVBlank {
    pub(super) fn new(device: &ID3D11Device, adapter: LUID, target_id: u32) -> Result<Self> {
        let _apartment = WinRtApartment::new()?;
        let manager = DisplayManager::Create(DisplayManagerOptions::None)?;
        for target in manager.GetCurrentTargets()? {
            if target.AdapterRelativeId().ok() != Some(target_id) {
                continue;
            }
            let target_adapter = target.Adapter()?;
            let id = target_adapter.Id()?;
            if id.LowPart != adapter.LowPart || id.HighPart != adapter.HighPart {
                continue;
            }

            let display_device = manager.CreateDisplayDevice(&target_adapter)?;
            let periodic = display_device.CreatePeriodicFence(&target, Default::default())?;
            let interop: IDisplayDeviceInterop = display_device.cast()?;
            // SAFETY: The fence belongs to this display device. Null security attributes
            // and an empty name create an unnamed, non-inheritable handle owned here.
            let shared = unsafe {
                Owned::new(interop.CreateSharedHandle(
                    &periodic,
                    std::ptr::null(),
                    GENERIC_ALL.0,
                    &HSTRING::new(),
                )?)
            };
            let device: ID3D11Device5 = device.cast()?;
            let mut fence = None;
            // SAFETY: Both devices use the same adapter. The shared handle stays live
            // until D3D11 has acquired its own reference to the periodic fence.
            unsafe { device.OpenSharedFence(*shared, &mut fence)? };
            return Self::from_fence(fence.ok_or(E_UNEXPECTED)?);
        }
        Err(DXGI_ERROR_NOT_FOUND.into())
    }

    pub(super) fn from_fence(fence: ID3D11Fence) -> Result<Self> {
        // SAFETY: CreateEventW returns ownership of this unnamed auto-reset event.
        let event = unsafe { Owned::new(CreateEventW(None, false, false, None)?) };
        Ok(Self {
            fence,
            event,
            pending: None,
        })
    }

    fn completed_value(&self) -> Result<u64> {
        // SAFETY: The fence is live. D3D11 reserves u64::MAX for device removal.
        let value = unsafe { self.fence.GetCompletedValue() };
        if value == u64::MAX {
            return Err(DXGI_ERROR_DEVICE_REMOVED.into());
        }
        Ok(value)
    }

    pub(super) fn wait(&mut self, timeout: Duration) -> Result<bool> {
        let current = self.completed_value()?;
        let expired = self.pending.is_some_and(|target| target <= current);
        if self.pending.is_none() {
            let next = current + 1;
            // SAFETY: The owned event stays live through this registration. A timeout
            // retains the registration until we consume its signal or drop the fence.
            unsafe { self.fence.SetEventOnCompletion(next, *self.event)? };
            self.pending = Some(next);
        }
        let timeout_ms = timeout
            .min(DISPLAY_POLL_TIMEOUT)
            .as_nanos()
            .div_ceil(1_000_000) as u32;
        // SAFETY: Only the capture worker waits on this live event.
        match unsafe { WaitForSingleObject(*self.event, timeout_ms) } {
            WAIT_OBJECT_0 => {
                self.pending = None;
                self.completed_value()?;
                // An edge delivered between polls after a timeout has no current PTS.
                Ok(!expired)
            }
            WAIT_TIMEOUT => Ok(false),
            _ => Err(Error::from_thread()),
        }
    }
}

/// WinRT is only needed to open the fence. All activation objects drop on the
/// calling thread before this guard, even if capture later moves to a worker.
struct WinRtApartment;

impl WinRtApartment {
    fn new() -> Result<Self> {
        // SAFETY: Balance either successful initialization, including S_FALSE,
        // on this thread. A caller with an existing STA keeps its apartment.
        unsafe {
            match RoInitialize(RO_INIT_MULTITHREADED) {
                Err(error) if error.code() == RPC_E_CHANGED_MODE => {
                    RoInitialize(RO_INIT_SINGLETHREADED)?
                }
                result => result?,
            }
        }
        Ok(Self)
    }
}

impl Drop for WinRtApartment {
    fn drop(&mut self) {
        // SAFETY: This local guard balances its successful RoInitialize call.
        unsafe { RoUninitialize() };
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use windows::Win32::Graphics::Direct3D11::{D3D11_FENCE_FLAG_NONE, ID3D11DeviceContext4};

    use super::super::device::{create_d3d11_device, displays};
    use super::*;

    #[test]
    #[ignore = "requires a Windows D3D11 device with fence support"]
    fn a_stalled_fence_keeps_one_registration_and_discards_its_late_edge() {
        let display = displays().unwrap().into_iter().next().unwrap();
        let (device, context) = create_d3d11_device(display.id).unwrap();
        let device: ID3D11Device5 = device.cast().unwrap();
        let context: ID3D11DeviceContext4 = context.cast().unwrap();
        let mut fence = None;
        // SAFETY: The out pointer is live. This private fence advances only on our signal.
        unsafe { device.CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence) }.unwrap();
        let mut clock = OutputVBlank::from_fence(fence.unwrap()).unwrap();
        for _ in 0..3 {
            assert!(!clock.wait(Duration::from_millis(1)).unwrap());
            assert_eq!(clock.pending, Some(1));
        }

        // SAFETY: The fence belongs to the same device as the immediate context.
        unsafe {
            context.Signal(&clock.fence, 1).unwrap();
            context.Flush();
        }
        let deadline = Instant::now() + Duration::from_secs(1);
        while clock.completed_value().unwrap() == 0 {
            assert!(
                Instant::now() < deadline,
                "GPU failed to deliver test signal"
            );
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(!clock.wait(DISPLAY_POLL_TIMEOUT).unwrap());
        assert_eq!(clock.pending, None);
        assert!(!clock.wait(Duration::ZERO).unwrap());
        assert_eq!(clock.pending, Some(2));
    }
}
