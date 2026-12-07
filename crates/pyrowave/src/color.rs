//! BT.709 full-range BGRA <-> planar YUV420 / YUV444 color conversion helpers.
//!
//! Uses integer fixed-point arithmetic with zero per-frame heap allocations so
//! encoding and decoding stay lightweight on the blocking media workers.

/// Convert packed 32-bit BGRA pixels into planar 8-bit YUV 4:2:0 (BT.709 full range).
///
/// Output buffers are resized as needed and reused across frames.
pub fn bgra_to_yuv420p(
    bgra: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    y_out: &mut Vec<u8>,
    u_out: &mut Vec<u8>,
    v_out: &mut Vec<u8>,
) {
    let cw = width / 2;
    let ch = height / 2;
    y_out.resize(width * height, 0);
    u_out.resize(cw * ch, 128);
    v_out.resize(cw * ch, 128);

    convert_bgra::<true>(bgra, width, height, stride, [y_out, u_out, v_out]);
}

fn convert_bgra<const SUBSAMPLED: bool>(
    bgra: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    planes: [&mut [u8]; 3],
) {
    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    if std::arch::is_x86_feature_detected!("avx2") {
        // SAFETY: AVX2 support was checked immediately above.
        #[allow(unsafe_code)]
        unsafe {
            return convert_bgra_avx2::<SUBSAMPLED>(bgra, width, height, stride, planes);
        }
    }
    if SUBSAMPLED {
        convert_bgra420(bgra, width, height, stride, planes);
    } else {
        convert_bgra444(bgra, width, height, stride, planes);
    }
}

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2")]
fn convert_bgra_avx2<const SUBSAMPLED: bool>(
    bgra: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    planes: [&mut [u8]; 3],
) {
    if SUBSAMPLED {
        convert_bgra420(bgra, width, height, stride, planes);
    } else {
        convert_bgra444(bgra, width, height, stride, planes);
    }
}

// Inline so the runtime-selected AVX2 entry point vectorizes these same loops.
#[inline(always)]
fn convert_bgra420(
    bgra: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    [y_out, u_out, v_out]: [&mut [u8]; 3],
) {
    let cw = width / 2;
    // BT.709 full-range 8-bit fixed-point (scale = 65536):
    // Y  =  0.2126*R + 0.7152*G + 0.0722*B
    // Cb = -0.114572*R - 0.385428*G + 0.500000*B + 128
    // Cr =  0.500000*R - 0.454153*G - 0.045847*B + 128
    for row in (0..height).step_by(2) {
        let row0 = &bgra[row * stride..row * stride + width * 4];
        let row1 = &bgra[(row + 1) * stride..(row + 1) * stride + width * 4];
        let (y_row0, y_row1) = y_out[row * width..(row + 2) * width].split_at_mut(width);
        let u_row = &mut u_out[(row / 2) * cw..(row / 2 + 1) * cw];
        let v_row = &mut v_out[(row / 2) * cw..(row / 2 + 1) * cw];

        // Separate luma and chroma loops let LLVM vectorize each plane.
        for (src, dest) in [(row0, y_row0), (row1, y_row1)] {
            for (&[b, g, r, _], y) in src.as_chunks::<4>().0.iter().zip(dest) {
                *y = rgb_to_y(r.into(), g.into(), b.into());
            }
        }
        for ((top, bottom), (u, v)) in row0
            .as_chunks::<8>()
            .0
            .iter()
            .zip(row1.as_chunks::<8>().0)
            .zip(u_row.iter_mut().zip(v_row))
        {
            let avg = |i: usize| {
                (i32::from(top[i])
                    + i32::from(top[i + 4])
                    + i32::from(bottom[i])
                    + i32::from(bottom[i + 4])
                    + 2)
                    >> 2
            };
            let (r, g, b) = (avg(2), avg(1), avg(0));
            *u = rgb_to_cb(r, g, b);
            *v = rgb_to_cr(r, g, b);
        }
    }
}

/// Convert packed 32-bit BGRA pixels into planar 8-bit YUV 4:4:4 (BT.709 full range).
pub fn bgra_to_yuv444p(
    bgra: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    y_out: &mut Vec<u8>,
    u_out: &mut Vec<u8>,
    v_out: &mut Vec<u8>,
) {
    let total = width * height;
    y_out.resize(total, 0);
    u_out.resize(total, 128);
    v_out.resize(total, 128);

    convert_bgra::<false>(bgra, width, height, stride, [y_out, u_out, v_out]);
}

