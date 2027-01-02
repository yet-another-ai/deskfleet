//! Native-plane inversion and surface-relative window geometry.

use nsh_core::{Bounds, Point, Points, Size as CoreSize};

/// Logical rectangle in vp (points).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct Rect {
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) width: f32,
    pub(crate) height: f32,
}

impl From<Bounds<Points>> for Rect {
    fn from(b: Bounds<Points>) -> Self {
        Self {
            x: b.origin.x.0,
            y: b.origin.y.0,
            width: b.size.width.0,
            height: b.size.height.0,
        }
    }
}

impl From<Rect> for Bounds<Points> {
    fn from(r: Rect) -> Self {
        Bounds::new(
            Point::new(Points(r.x), Points(r.y)),
            CoreSize::new(Points(r.width), Points(r.height)),
        )
    }
}

/// Logical size in vp (points).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub(crate) struct Size {
    pub(crate) width: f32,
    pub(crate) height: f32,
}

impl Size {
    pub(crate) const fn new(width: f32, height: f32) -> Self {
        Self { width, height }
    }
}

impl From<CoreSize<Points>> for Size {
    fn from(s: CoreSize<Points>) -> Self {
        Self {
            width: s.width.0,
            height: s.height.0,
        }
    }
}

impl From<Size> for CoreSize<Points> {
    fn from(s: Size) -> Self {
        Self::new(Points(s.width), Points(s.height))
    }
}

/// One window-space rectangle in physical pixels.
#[derive(Clone, Copy, Default)]
pub(crate) struct WindowRect {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) width: f64,
    pub(crate) height: f64,
}

impl WindowRect {
    pub(crate) fn intersection(self, other: Self) -> Option<Self> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let right = (self.x + self.width).min(other.x + other.width);
        let bottom = (self.y + self.height).min(other.y + other.height);
        (x < right && y < bottom).then_some(Self {
            x,
            y,
            width: right - x,
            height: bottom - y,
        })
    }
}

/// Top/right/bottom/left exclusions from the visible visual avoid-area types.
/// Areas overlap (for example a cutout inside a status bar), so reserve their
/// deepest extent from each surface edge, rather than adding their sizes.
pub(crate) fn visual_insets(
    viewport: WindowRect,
    areas: impl IntoIterator<Item = [WindowRect; 4]>,
) -> [f64; 4] {
    let mut insets = [0.0_f64; 4];
    for area in areas {
        for (edge, rect) in area.into_iter().enumerate() {
            if let Some(overlap) = viewport.intersection(rect) {
                let depth = match edge {
                    0 => overlap.y + overlap.height - viewport.y.max(0.0),
                    1 => viewport.x + viewport.width - overlap.x,
                    2 => viewport.y + viewport.height - overlap.y,
                    _ => overlap.x + overlap.width - viewport.x.max(0.0),
                };
                insets[edge] = insets[edge].max(depth);
            }
        }
    }
    insets
}

/// Whether a surface viewport in physical pixels matches the full host window
/// (within 2 px rounding tolerance) so initial window avoid areas apply directly
/// at origin `(0, 0)` before ArkUI's first layout pass reports window position.
pub(crate) fn full_window_matches(viewport_px: (f64, f64), window_px: (i32, i32)) -> bool {
    window_px.0 > 0
        && window_px.1 > 0
        && (viewport_px.0 - f64::from(window_px.0)).abs() <= 2.0
        && (viewport_px.1 - f64::from(window_px.1)).abs() <= 2.0
}

/// Selects the active visual avoid-area rectangles from HarmonyOS's three
/// visual avoid-area slots `[TYPE_SYSTEM, TYPE_CUTOUT, TYPE_NAVIGATION_INDICATOR]`.
///
/// On HarmonyOS, `TYPE_CUTOUT` (slot `1`) always reports `visible = false`
/// because hardware cutouts are not toggleable system bars; non-empty cutout
/// rectangles always indicate physical occlusion.
pub(crate) fn window_visual_avoid_areas(
    visual: [(bool, [WindowRect; 4]); 3],
) -> impl Iterator<Item = [WindowRect; 4]> {
    visual
        .into_iter()
        .enumerate()
        .filter(|(idx, (visible, _))| *idx == 1 || *visible)
        .map(|(_, (_, rects))| rects)
}

/// Safe-area insets `[top, right, bottom, left]` and keyboard overlap in vp
/// for `viewport` against the host window's visual and keyboard avoid areas.
pub(crate) fn window_avoid_insets(
    viewport: WindowRect,
    scale: f64,
    visual: impl IntoIterator<Item = [WindowRect; 4]>,
    keyboard_bottom: Option<WindowRect>,
) -> ([f64; 4], f64) {
    let insets = visual_insets(viewport, visual).map(|edge| edge / scale);
    let keyboard = keyboard_bottom
        .and_then(|rect| viewport.intersection(rect))
        .map_or(0.0, |area| area.height / scale);
    (insets, keyboard)
}

