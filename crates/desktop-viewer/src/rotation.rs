//! Presentation rotation geometry, input inverse transforms, and packed-image rotation.

pub(crate) use deskfleet_viewer_controls::VideoRotation;

/// Effective display dimensions after clockwise rotation `rotation`.
pub(crate) const fn rotated_dimensions(
    dimensions: (u32, u32),
    rotation: VideoRotation,
) -> (u32, u32) {
    if rotation.swaps_axes() {
        (dimensions.1, dimensions.0)
    } else {
        dimensions
    }
}

/// Maps a normalized displayed point `(dx, dy) ∈ [0, 1]²` back to the
/// original unrotated video frame (`R⁻¹`).
pub(crate) fn inverse_point((x, y): (f64, f64), rotation: VideoRotation) -> (f64, f64) {
    match rotation {
        VideoRotation::Deg0 => (x, y),
        VideoRotation::Deg90 => (y, 1. - x),
        VideoRotation::Deg180 => (1. - x, 1. - y),
        VideoRotation::Deg270 => (1. - y, x),
    }
}

/// Maps a normalized point `(u, v) ∈ [0, 1]²` in the original video frame to
/// its displayed position after clockwise rotation `rotation` (`R`).
#[cfg(any(target_os = "android", target_os = "ios", target_env = "ohos", test))]
pub(crate) fn forward_point((u, v): (f64, f64), rotation: VideoRotation) -> (f64, f64) {
    match rotation {
        VideoRotation::Deg0 => (u, v),
        VideoRotation::Deg90 => (1. - v, u),
        VideoRotation::Deg180 => (1. - u, 1. - v),
        VideoRotation::Deg270 => (v, 1. - u),
    }
}

/// Maps a displayed directional delta `(dx, dy)` (wheel scroll or relative
/// pointer motion) back to the original video frame's orientation (`d(R⁻¹)`).
pub(crate) fn inverse_delta((dx, dy): (f64, f64), rotation: VideoRotation) -> (f64, f64) {
    match rotation {
        VideoRotation::Deg0 => (dx, dy),
        VideoRotation::Deg90 => (dy, -dx),
        VideoRotation::Deg180 => (-dx, -dy),
        VideoRotation::Deg270 => (-dy, dx),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
pub(crate) fn rotate_image(image: image::RgbaImage, rotation: VideoRotation) -> image::RgbaImage {
    match rotation {
        VideoRotation::Deg0 => image,
        VideoRotation::Deg90 => image::imageops::rotate90(&image),
        VideoRotation::Deg180 => image::imageops::rotate180(&image),
        VideoRotation::Deg270 => image::imageops::rotate270(&image),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close((ax, ay): (f64, f64), (bx, by): (f64, f64)) {
        assert!(
            (ax - bx).abs() < 1e-9 && (ay - by).abs() < 1e-9,
            "({ax}, {ay}) != ({bx}, {by})"
        );
    }

    #[test]
    fn dimensions_and_point_transforms_match_clockwise_rotation() {
        for (rot, dims, inv) in [
            (VideoRotation::Deg0, (1640, 2360), (0.2, 0.3)),
            (VideoRotation::Deg90, (2360, 1640), (0.3, 0.8)),
            (VideoRotation::Deg180, (1640, 2360), (0.8, 0.7)),
            (VideoRotation::Deg270, (2360, 1640), (0.7, 0.2)),
        ] {
            assert_eq!(rotated_dimensions((1640, 2360), rot), dims);
            close(inverse_point((0.2, 0.3), rot), inv);
            close(forward_point(inv, rot), (0.2, 0.3));
            // Differential of inverse_point matches inverse_delta.
            let p0 = inverse_point((0.4, 0.6), rot);
            let p1 = inverse_point((0.52, 0.53), rot);
            close(
                inverse_delta((0.12, -0.07), rot),
                (p1.0 - p0.0, p1.1 - p0.1),
            );
        }
    }

    #[cfg(not(any(target_os = "android", target_os = "ios", target_env = "ohos")))]
    #[test]
    fn packed_image_rotation_matches_clockwise_geometry_and_composes() {
        let src = image::RgbaImage::from_fn(3, 2, |x, y| image::Rgba([x as u8, y as u8, 0, 255]));
        let r90 = rotate_image(src.clone(), VideoRotation::Deg90);
        assert_eq!(r90.dimensions(), (2, 3));
        assert_eq!(r90.get_pixel(0, 0).0, [0, 1, 0, 255]); // source bottom-left -> top-left
        assert_eq!(r90.get_pixel(1, 0).0, [0, 0, 0, 255]); // source top-left -> top-right

        let r270 = rotate_image(src.clone(), VideoRotation::Deg270);
        assert_eq!(r270.dimensions(), (2, 3));
        assert_eq!(r270.get_pixel(0, 0).0, [2, 0, 0, 255]); // source top-right -> top-left
        assert_eq!(r270.get_pixel(0, 2).0, [0, 0, 0, 255]); // source top-left -> bottom-left

        for from in VideoRotation::ALL {
            let mid = rotate_image(src.clone(), from);
            for to in VideoRotation::ALL {
                assert_eq!(
                    rotate_image(mid.clone(), to.relative_to(from)),
                    rotate_image(src.clone(), to)
                );
            }
        }
    }
}
