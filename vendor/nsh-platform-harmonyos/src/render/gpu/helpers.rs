//! Pure geometry, swapchain policy, and color helpers for GPU views
//! (`MountItem::GpuView`). Kept free of OHOS runtime dependencies so host
//! integration tests can exercise them directly.

use nsh_core::Rgba;

/// Maximum pixel dimension of a rendered GPU view frame on either axis.
pub(crate) const MAX_GPU_SIDE: u32 = 4096;

/// Computes the pixel dimensions and effective scale for a GPU view of
/// `width × height` vp at display `scale`, clamping the longest side to
/// [`MAX_GPU_SIDE`].
pub(crate) fn target_pixels(width: f32, height: f32, scale: f32) -> ((u32, u32), f32) {
    if !width.is_finite() || !height.is_finite() || !scale.is_finite() {
        return ((0, 0), 0.0);
    }
    let scale = scale.max(0.0);
    if width <= 0.0 || height <= 0.0 || scale <= 0.0 {
        return ((0, 0), scale);
    }
    let mut effective_scale = scale;
    let max_side = width.max(height) * effective_scale;
    if max_side > MAX_GPU_SIDE as f32 {
        effective_scale *= MAX_GPU_SIDE as f32 / max_side;
    }
    let px_w = (width * effective_scale).round().max(0.0) as u32;
    let px_h = (height * effective_scale).round().max(0.0) as u32;
    if px_w == 0 || px_h == 0 {
        return ((0, 0), effective_scale);
    }
    ((px_w, px_h), effective_scale)
}

/// Chooses a swapchain image count preferring triple buffering (3 images)
/// so 120 Hz presentation does not stall waiting on RenderService scanout.
pub(crate) fn choose_swapchain_image_count(min_image_count: u32, max_image_count: u32) -> u32 {
    let min = min_image_count.max(1);
    let desired = min.max(3);
    if max_image_count == 0 {
        desired
    } else {
        desired.min(max_image_count.max(min))
    }
}

/// Resolves a Vulkan swapchain extent from the desired pixel size and
/// `VkSurfaceCapabilitiesKHR` bounds.
pub(crate) fn choose_swapchain_extent(
    desired: (u32, u32),
    current: (u32, u32),
    min: (u32, u32),
    max: (u32, u32),
) -> (u32, u32) {
    let clamp_axis = |val: u32, lo: u32, hi: u32| {
        let lo = lo.max(1);
        let hi = hi.max(lo);
        val.clamp(lo, hi)
    };
    if current.0 != u32::MAX && current.1 != u32::MAX && current.0 > 0 && current.1 > 0 {
        (
            clamp_axis(current.0, min.0, max.0),
            clamp_axis(current.1, min.1, max.1),
        )
    } else {
        (
            clamp_axis(desired.0.max(1), min.0, max.0),
            clamp_axis(desired.1.max(1), min.1, max.1),
        )
    }
}

/// Whether a Vulkan swapchain should be rebuilt for the requested target pixels.
///
/// Tracks the swapchain's requested pixel extent rather than the possibly
/// clamped `VkExtent2D` returned by the driver, preventing per-frame rebuild
/// loops when `caps.max_image_extent` or `current_extent` differs.
pub(crate) fn should_recreate_swapchain(
    needs_recreate: bool,
    desired_extent: (u32, u32),
    requested: (u32, u32),
) -> bool {
    needs_recreate || desired_extent != requested
}

/// Whether an `XComponent` surface-changed callback reported a physical
/// surface size different from the active swapchain's extent.
pub(crate) fn surface_change_needs_recreate(
    surface_pixels: Option<(u32, u32)>,
    swapchain_extent: (u32, u32),
) -> bool {
    surface_pixels.is_some_and(|pixels| pixels != swapchain_extent)
}

/// Converts an animator color (`0xAARRGGBB`) to NSH's normalized `Rgba`.
pub(crate) fn argb_to_rgba(argb: u32) -> Rgba {
    nsh_core::color::rgba(argb.rotate_left(8))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn target_pixels_clamps_to_max_side_and_rejects_empty_or_non_finite() {
        assert_eq!(target_pixels(0.0, 100.0, 2.0), ((0, 0), 2.0));
        assert_eq!(target_pixels(100.0, -5.0, 2.0), ((0, 0), 2.0));
        assert_eq!(target_pixels(f32::NAN, 100.0, 2.0), ((0, 0), 0.0));
        assert_eq!(target_pixels(200.0, 100.0, 2.0), ((400, 200), 2.0));

        let ((w, h), eff_scale) = target_pixels(3000.0, 1500.0, 2.0);
        assert_eq!((w, h), (MAX_GPU_SIDE, MAX_GPU_SIDE / 2));
        assert!((eff_scale - (MAX_GPU_SIDE as f32 / 3000.0)).abs() < 1e-4);
    }

    #[test]
    fn swapchain_image_count_prefers_triple_buffering_within_bounds() {
        assert_eq!(choose_swapchain_image_count(2, 0), 3);
        assert_eq!(choose_swapchain_image_count(2, 6), 3);
        assert_eq!(choose_swapchain_image_count(2, 2), 2);
        assert_eq!(choose_swapchain_image_count(4, 6), 4);
        assert_eq!(choose_swapchain_image_count(0, 0), 3);
    }

    #[test]
    fn swapchain_extent_handles_dynamic_and_fixed_capabilities() {
        assert_eq!(
            choose_swapchain_extent((1105, 910), (u32::MAX, u32::MAX), (1, 1), (4096, 4096)),
            (1105, 910)
        );
        assert_eq!(
            choose_swapchain_extent((1105, 910), (1105, 910), (1, 1), (4096, 4096)),
            (1105, 910)
        );
        assert_eq!(
            choose_swapchain_extent((5000, 10), (u32::MAX, u32::MAX), (64, 64), (4096, 4096)),
            (4096, 64)
        );
    }

    #[test]
    fn swapchain_recreate_tracks_desired_extent_and_surface_changes() {
        assert!(!should_recreate_swapchain(
            false,
            (4096, 2160),
            (4096, 2160)
        ));
        assert!(should_recreate_swapchain(true, (4096, 2160), (4096, 2160)));
        assert!(should_recreate_swapchain(false, (4096, 2160), (3840, 2160)));

        assert!(!surface_change_needs_recreate(None, (1171, 964)));
        assert!(!surface_change_needs_recreate(
            Some((1171, 964)),
            (1171, 964)
        ));
        assert!(surface_change_needs_recreate(
            Some((1333, 1138)),
            (1171, 964)
        ));
    }

    #[test]
    fn argb_to_rgba_converts_channel_order() {
        let red = argb_to_rgba(0xFF_FF_00_00);
        assert!((red.r - 1.0).abs() < 1e-5);
        assert!(red.g.abs() < 1e-5);
        assert!(red.b.abs() < 1e-5);
        assert!((red.a - 1.0).abs() < 1e-5);

        let semi_blue = argb_to_rgba(0x80_00_00_FF);
        assert!(semi_blue.r.abs() < 1e-5);
        assert!(semi_blue.g.abs() < 1e-5);
        assert!((semi_blue.b - 1.0).abs() < 1e-5);
        assert!((semi_blue.a - (128.0 / 255.0)).abs() < 1e-3);
    }
}