#[inline(always)]
fn convert_bgra444(
    bgra: &[u8],
    width: usize,
    height: usize,
    stride: usize,
    [y_out, u_out, v_out]: [&mut [u8]; 3],
) {
    for row in 0..height {
        let src = &bgra[row * stride..row * stride + width * 4];
        let range = row * width..(row + 1) * width;
        let ys = &mut y_out[range.clone()];
        let us = &mut u_out[range.clone()];
        let vs = &mut v_out[range];
        for (x, &[b, g, r, _]) in src.as_chunks::<4>().0.iter().enumerate() {
            let (r, g, b) = (i32::from(r), i32::from(g), i32::from(b));
            ys[x] = rgb_to_y(r, g, b);
            us[x] = rgb_to_cb(r, g, b);
            vs[x] = rgb_to_cr(r, g, b);
        }
    }
}

/// Convert planar 8-bit YUV 4:2:0 (BT.709 full range) into packed 32-bit RGBA.
pub fn yuv420p_to_rgba(
    y: &[u8],
    u: &[u8],
    v: &[u8],
    width: usize,
    height: usize,
    out_rgba: &mut Vec<u8>,
) {
    yuv420p_to_pixels::<false>(y, u, v, width, height, out_rgba);
}

pub(crate) fn yuv420p_to_pixels<const BGRA: bool>(
    y: &[u8],
    u: &[u8],
    v: &[u8],
    width: usize,
    height: usize,
    pixels: &mut Vec<u8>,
) {
    let cw = width / 2;
    pixels.resize(width * height * 4, 255);

    for row in 0..height {
        let y_row = &y[row * width..(row + 1) * width];
        let u_row = &u[(row / 2) * cw..(row / 2 + 1) * cw];
        let v_row = &v[(row / 2) * cw..(row / 2 + 1) * cw];
        let dst_row = &mut pixels[row * width * 4..(row + 1) * width * 4];
        // Each pair of luma samples shares the same Cb and Cr corrections.
        let (y_pairs, _) = y_row.as_chunks::<2>();
        let (dst_pairs, _) = dst_row.as_chunks_mut::<8>();
        for x in 0..cw {
            let delta = chroma_offsets(u_row[x], v_row[x]);
            let [y0, y1] = y_pairs[x];
            dst_pairs[x][..4].copy_from_slice(&pixel::<BGRA>(y0, delta));
            dst_pairs[x][4..].copy_from_slice(&pixel::<BGRA>(y1, delta));
        }
    }
}

/// Convert planar 8-bit YUV 4:4:4 (BT.709 full range) into packed 32-bit RGBA.
pub fn yuv444p_to_rgba(
    y: &[u8],
    u: &[u8],
    v: &[u8],
    width: usize,
    height: usize,
    out_rgba: &mut Vec<u8>,
) {
    yuv444p_to_pixels::<false>(y, u, v, width, height, out_rgba);
}

pub(crate) fn yuv444p_to_pixels<const BGRA: bool>(
    y: &[u8],
    u: &[u8],
    v: &[u8],
    width: usize,
    height: usize,
    pixels: &mut Vec<u8>,
) {
    let total = width * height;
    pixels.resize(total * 4, 255);

    for i in 0..total {
        pixels[i * 4..i * 4 + 4].copy_from_slice(&pixel::<BGRA>(y[i], chroma_offsets(u[i], v[i])));
    }
}

#[inline]
fn rgb_to_y(r: i32, g: i32, b: i32) -> u8 {
    let val = (13_933 * r + 46_871 * g + 4_732 * b + 32_768) >> 16;
    val.clamp(0, 255) as u8
}

#[inline]
fn rgb_to_cb(r: i32, g: i32, b: i32) -> u8 {
    let val = ((-7_509 * r - 25_259 * g + 32_768 * b + 32_768) >> 16) + 128;
    val.clamp(0, 255) as u8
}

#[inline]
fn rgb_to_cr(r: i32, g: i32, b: i32) -> u8 {
    let val = ((32_768 * r - 29_763 * g - 3_005 * b + 32_768) >> 16) + 128;
    val.clamp(0, 255) as u8
}

