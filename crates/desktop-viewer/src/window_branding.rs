//! Product identity for the standalone viewer's native window and task switcher.

use std::sync::Arc;

use crate::nsh_ui::label;

// Match the installed desktop entry so Wayland shells find DeskFleet's icon.
pub(crate) const APP_ID: &str = "io.github.yet_another_ai.deskfleet";
#[cfg(not(target_os = "macos"))]
const ICON: &[u8] = include_bytes!("../../../apps/desktop/build/viewer-icon.png");
// macOS Dock and app-switcher tiles follow Apple's 824-on-1024 optical grid;
// embedding the full-bleed viewer-icon.png renders visibly oversized on macOS.
#[cfg(target_os = "macos")]
const MACOS_ICON: &[u8] = include_bytes!("../../../apps/desktop/build/icon-mac.png");
// Align the NSImage point size with the 1024px @2x asset so PNG pHYs density
// metadata cannot inflate AppKit's cached Dock icon bitmap.
#[cfg(target_os = "macos")]
const MACOS_ICON_POINTS: f64 = 512.0;

pub(crate) fn title(machine: &str, locale: Option<&str>) -> String {
    let desktop = label(locale, "windowTitle");
    if machine.is_empty() {
        format!("{desktop} — DeskFleet")
    } else {
        format!("{machine} · {desktop} — DeskFleet")
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn icon() -> Result<Option<Arc<image::RgbaImage>>, crate::Error> {
    Ok(Some(Arc::new(
        image::load_from_memory_with_format(ICON, image::ImageFormat::Png)?.into_rgba8(),
    )))
}

#[cfg(target_os = "macos")]
pub(crate) fn icon() -> Result<Option<Arc<image::RgbaImage>>, crate::Error> {
    Ok(None)
}

#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
pub(crate) use windows::WindowIcon;

#[cfg(not(target_os = "windows"))]
pub(crate) struct WindowIcon;

#[cfg(not(target_os = "windows"))]
impl WindowIcon {
    pub(crate) fn new(_window: &gpui::Window) -> Result<Self, crate::Error> {
        #[cfg(target_os = "macos")]
        set_application_icon()?;
        Ok(Self)
    }
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // AppKit has no safe wrapper for the application icon setter.
fn set_application_icon() -> Result<(), crate::Error> {
    use objc2::{AllocAnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{NSData, NSSize};

    let main_thread = MainThreadMarker::new().ok_or("viewer icon requires the main thread")?;
    let data = NSData::with_bytes(MACOS_ICON);
    let image = NSImage::initWithData(NSImage::alloc(), &data)
        .ok_or("cannot decode the viewer application icon")?;
    image.setSize(NSSize::new(MACOS_ICON_POINTS, MACOS_ICON_POINTS));
    // SAFETY: the application is accessed on its main thread and receives a
    // live, non-null image, which AppKit retains for the Dock tile.
    unsafe { NSApplication::sharedApplication(main_thread).setApplicationIconImage(Some(&image)) };
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_title_identifies_the_machine_and_uses_the_selected_language() {
        assert_eq!(title("", None), "Remote desktop — DeskFleet");
        assert_eq!(
            title("Mac mini", Some("zh-cmn-Hans-CN")),
            "Mac mini · 远程桌面 — DeskFleet"
        );
        assert_eq!(
            title("Build host", Some("ja-JP")),
            "Build host · リモートデスクトップ — DeskFleet"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_dock_icon_uses_apple_optical_grid() {
        let image = image::load_from_memory_with_format(MACOS_ICON, image::ImageFormat::Png)
            .expect("decode macOS viewer icon")
            .into_rgba8();
        assert_eq!(image.dimensions(), (1024, 1024));

        let mid = image.width() / 2;
        let last = image.width() - 1;
        for (x, y) in [(0, mid), (last, mid), (mid, 0), (mid, last)] {
            assert_eq!(
                image.get_pixel(x, y)[3],
                0,
                "mid-edge ({x}, {y}) must stay transparent"
            );
        }

        let (mut min_x, mut min_y, mut max_x, mut max_y) = (image.width(), image.height(), 0, 0);
        for (x, y, pixel) in image.enumerate_pixels() {
            if pixel[3] > 8 {
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
        assert_eq!(
            (min_x, min_y, max_x - min_x + 1, max_y - min_y + 1),
            (100, 100, 824, 824)
        );
        assert!(icon().expect("macOS window icon").is_none());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_macos_window_icon_keeps_full_bleed_asset() {
        let image = icon()
            .expect("decode viewer icon")
            .expect("non-macOS window icon");
        assert_eq!(image.dimensions(), (256, 256));
        let mid = image.width() / 2;
        let last = image.width() - 1;
        assert!(
            [(0, mid), (last, mid), (mid, 0), (mid, last)]
                .into_iter()
                .any(|(x, y)| image.get_pixel(x, y)[3] > 8),
            "full-bleed viewer icon must reach the mid-edges"
        );
    }
}