/// Clips a container's safe-area insets `[top, right, bottom, left]` to the
/// portion overlapping a child rectangle `rect` inside `container`, matching
/// UIKit's safe-area propagation and `clip_side_safe_area`.
///
/// Screens beside a sidebar or above a bottom tab bar receive only the edge
/// insets intersecting their own bounds. When `rect` is not yet measured
/// (`width <= 0` or `height <= 0`), unmeasured trailing edges fall back to the
/// container's safe insets rather than clipping to zero.
pub(crate) fn rect_safe_insets(rect: Rect, container: Size, safe: [f32; 4]) -> [f32; 4] {
    let [safe_top, safe_right, safe_bottom, safe_left] =
        safe.map(|v| if v.is_finite() { v.max(0.0) } else { 0.0 });
    let top = if rect.height > 0.0 {
        (safe_top - rect.y).max(0.0).min(rect.height)
    } else {
        (safe_top - rect.y).max(0.0)
    };
    let left = if rect.width > 0.0 {
        (safe_left - rect.x).max(0.0).min(rect.width)
    } else {
        (safe_left - rect.x).max(0.0)
    };
    let right = if container.width > 0.0 && rect.width > 0.0 {
        (rect.x + rect.width - (container.width - safe_right))
            .max(0.0)
            .min(rect.width)
    } else {
        safe_right
    };
    let bottom = if container.height > 0.0 && rect.height > 0.0 {
        (rect.y + rect.height - (container.height - safe_bottom))
            .max(0.0)
            .min(rect.height)
    } else {
        safe_bottom
    };
    [top, right, bottom, left]
}

/// Surface-relative reserved regions `(is_division, x, y, width, height)` in vp
/// computed from window-space display cutouts (`Occlusion`) and fold creases (`Division`).
pub(crate) fn window_reserved_regions(
    viewport: WindowRect,
    scale: f64,
    cutout: Option<[WindowRect; 4]>,
    creases: &[WindowRect],
) -> Vec<(bool, f64, f64, f64, f64)> {
    let mut out = Vec::new();
    if !(scale.is_finite() && scale > 0.0) {
        return out;
    }
    let mut push = |is_division: bool, rect: WindowRect| {
        if let Some(overlap) = viewport.intersection(rect) {
            let x = (overlap.x - viewport.x) / scale;
            let y = (overlap.y - viewport.y) / scale;
            let width = overlap.width / scale;
            let height = overlap.height / scale;
            if width > 0.0 && height > 0.0 {
                out.push((is_division, x, y, width, height));
            }
        }
    };
    if let Some(rects) = cutout {
        for rect in rects {
            push(false, rect);
        }
    }
    for &rect in creases {
        push(true, rect);
    }
    out
}

/// Projects a local point through the same matrix used for input picking.
pub(crate) fn page_point(m: &[f64; 16], point: (f32, f32)) -> Option<(f32, f32)> {
    let (x, y) = (point.0 as f64, point.1 as f64);
    let w = x * m[3] + y * m[7] + m[15];
    if !w.is_finite() || w <= 0.0 {
        return None;
    }
    let x = (x * m[0] + y * m[4] + m[12]) / w;
    let y = (point.0 as f64 * m[1] + point.1 as f64 * m[5] + m[13]) / w;
    (x.is_finite() && y.is_finite() && x.abs() <= f32::MAX as f64 && y.abs() <= f32::MAX as f64)
        .then_some((x as f32, y as f32))
}

/// Maps a surface point onto the local z=0 plane of a row-vector transform.
/// Inverting a 4D point with screen z=0 loses depth after perspective division.
pub(crate) fn local_point(matrix: &[f64; 16], point: (f32, f32)) -> Option<(f32, f32)> {
    let m = matrix;
    let (u, v) = (point.0 as f64, point.1 as f64);
    let (a, b, c) = (m[0] - u * m[3], m[4] - u * m[7], u * m[15] - m[12]);
    let (d, e, f) = (m[1] - v * m[3], m[5] - v * m[7], v * m[15] - m[13]);
    let determinant = a * e - b * d;
    if !determinant.is_finite()
        || determinant.abs() <= 1e-12 * (a * e).abs().max((b * d).abs()).max(1.0)
    {
        return None;
    }
    let (x, y) = ((c * e - b * f) / determinant, (a * f - c * d) / determinant);
    let w = x * m[3] + y * m[7] + m[15];
    (x.is_finite()
        && y.is_finite()
        && x.abs() <= f32::MAX as f64
        && y.abs() <= f32::MAX as f64
        && w.is_finite()
        && w > 0.0)
        .then_some((x as f32, y as f32))
}

