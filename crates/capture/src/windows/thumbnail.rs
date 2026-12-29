//! One low-rate BGRA snapshot without claiming a DXGI duplication session.
//! Windows only permits one DuplicateOutput per process and output. Keeping a
//! second one alive for thumbnails would block the interactive viewer.

use deskfleet_windows_desktop::desktop::bind_input_desktop;
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CAPTUREBLT, CreateCompatibleBitmap, CreateCompatibleDC,
    DIB_RGB_COLORS, DeleteDC, GetDC, GetDIBits, GetMonitorInfoW, HALFTONE, HDC, HMONITOR,
    MONITORINFO, ReleaseDC, SRCCOPY, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext,
};
use windows::core::Owned;

use crate::{CaptureError, Display};

/// A display selected on this worker's current input desktop.
pub struct ThumbnailCapture {
    display: Display,
    generation: u64,
}

fn desktop() -> Result<u64, CaptureError> {
    bind_input_desktop().map_err(|error| CaptureError::Platform(error.to_string()))
}

impl ThumbnailCapture {
    pub fn new(display: Display) -> Result<Self, CaptureError> {
        Ok(Self {
            display,
            generation: desktop()?,
        })
    }

    /// Read this monitor's rotated physical bounds, including negative offsets.
    /// No DC or desktop pixels survive a desktop transition.
    pub fn bgra(&self, width: u16, height: u16) -> Result<Vec<u8>, CaptureError> {
        if self.generation != desktop()? {
            return Err(CaptureError::StreamEnded);
        }
        let pixels = self.snapshot(width, height)?;
        if self.generation != desktop()? {
            return Err(CaptureError::StreamEnded);
        }
        Ok(pixels)
    }

    fn snapshot(&self, width: u16, height: u16) -> Result<Vec<u8>, CaptureError> {
        if width == 0 || height == 0 || width > 320 || height > 180 {
            return Err(CaptureError::InvalidConfig("invalid thumbnail dimensions"));
        }
        // SAFETY: DPI context and both DCs are used and restored on this thread.
        // The capture ID comes from EnumDisplayMonitors. GetMonitorInfoW validates
        // that it is still live before we copy anything.
        unsafe {
            let dpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if dpi.0.is_null() {
                return Err(failure("set thumbnail DPI context"));
            }
            let _dpi = DpiScope(dpi);
            let monitor = HMONITOR(self.display.id as usize as *mut _);
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(monitor, &raw mut info).as_bool() {
                return Err(CaptureError::StreamEnded);
            }
            let rect = info.rcMonitor;
            let (w, h) = (rect.right - rect.left, rect.bottom - rect.top);
            if (w as u32, h as u32) != (self.display.width, self.display.height) {
                return Err(CaptureError::StreamEnded);
            }
            let screen = GetDC(None);
            if screen.is_invalid() {
                return Err(failure("get thumbnail desktop DC"));
            }
            let screen = Screen(screen);
            let (width, height) = (i32::from(width), i32::from(height));
            let bitmap = Owned::new(CreateCompatibleBitmap(screen.0, width, height));
            if bitmap.is_invalid() {
                return Err(failure("create thumbnail bitmap"));
            }
            let memory = CreateCompatibleDC(Some(screen.0));
            if memory.is_invalid() {
                return Err(failure("create thumbnail DC"));
            }
            let selected = SelectObject(memory, (*bitmap).into());
            let copied = !selected.is_invalid()
                && SetStretchBltMode(memory, HALFTONE) != 0
                && SetBrushOrgEx(memory, 0, 0, None).as_bool()
                && StretchBlt(
                    memory,
                    0,
                    0,
                    width,
                    height,
                    Some(screen.0),
                    rect.left,
                    rect.top,
                    w,
                    h,
                    SRCCOPY | CAPTUREBLT,
                )
                .as_bool();
            // Destroying the memory DC deselects the owned bitmap before GetDIBits.
            let _ = DeleteDC(memory);
            if !copied {
                return Err(failure("scale desktop thumbnail"));
            }
            let mut format = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            // SAFETY: 32-bit top-down rows are DWORD aligned, so the buffer
            // holds exactly the requested scan lines and requires no padding.
            let mut pixels = vec![0; (width * height * 4) as usize];
            let rows = GetDIBits(
                screen.0,
                *bitmap,
                0,
                height as u32,
                Some(pixels.as_mut_ptr().cast()),
                &raw mut format,
                DIB_RGB_COLORS,
            );
            if rows != height {
                return Err(failure("read desktop thumbnail"));
            }
            Ok(pixels)
        }
    }
}

struct Screen(HDC);
impl Drop for Screen {
    fn drop(&mut self) {
        // SAFETY: This is the calling thread's matching GetDC(None) lease.
        unsafe {
            ReleaseDC(None, self.0);
        }
    }
}

struct DpiScope(DPI_AWARENESS_CONTEXT);
impl Drop for DpiScope {
    fn drop(&mut self) {
        // SAFETY: Restore the calling thread's original DPI context.
        unsafe {
            SetThreadDpiAwarenessContext(self.0);
        }
    }
}

fn failure(operation: &str) -> CaptureError {
    CaptureError::Platform(format!("{operation}: {}", std::io::Error::last_os_error()))
}
