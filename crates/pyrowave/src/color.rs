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

        for cx in 0..cw {
            let x0 = cx * 2;
            let p00 = x0 * 4;
            let p01 = p00 + 4;

            let (b00, g00, r00) = (
                i32::from(row0[p00]),
                i32::from(row0[p00 + 1]),
                i32::from(row0[p00 + 2]),
            );
            let (b01, g01, r01) = (
                i32::from(row0[p01]),
                i32::from(row0[p01 + 1]),
                i32::from(row0[p01 + 2]),
            );
            let (b10, g10, r10) = (
                i32::from(row1[p00]),
                i32::from(row1[p00 + 1]),
                i32::from(row1[p00 + 2]),
            );
            let (b11, g11, r11) = (
                i32::from(row1[p01]),
                i32::from(row1[p01 + 1]),
                i32::from(row1[p01 + 2]),
            );

            y_row0[x0] = rgb_to_y(r00, g00, b00);
            y_row0[x0 + 1] = rgb_to_y(r01, g01, b01);
            y_row1[x0] = rgb_to_y(r10, g10, b10);
            y_row1[x0 + 1] = rgb_to_y(r11, g11, b11);

            let r_avg = (r00 + r01 + r10 + r11 + 2) >> 2;
            let g_avg = (g00 + g01 + g10 + g11 + 2) >> 2;
            let b_avg = (b00 + b01 + b10 + b11 + 2) >> 2;

            u_row[cx] = rgb_to_cb(r_avg, g_avg, b_avg);
            v_row[cx] = rgb_to_cr(r_avg, g_avg, b_avg);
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

    for row in 0..height {
        let src = &bgra[row * stride..row * stride + width * 4];
        let dst = row * width;
        for x in 0..width {
            let p = x * 4;
            let b = i32::from(src[p]);
            let g = i32::from(src[p + 1]);
            let r = i32::from(src[p + 2]);
            y_out[dst + x] = rgb_to_y(r, g, b);
            u_out[dst + x] = rgb_to_cb(r, g, b);
            v_out[dst + x] = rgb_to_cr(r, g, b);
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
    let cw = width / 2;
    out_rgba.resize(width * height * 4, 255);

    for row in 0..height {
        let y_row = &y[row * width..(row + 1) * width];
        let u_row = &u[(row / 2) * cw..(row / 2 + 1) * cw];
        let v_row = &v[(row / 2) * cw..(row / 2 + 1) * cw];
        let dst_row = &mut out_rgba[row * width * 4..(row + 1) * width * 4];

        for x in 0..width {
            let yv = i32::from(y_row[x]);
            let cb = i32::from(u_row[x / 2]) - 128;
            let cr = i32::from(v_row[x / 2]) - 128;
            let (r, g, b) = ycbcr_to_rgb(yv, cb, cr);
            let p = x * 4;
            dst_row[p] = r;
            dst_row[p + 1] = g;
            dst_row[p + 2] = b;
            dst_row[p + 3] = 255;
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
    let total = width * height;
    out_rgba.resize(total * 4, 255);

    for i in 0..total {
        let yv = i32::from(y[i]);
        let cb = i32::from(u[i]) - 128;
        let cr = i32::from(v[i]) - 128;
        let (r, g, b) = ycbcr_to_rgb(yv, cb, cr);
        let p = i * 4;
        out_rgba[p] = r;
        out_rgba[p + 1] = g;
        out_rgba[p + 2] = b;
        out_rgba[p + 3] = 255;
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

#[inline]
fn ycbcr_to_rgb(y: i32, cb: i32, cr: i32) -> (u8, u8, u8) {
    // BT.709 full-range inverse (scale = 65536):
    // R = Y + 1.5748 * Cr
    // G = Y - 0.187324 * Cb - 0.468124 * Cr
    // B = Y + 1.8556 * Cb
    let r = y + ((103_206 * cr + 32_768) >> 16);
    let g = y - ((12_276 * cb + 30_679 * cr + 32_768) >> 16);
    let b = y + ((121_609 * cb + 32_768) >> 16);
    (
        r.clamp(0, 255) as u8,
        g.clamp(0, 255) as u8,
        b.clamp(0, 255) as u8,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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