/// Physical pixel rectangle in parent-local coordinates.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct PixelRect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: i32,
    pub(crate) height: i32,
}

/// Snaps a logical `vp` rectangle to physical pixels by rounding its four
/// parent-local edges (`left`, `top`, `right`, `bottom`) rather than rounding
/// origin and size independently. Shared edges between adjacent siblings or a
/// `1vp`-inset padding box therefore map to the exact same physical pixel on
/// fractional desktop densities (`1.25x`, `1.5x`, `1.75x`).
#[allow(dead_code)]
pub(crate) fn snap_rect(rect: Rect, scale: f32) -> PixelRect {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let x0 = if rect.x.is_finite() { rect.x } else { 0.0 };
    let y0 = if rect.y.is_finite() { rect.y } else { 0.0 };
    let w = if rect.width.is_finite() {
        rect.width.max(0.0)
    } else {
        0.0
    };
    let h = if rect.height.is_finite() {
        rect.height.max(0.0)
    } else {
        0.0
    };
    let left = (x0 * scale).round() as i32;
    let top = (y0 * scale).round() as i32;
    let right = ((x0 + w) * scale).round() as i32;
    let bottom = ((y0 + h) * scale).round() as i32;
    PixelRect {
        x: left,
        y: top,
        width: (right - left).max(0),
        height: (bottom - top).max(0),
    }
}

/// Clamps corner radii `[top_left, top_right, bottom_left, bottom_right]` in
/// `vp` so circular/pill radii (`>= min(width, height) / 2`, such as `999.0` or
/// `rounded_full()`'s `9999.0`) resolve to the pixel-snapped half-short-side
/// rather than reaching ArkUI unclamped.
#[allow(dead_code)]
pub(crate) fn clamp_border_radii(
    mut radii: [f32; 4],
    size: Size,
    snapped_px: Option<(i32, i32)>,
    scale: f32,
) -> [f32; 4] {
    for r in &mut radii {
        if !r.is_finite() || *r < 0.0 {
            *r = 0.0;
        }
    }
    if size.width > 0.0 && size.height > 0.0 {
        let scale = if scale.is_finite() && scale > 0.0 {
            scale
        } else {
            1.0
        };
        let short = size.width.min(size.height);
        let half = short * 0.5;
        let short_px = snapped_px
            .filter(|&(w, h)| w > 0 && h > 0)
            .map_or_else(|| (short * scale).round(), |(w, h)| w.min(h) as f32);
        let snapped_half = (short_px * 0.5) / scale;
        for r in &mut radii {
            if *r >= half - 1e-4 {
                *r = snapped_half;
            }
        }
    }
    radii
}

/// Snaps an `ImageView`'s fitted child rectangle into the owner's physical
/// pixel box `owner_px`, guaranteeing that any axis logically covering the
/// container (`[0..container]`) spans `[0..owner_px]` with zero `1px` edge
/// shortfall on fractional DPI.
#[allow(dead_code)]
pub(crate) fn snap_image_rect(
    fitted: Option<Rect>,
    container: Size,
    owner_px: (i32, i32),
    scale: f32,
) -> PixelRect {
    let owner_w = owner_px.0.max(0);
    let owner_h = owner_px.1.max(0);
    let Some(rect) = fitted else {
        return PixelRect {
            x: 0,
            y: 0,
            width: owner_w,
            height: owner_h,
        };
    };
    if !container.width.is_finite()
        || !container.height.is_finite()
        || container.width <= 0.0
        || container.height <= 0.0
        || !rect.width.is_finite()
        || !rect.height.is_finite()
        || rect.width <= 0.0
        || rect.height <= 0.0
    {
        return PixelRect::default();
    }
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let sx = if owner_w > 0 {
        owner_w as f32 / container.width
    } else {
        scale
    };
    let sy = if owner_h > 0 {
        owner_h as f32 / container.height
    } else {
        scale
    };
    let mut left = (rect.x * sx).round() as i32;
    let mut top = (rect.y * sy).round() as i32;
    let mut right = ((rect.x + rect.width) * sx).round() as i32;
    let mut bottom = ((rect.y + rect.height) * sy).round() as i32;
    if rect.x <= 1e-3 && left > 0 {
        left = 0;
    }
    if rect.y <= 1e-3 && top > 0 {
        top = 0;
    }
    if rect.x + rect.width >= container.width - 1e-3 && right < owner_w {
        right = owner_w;
    }
    if rect.y + rect.height >= container.height - 1e-3 && bottom < owner_h {
        bottom = owner_h;
    }
    PixelRect {
        x: left,
        y: top,
        width: (right - left).max(0),
        height: (bottom - top).max(0),
    }
}

