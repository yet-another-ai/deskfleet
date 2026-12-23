//! Converts `zwlr_screencopy_v1` SHM frames to packed BGRA8 with orientation correction (zero `unsafe`).

use wayland_client::protocol::{wl_output::Transform, wl_shm};

use crate::{Error, Result};

fn invert_transform(transform: Transform) -> Transform {
    match transform {
        Transform::Normal => Transform::Flipped180,
        Transform::_90 => Transform::Flipped270,
        Transform::_180 => Transform::Flipped,
        Transform::_270 => Transform::Flipped90,
        Transform::Flipped => Transform::_180,
        Transform::Flipped90 => Transform::_270,
        Transform::Flipped180 => Transform::Normal,
        Transform::Flipped270 => Transform::_90,
        other => other,
    }
}

#[allow(clippy::cast_possible_wrap, clippy::cast_sign_loss)]
pub(crate) fn decode_shm_to_bgra(
    raw: &[u8],
    format: wl_shm::Format,
    width: u32,
    height: u32,
    stride: u32,
    y_invert: bool,
    transform: Transform,
) -> Result<(Vec<u8>, u32, u32)> {
    let row_bytes = width
        .checked_mul(4)
        .ok_or_else(|| Error::Unavailable("wlr-screencopy row overflows".into()))?
        as usize;
    let stride = stride as usize;
    if stride < row_bytes {
        return Err(Error::Unavailable(
            "wlr-screencopy stride is narrower than row width".into(),
        ));
    }
    let required = stride
        .checked_mul(height as usize)
        .ok_or_else(|| Error::Unavailable("wlr-screencopy buffer overflows".into()))?;
    if raw.len() < required {
        return Err(Error::Unavailable(
            "wlr-screencopy buffer is shorter than expected".into(),
        ));
    }
    let (swap, opaque) = match format {
        wl_shm::Format::Argb8888 => (false, false),
        wl_shm::Format::Xrgb8888 => (false, true),
        wl_shm::Format::Abgr8888 => (true, false),
        wl_shm::Format::Xbgr8888 => (true, true),
        other => {
            return Err(Error::Unavailable(format!(
                "unsupported wlr-screencopy shm format {other:?}"
            )));
        }
    };

    let effective = if y_invert {
        invert_transform(transform)
    } else {
        transform
    };
    let turned = matches!(
        effective,
        Transform::_90 | Transform::_270 | Transform::Flipped90 | Transform::Flipped270
    );
    let (out_width, out_height) = if turned {
        (height, width)
    } else {
        (width, height)
    };
    let mut out = vec![0u8; out_width as usize * out_height as usize * 4];
    let (last_x, last_y) = (width as i32 - 1, height as i32 - 1);

    for y in 0..out_height as i32 {
        for x in 0..out_width as i32 {
            let (src_x, src_y) = match effective {
                Transform::_90 => (y, last_y - x),
                Transform::_180 => (last_x - x, last_y - y),
                Transform::_270 => (last_x - y, x),
                Transform::Flipped => (last_x - x, y),
                Transform::Flipped90 => (y, x),
                Transform::Flipped180 => (x, last_y - y),
                Transform::Flipped270 => (last_x - y, last_y - x),
                _ => (x, y),
            };
            let from = src_y as usize * stride + src_x as usize * 4;
            let to = (y as usize * out_width as usize + x as usize) * 4;
            let pixel = &raw[from..from + 4];
            let alpha = if opaque { 255 } else { pixel[3] };
            let bytes = if swap {
                [pixel[2], pixel[1], pixel[0], alpha]
            } else {
                [pixel[0], pixel[1], pixel[2], alpha]
            };
            out[to..to + 4].copy_from_slice(&bytes);
        }
    }
    Ok((out, out_width, out_height))
}