// BT.709 full-range inverse, with 16 fractional bits. Each rounded
// correction is in -238..=238, so adding an 8-bit luma fits in i16.
#[inline]
fn chroma_offsets(cb: u8, cr: u8) -> [i16; 3] {
    let cb = i32::from(cb) - 128;
    let cr = i32::from(cr) - 128;
    [
        ((103_206 * cr + 32_768) >> 16) as i16,
        (-((12_276 * cb + 30_679 * cr + 32_768) >> 16)) as i16,
        ((121_609 * cb + 32_768) >> 16) as i16,
    ]
}

#[inline]
fn pixel<const BGRA: bool>(y: u8, [dr, dg, db]: [i16; 3]) -> [u8; 4] {
    let y = i16::from(y);
    let r = (y + dr).clamp(0, 255) as u8;
    let g = (y + dg).clamp(0, 255) as u8;
    let b = (y + db).clamp(0, 255) as u8;
    if BGRA { [b, g, r, 255] } else { [r, g, b, 255] }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bgra420_averages_each_chroma_block_and_skips_row_padding() {
        let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());
        let bgra = [
            [0, 0, 255, 255],
            [0, 255, 0, 255],
            [255, 0, 0, 255],
            [255; 4],
            [9; 4],
            [0; 4],
            [5, 4, 3, 255],
            [199, 44, 24, 255],
            [32, 16, 8, 255],
            [9; 4],
        ];
        bgra_to_yuv420p(bgra.as_flattened(), 4, 2, 20, &mut y, &mut u, &mut v);
        assert_eq!(y, [54, 182, 18, 255, 0, 4, 51, 15]);
        assert_eq!(u, [96, 182]);
        assert_eq!(v, [131, 120]);
    }

    #[test]
    fn bgra444_preserves_each_chroma_sample_and_skips_row_padding() {
        let bgra = [
            [0, 0, 255, 255],
            [0, 255, 0, 255],
            [255, 0, 0, 255],
            [9; 4],
            [0; 4],
            [255; 4],
            [238, 85, 11, 255],
            [9; 4],
        ];
        let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());
        bgra_to_yuv444p(bgra.as_flattened(), 3, 2, 16, &mut y, &mut u, &mut v);
        assert_eq!(y, [54, 182, 18, 0, 255, 80]);
        assert_eq!(u, [99, 30, 255, 128, 128, 213]);
        assert_eq!(v, [255, 12, 116, 128, 128, 84]);
    }

    #[test]
    fn yuv420_chroma_is_shared_across_luma_pairs_and_rows() {
        let mut rgba = Vec::new();
        yuv420p_to_rgba(
            &[0, 255, 91, 243, 28, 108, 200, 17],
            &[255, 145],
            &[0, 178],
            4,
            2,
            &mut rgba,
        );
        assert_eq!(
            rgba.as_chunks::<4>().0,
            [
                [0, 36, 236, 255],
                [53, 255, 255, 255],
                [170, 64, 123, 255],
                [255, 216, 255, 255],
                [0, 64, 255, 255],
                [0, 144, 255, 255],
                [255, 173, 232, 255],
                [96, 0, 49, 255],
            ]
        );
    }

    #[test]
    fn bt709_roundtrip_preserves_primaries_within_rounding() {
        let colors = [
            (255u8, 0u8, 0u8),
            (0, 255, 0),
            (0, 0, 255),
            (255, 255, 255),
            (0, 0, 0),
            (64, 160, 220),
        ];
        for (r, g, b) in colors {
            let bgra = [b, g, r, 255].repeat(4); // 2x2
            let (mut y, mut u, mut v) = (Vec::new(), Vec::new(), Vec::new());
            bgra_to_yuv420p(&bgra, 2, 2, 8, &mut y, &mut u, &mut v);
            let mut rgba = Vec::new();
            yuv420p_to_rgba(&y, &u, &v, 2, 2, &mut rgba);
            assert!(
                rgba[0].abs_diff(r) <= 2,
                "R mismatch for ({r},{g},{b}): {}",
                rgba[0]
            );
            assert!(
                rgba[1].abs_diff(g) <= 2,
                "G mismatch for ({r},{g},{b}): {}",
                rgba[1]
            );
            assert!(
                rgba[2].abs_diff(b) <= 2,
                "B mismatch for ({r},{g},{b}): {}",
                rgba[2]
            );
            assert_eq!(rgba[3], 255);
        }
    }
}