/// Computes the fitted child rectangle (in vp) for an `Image` with the given
/// `ResizeMode` and `ObjectPosition`, returning `None` when natural or
/// container dimensions are unavailable.
#[allow(dead_code)]
pub(crate) fn image_fit(
    mode: nsh_core::ResizeMode,
    position: nsh_core::ObjectPosition,
    natural: Option<nsh_core::Size<nsh_core::Points>>,
    container: Size,
) -> Option<Rect> {
    if !container.width.is_finite()
        || !container.height.is_finite()
        || container.width <= 0.0
        || container.height <= 0.0
    {
        return None;
    }
    let natural = natural?;
    if !natural.width.0.is_finite()
        || !natural.height.0.is_finite()
        || natural.width.0 <= 0.0
        || natural.height.0 <= 0.0
    {
        return None;
    }
    let box_size = nsh_core::Size::new(
        nsh_core::Points(container.width),
        nsh_core::Points(container.height),
    );
    let bounds = mode.fit(natural, box_size, position);
    Some(Rect {
        x: bounds.origin.x.0,
        y: bounds.origin.y.0,
        width: bounds.size.width.0,
        height: bounds.size.height.0,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        PixelRect, Rect, Size, WindowRect, clamp_border_radii, full_window_matches, image_fit,
        local_point, page_point, rect_safe_insets, snap_image_rect, snap_rect, visual_insets,
        window_avoid_insets, window_reserved_regions, window_visual_avoid_areas,
    };

    fn rect(x: f64, y: f64, width: f64, height: f64) -> WindowRect {
        WindowRect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn visual_safe_areas_merge_status_cutout_and_navigation_without_double_padding() {
        let empty = WindowRect::default();
        let status = [rect(0.0, 0.0, 1080.0, 72.0), empty, empty, empty];
        let cutout = [rect(420.0, 12.0, 240.0, 78.0), empty, empty, empty];
        let navigation = [empty, empty, rect(400.0, 2352.0, 280.0, 16.0), empty];
        let pixels = visual_insets(rect(0.0, 0.0, 1080.0, 2400.0), [status, cutout, navigation]);
        assert_eq!(pixels, [90.0, 0.0, 48.0, 0.0]);
        // Pixel geometry is converted once using the surface's actual density.
        assert_eq!(pixels.map(|edge| edge / 3.0), [30.0, 0.0, 16.0, 0.0]);
    }

    #[test]
    fn embedded_or_already_inset_surfaces_consume_only_their_own_overlap() {
        let empty = WindowRect::default();
        let visual = [
            rect(420.0, 0.0, 240.0, 90.0),
            empty,
            rect(400.0, 2352.0, 280.0, 16.0),
            empty,
        ];
        assert_eq!(
            visual_insets(rect(0.0, 120.0, 1080.0, 2200.0), [visual]),
            [0.0; 4]
        );
        assert_eq!(
            visual_insets(rect(0.0, 40.0, 1080.0, 2340.0), [visual]),
            [50.0, 0.0, 28.0, 0.0]
        );
        assert_eq!(
            visual_insets(rect(0.0, 0.0, 300.0, 2400.0), [visual]),
            [0.0; 4]
        );
    }

    #[test]
    fn landscape_visual_areas_preserve_both_side_exclusions() {
        let empty = WindowRect::default();
        let system = [empty, empty, empty, rect(0.0, 0.0, 24.0, 1080.0)];
        let cutout = [empty, empty, empty, rect(0.0, 400.0, 60.0, 280.0)];
        let navigation = [empty, rect(2352.0, 400.0, 16.0, 280.0), empty, empty];
        assert_eq!(
            visual_insets(
                rect(24.0, 0.0, 2376.0, 1080.0),
                [system, cutout, navigation]
            ),
            [0.0, 48.0, 0.0, 36.0]
        );
    }

    #[test]
    fn visual_insets_do_not_accumulate_keyboard_height_or_empty_rectangles() {
        let empty = WindowRect::default();
        let viewport = rect(0.0, 0.0, 1080.0, 2400.0);
        let navigation = [empty, empty, rect(400.0, 2352.0, 280.0, 16.0), empty];
        assert_eq!(visual_insets(viewport, [navigation]), [0.0, 0.0, 48.0, 0.0]);
        assert_eq!(
            viewport
                .intersection(rect(0.0, 1600.0, 1080.0, 800.0))
                .unwrap()
                .height,
            800.0
        );
        assert_eq!(visual_insets(viewport, [[empty; 4]]), [0.0; 4]);
        assert!(
            viewport
                .intersection(rect(1080.0, 0.0, 40.0, 2400.0))
                .is_none()
        );
    }

    #[test]
    fn rotated_scaled_and_translated_plane() {
        let m = [
            0.0, 2.0, 0.0, 0.0, -3.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 120.0, 40.0, 0.0, 1.0,
        ];
        assert_eq!(local_point(&m, (60.0, 60.0)), Some((10.0, 20.0)));
    }

    #[test]
    fn projected_plane_round_trips_without_assuming_screen_depth() {
        // A rotated plane with perspective and an offset origin.
        let m = [
            0.8, 0.0, -0.6, 0.003, 0.0, 1.0, 0.0, 0.0, 0.6, 0.0, 0.8, -0.004, 33.0, 17.0, 8.0, 0.96,
        ];
        let (x, y) = (41.0, 29.0);
        let w = x * m[3] + y * m[7] + m[15];
        let p = (
            ((x * m[0] + y * m[4] + m[12]) / w) as f32,
            ((x * m[1] + y * m[5] + m[13]) / w) as f32,
        );
        assert_eq!(page_point(&m, (x as f32, y as f32)), Some(p));
        let actual = local_point(&m, p).unwrap();
        assert!((actual.0 - x as f32).abs() < 0.0001);
        assert!((actual.1 - y as f32).abs() < 0.0001);
    }

    #[test]
    fn page_coordinates_include_transform_scroll_and_pinning() {
        use nsh_core::{Matrix, TransformKind as K};
        let transform = Matrix::of(K::Scale, 2.0)
            .mul(&Matrix::of(K::TranslateX, 10.0))
            .mul(&Matrix::of(K::TranslateY, 7.0))
            .mul(&Matrix::of(K::TranslateY, -30.0))
            .mul(&Matrix::of(K::TranslateY, 100.0));
        assert_eq!(page_point(&transform.0, (4.0, 6.0)), Some((18.0, 89.0)));
        assert_eq!(page_point(&[f64::NAN; 16], (4.0, 6.0)), None);
    }

    #[test]
    fn singular_nonfinite_and_behind_camera_are_not_hit() {
        assert_eq!(local_point(&[0.0; 16], (1.0, 2.0)), None);
        assert_eq!(local_point(&[f64::NAN; 16], (1.0, 2.0)), None);
        let mut m = [0.0; 16];
        m[0] = 1.0;
        m[5] = 1.0;
        m[15] = -1.0;
        assert_eq!(local_point(&m, (1.0, 2.0)), None);
    }

    #[test]
    fn full_window_match_allows_subpixel_rounding_and_rejects_inset_slots() {
        assert!(full_window_matches((1260.0, 2720.0), (1260, 2720)));
        assert!(full_window_matches((1259.4, 2720.8), (1260, 2720)));
        assert!(!full_window_matches((1260.0, 2500.0), (1260, 2720)));
        assert!(!full_window_matches((1260.0, 2720.0), (0, 0)));
    }

    #[test]
    fn window_avoid_insets_scales_visual_edges_and_keyboard_overlap() {
        let empty = WindowRect::default();
        let status = [rect(0.0, 0.0, 1080.0, 90.0), empty, empty, empty];
        let nav = [empty, empty, rect(360.0, 2340.0, 360.0, 60.0), empty];
        let (safe, keyboard) = window_avoid_insets(
            rect(0.0, 0.0, 1080.0, 2400.0),
            3.0,
            [status, nav],
            Some(rect(0.0, 1800.0, 1080.0, 600.0)),
        );
        assert_eq!(safe, [30.0, 0.0, 20.0, 0.0]);
        assert_eq!(keyboard, 200.0);

        let (safe, keyboard) =
            window_avoid_insets(rect(0.0, 0.0, 1080.0, 2400.0), 3.0, [status, nav], None);
        assert_eq!(safe, [30.0, 0.0, 20.0, 0.0]);
        assert_eq!(keyboard, 0.0);
    }

    #[test]
    fn negative_viewport_origin_does_not_inflate_visual_safe_areas() {
        let empty = WindowRect::default();
        let status = [rect(0.0, 0.0, 1260.0, 123.0), empty, empty, empty];
        assert_eq!(
            visual_insets(rect(0.0, -411.0, 1260.0, 2506.0), [status]),
            [123.0, 0.0, 0.0, 0.0]
        );
        let left_cutout = [empty, empty, empty, rect(0.0, 0.0, 60.0, 1080.0)];
        assert_eq!(
            visual_insets(rect(-100.0, 0.0, 2400.0, 1080.0), [left_cutout]),
            [0.0, 0.0, 0.0, 60.0]
        );
    }

    #[test]
    fn image_fit_resolves_cover_contain_and_object_position_edges() {
        use nsh_core::{ObjectPosition, Points, ResizeMode, Size as CoreSize};
        let tall = Some(CoreSize::new(Points(100.0), Points(300.0)));
        let box_sq = Size::new(100.0, 100.0);

        // Cover: 100x300 in 100x100 -> 100x300; top anchors at y=0, bottom at y=-200, center at y=-100.
        let top = image_fit(
            ResizeMode::Cover,
            ObjectPosition::parse("center top").unwrap(),
            tall,
            box_sq,
        )
        .unwrap();
        assert_eq!(
            top,
            Rect {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 300.0
            }
        );

        let bottom = image_fit(
            ResizeMode::Cover,
            ObjectPosition::parse("center bottom").unwrap(),
            tall,
            box_sq,
        )
        .unwrap();
        assert_eq!(
            bottom,
            Rect {
                x: 0.0,
                y: -200.0,
                width: 100.0,
                height: 300.0
            }
        );

        let center = image_fit(ResizeMode::Cover, ObjectPosition::default(), tall, box_sq).unwrap();
        assert_eq!(
            center,
            Rect {
                x: 0.0,
                y: -100.0,
                width: 100.0,
                height: 300.0
            }
        );

        // Contain with right-edge length offset: 100x200 in 200x200 -> 100x200; right 10px -> x = 90.
        let contain = image_fit(
            ResizeMode::Contain,
            ObjectPosition::parse("right 10px top 0px").unwrap(),
            Some(CoreSize::new(Points(100.0), Points(200.0))),
            Size::new(200.0, 200.0),
        )
        .unwrap();
        assert_eq!(
            contain,
            Rect {
                x: 90.0,
                y: 0.0,
                width: 100.0,
                height: 200.0
            }
        );

        // Stretch fills container regardless of position.
        let stretch = image_fit(
            ResizeMode::Stretch,
            ObjectPosition::parse("right bottom").unwrap(),
            tall,
            box_sq,
        )
        .unwrap();
        assert_eq!(
            stretch,
            Rect {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 100.0
            }
        );

        // Unknown natural size or empty container yields None.
        assert_eq!(
            image_fit(ResizeMode::Cover, ObjectPosition::default(), None, box_sq),
            None
        );
        assert_eq!(
            image_fit(
                ResizeMode::Cover,
                ObjectPosition::default(),
                tall,
                Size::new(0.0, 100.0)
            ),
            None
        );
    }

    #[test]
    fn snap_rect_preserves_shared_edges_and_padding_insets_across_fractional_dpi() {
        for scale in [1.0_f32, 1.25, 1.5, 1.75, 2.0] {
            for outer in [22.0_f32, 26.0, 27.0, 28.0, 34.0, 36.0, 112.0, 163.33] {
                let parent = snap_rect(
                    Rect {
                        x: 0.0,
                        y: 0.0,
                        width: outer,
                        height: outer,
                    },
                    scale,
                );
                let half = outer * 0.5;
                let left_half = snap_rect(
                    Rect {
                        x: 0.0,
                        y: 0.0,
                        width: half,
                        height: outer,
                    },
                    scale,
                );
                let right_half = snap_rect(
                    Rect {
                        x: half,
                        y: 0.0,
                        width: half,
                        height: outer,
                    },
                    scale,
                );
                assert_eq!(left_half.x + left_half.width, right_half.x);
                assert_eq!(right_half.x + right_half.width, parent.width);

                // 1vp border padding box matches the snapped inner edge on both sides.
                let padded = snap_rect(
                    Rect {
                        x: 1.0,
                        y: 1.0,
                        width: outer - 2.0,
                        height: outer - 2.0,
                    },
                    scale,
                );
                let expected_right = ((outer - 1.0) * scale).round() as i32;
                assert_eq!(padded.x, (1.0 * scale).round() as i32);
                assert_eq!(padded.x + padded.width, expected_right);
            }
        }
    }

    #[test]
    fn snap_image_rect_covers_container_without_edge_gaps_across_aspect_ratios_and_dpi() {
        use nsh_core::{ObjectPosition, Points, ResizeMode, Size as CoreSize};

        let aspect_cases = [
            CoreSize::new(Points(400.0), Points(400.0)), // 1:1 square
            CoreSize::new(Points(1280.0), Points(720.0)), // 16:9 landscape
            CoreSize::new(Points(750.0), Points(1000.0)), // 3:4 portrait
            CoreSize::new(Points(205.0), Points(200.0)), // near-square 1.025:1
        ];
        for scale in [1.0_f32, 1.25, 1.5, 1.75, 2.0] {
            for origin_x in [0.0_f32, 0.35, 0.7] {
                for box_side in [22.0_f32, 26.0, 28.0, 34.0, 36.0, 112.0, 155.6] {
                    let owner = snap_rect(
                        Rect {
                            x: origin_x,
                            y: origin_x,
                            width: box_side,
                            height: box_side,
                        },
                        scale,
                    );
                    let container = Size::new(box_side, box_side);

                    // Pre-decode (fitted = None) matches owner pixel box 1:1.
                    assert_eq!(
                        snap_image_rect(None, container, (owner.width, owner.height), scale),
                        PixelRect {
                            x: 0,
                            y: 0,
                            width: owner.width,
                            height: owner.height,
                        }
                    );

                    for natural in aspect_cases {
                        let fitted = image_fit(
                            ResizeMode::Cover,
                            ObjectPosition::default(),
                            Some(natural),
                            container,
                        );
                        let px =
                            snap_image_rect(fitted, container, (owner.width, owner.height), scale);
                        assert!(
                            px.x <= 0 && px.x + px.width >= owner.width,
                            "cover width gap at scale={scale} box={box_side} origin={origin_x}: {px:?} vs owner {owner:?}"
                        );
                        assert!(
                            px.y <= 0 && px.y + px.height >= owner.height,
                            "cover height gap at scale={scale} box={box_side} origin={origin_x}: {px:?} vs owner {owner:?}"
                        );
                        if (natural.width.0 - natural.height.0).abs() < f32::EPSILON {
                            assert_eq!(
                                px,
                                PixelRect {
                                    x: 0,
                                    y: 0,
                                    width: owner.width,
                                    height: owner.height,
                                }
                            );
                        }
                    }

                    // Contain keeps letterboxed axis strictly inside [0..owner].
                    let contain = image_fit(
                        ResizeMode::Contain,
                        ObjectPosition::default(),
                        Some(CoreSize::new(Points(1280.0), Points(720.0))),
                        container,
                    );
                    let contain_px =
                        snap_image_rect(contain, container, (owner.width, owner.height), scale);
                    assert_eq!(contain_px.x, 0);
                    assert_eq!(contain_px.width, owner.width);
                    assert!(contain_px.y >= 0 && contain_px.y + contain_px.height <= owner.height);
                }
            }
        }
    }

    #[test]
    fn clamp_border_radii_clamps_pill_values_and_preserves_smaller_corners() {
        // Large pill values (`999.0`, `9999.0`) clamp to pixel-snapped half short side.
        assert_eq!(
            clamp_border_radii([9999.0; 4], Size::new(28.0, 28.0), Some((35, 35)), 1.25),
            [14.0; 4]
        );
        // 26vp at 1.25x snaps to 33px -> snapped_half = 16.5 / 1.25 = 13.2vp.
        assert_eq!(
            clamp_border_radii([999.0; 4], Size::new(26.0, 26.0), Some((33, 33)), 1.25),
            [13.2; 4]
        );
        // Rectangular pill clamps by the short axis (`32vp` -> `16vp`).
        assert_eq!(
            clamp_border_radii([9999.0; 4], Size::new(120.0, 32.0), Some((180, 48)), 1.5),
            [16.0; 4]
        );
        // Radii smaller than `half` stay untouched; negative / NaN sanitize to 0.
        assert_eq!(
            clamp_border_radii(
                [8.0, 12.0, -4.0, f32::NAN],
                Size::new(40.0, 40.0),
                Some((80, 80)),
                2.0,
            ),
            [8.0, 12.0, 0.0, 0.0]
        );
        // Unmeasured 0x0 frame keeps positive explicit radii until laid out.
        assert_eq!(
            clamp_border_radii([999.0; 4], Size::new(0.0, 0.0), None, 1.5),
            [999.0; 4]
        );
    }

    #[test]
    fn window_reserved_regions_clips_cutouts_and_fold_creases_to_surface_vp() {
        let viewport = WindowRect {
            x: 100.0,
            y: 50.0,
            width: 800.0,
            height: 1600.0,
        };
        let cutout = [
            WindowRect {
                x: 420.0,
                y: 0.0,
                width: 160.0,
                height: 90.0,
            },
            WindowRect::default(),
            WindowRect::default(),
            WindowRect::default(),
        ];
        let creases = [
            WindowRect {
                x: 0.0,
                y: 800.0,
                width: 1000.0,
                height: 40.0,
            },
            // Outside viewport: omitted.
            WindowRect {
                x: 0.0,
                y: 0.0,
                width: 80.0,
                height: 40.0,
            },
        ];
        let regions = window_reserved_regions(viewport, 2.0, Some(cutout), &creases);
        assert_eq!(
            regions,
            vec![
                // Cutout overlapped [420..580, 50..90] -> surface vp [160, 0, 80, 20].
                (false, 160.0, 0.0, 80.0, 20.0),
                // Fold crease overlapped [100..900, 800..840] -> surface vp [0, 375, 400, 20].
                (true, 0.0, 375.0, 400.0, 20.0),
            ]
        );
        assert!(window_reserved_regions(viewport, 0.0, Some(cutout), &creases).is_empty());
    }

    #[test]
    fn window_visual_avoid_areas_includes_cutout_even_when_visible_is_false() {
        let viewport = WindowRect {
            x: 0.0,
            y: 0.0,
            width: 1260.0,
            height: 2720.0,
        };
        let cutout_rect = WindowRect {
            x: 420.0,
            y: 28.0,
            width: 420.0,
            height: 76.0,
        };
        let hidden_system_bar = WindowRect {
            x: 0.0,
            y: 0.0,
            width: 1260.0,
            height: 120.0,
        };
        let nav_bar = WindowRect {
            x: 0.0,
            y: 2630.0,
            width: 1260.0,
            height: 90.0,
        };
        let visual = [
            // TYPE_SYSTEM hidden -> excluded
            (
                false,
                [
                    hidden_system_bar,
                    WindowRect::default(),
                    WindowRect::default(),
                    WindowRect::default(),
                ],
            ),
            // TYPE_CUTOUT reports visible=false on HarmonyOS -> must still be included
            (
                false,
                [
                    cutout_rect,
                    WindowRect::default(),
                    WindowRect::default(),
                    WindowRect::default(),
                ],
            ),
            // TYPE_NAVIGATION_INDICATOR visible -> included
            (
                true,
                [
                    WindowRect::default(),
                    WindowRect::default(),
                    nav_bar,
                    WindowRect::default(),
                ],
            ),
        ];
        let ([top, right, bottom, left], kb) =
            window_avoid_insets(viewport, 2.0, window_visual_avoid_areas(visual), None);
        assert_eq!([top, right, bottom, left], [52.0, 0.0, 45.0, 0.0]);
        assert_eq!(kb, 0.0);
        let regions = window_reserved_regions(viewport, 2.0, Some(visual[1].1), &[]);
        assert_eq!(regions, vec![(false, 210.0, 14.0, 210.0, 38.0)]);
    }

    #[test]
    fn rect_safe_insets_clips_screen_edges_for_tabs_split_views_and_modals() {
        let phone = Size::new(390.0, 844.0);
        let phone_safe = [52.0, 0.0, 28.0, 0.0];
        // Full-screen Screen keeps all overlapping edges.
        assert_eq!(
            rect_safe_insets(
                Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 390.0,
                    height: 844.0
                },
                phone,
                phone_safe,
            ),
            [52.0, 0.0, 28.0, 0.0]
        );
        // Screen above a 56vp bottom TabBar drops bottom safe area completely.
        assert_eq!(
            rect_safe_insets(
                Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 390.0,
                    height: 760.0
                },
                phone,
                phone_safe,
            ),
            [52.0, 0.0, 0.0, 0.0]
        );
        // Landscape split-view: left sidebar keeps left only, detail keeps right only.
        let tablet = Size::new(1024.0, 768.0);
        let tablet_safe = [32.0, 44.0, 24.0, 44.0];
        assert_eq!(
            rect_safe_insets(
                Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 300.0,
                    height: 768.0
                },
                tablet,
                tablet_safe,
            ),
            [32.0, 0.0, 24.0, 44.0]
        );
        assert_eq!(
            rect_safe_insets(
                Rect {
                    x: 300.0,
                    y: 0.0,
                    width: 724.0,
                    height: 768.0
                },
                tablet,
                tablet_safe,
            ),
            [32.0, 44.0, 24.0, 0.0]
        );
        // Partial bottom overlap retains exact remaining depth.
        assert_eq!(
            rect_safe_insets(
                Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 390.0,
                    height: 824.0
                },
                phone,
                phone_safe,
            ),
            [52.0, 0.0, 8.0, 0.0]
        );
        // Unmeasured 0x0 Screen preserves container trailing safe insets until laid out.
        assert_eq!(
            rect_safe_insets(Rect::default(), phone, phone_safe),
            [52.0, 0.0, 28.0, 0.0]
        );
    }
}
