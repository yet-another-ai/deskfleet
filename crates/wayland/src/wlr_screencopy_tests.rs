use super::*;
use crate::wlr_pixel::decode_shm_to_bgra;

fn padded_pixels(width: u32, height: u32, stride_extra: usize) -> (Vec<u8>, u32) {
    let stride = width as usize * 4 + stride_extra;
    let mut raw = vec![0xEE; stride * height as usize];
    for y in 0..height {
        for x in 0..width {
            let index = u8::try_from(y * width + x + 1).unwrap();
            let offset = y as usize * stride + x as usize * 4;
            raw[offset..offset + 4].copy_from_slice(&[index, index + 10, index + 20, index + 30]);
        }
    }
    (raw, u32::try_from(stride).unwrap())
}

#[test]
fn decodes_all_supported_shm_formats_to_bgra_with_stride_padding() {
    let (raw, stride) = padded_pixels(2, 1, 8);
    let (argb, w, h) = decode_shm_to_bgra(
        &raw,
        wl_shm::Format::Argb8888,
        2,
        1,
        stride,
        false,
        Transform::Normal,
    )
    .unwrap();
    assert_eq!((w, h), (2, 1));
    assert_eq!(&argb[0..4], &[1, 11, 21, 31]);
    assert_eq!(&argb[4..8], &[2, 12, 22, 32]);

    let (xrgb, _, _) = decode_shm_to_bgra(
        &raw,
        wl_shm::Format::Xrgb8888,
        2,
        1,
        stride,
        false,
        Transform::Normal,
    )
    .unwrap();
    assert_eq!(&xrgb[0..4], &[1, 11, 21, 255]);

    let (abgr, _, _) = decode_shm_to_bgra(
        &raw,
        wl_shm::Format::Abgr8888,
        2,
        1,
        stride,
        false,
        Transform::Normal,
    )
    .unwrap();
    assert_eq!(&abgr[0..4], &[21, 11, 1, 31]);

    let (xbgr, _, _) = decode_shm_to_bgra(
        &raw,
        wl_shm::Format::Xbgr8888,
        2,
        1,
        stride,
        false,
        Transform::Normal,
    )
    .unwrap();
    assert_eq!(&xbgr[0..4], &[21, 11, 1, 255]);
}

#[test]
fn decodes_y_invert_and_all_transforms() {
    let (raw, stride) = padded_pixels(3, 2, 0);
    let (inverted, w, h) = decode_shm_to_bgra(
        &raw,
        wl_shm::Format::Argb8888,
        3,
        2,
        stride,
        true,
        Transform::Normal,
    )
    .unwrap();
    assert_eq!((w, h), (3, 2));
    assert_eq!(inverted[0], 4);
    assert_eq!(inverted[3 * 4], 1);

    let (rotated, w, h) = decode_shm_to_bgra(
        &raw,
        wl_shm::Format::Argb8888,
        3,
        2,
        stride,
        false,
        Transform::_90,
    )
    .unwrap();
    assert_eq!((w, h), (2, 3));
    assert_eq!(rotated[0], 4);
    assert_eq!(rotated[4], 1);

    for transform in [
        Transform::Normal,
        Transform::_90,
        Transform::_180,
        Transform::_270,
        Transform::Flipped,
        Transform::Flipped90,
        Transform::Flipped180,
        Transform::Flipped270,
    ] {
        let (out, w, h) = decode_shm_to_bgra(
            &raw,
            wl_shm::Format::Argb8888,
            3,
            2,
            stride,
            false,
            transform,
        )
        .unwrap();
        let turned = matches!(
            transform,
            Transform::_90 | Transform::_270 | Transform::Flipped90 | Transform::Flipped270
        );
        assert_eq!((w, h), if turned { (2, 3) } else { (3, 2) });
        let mut values: Vec<u8> = out
            .as_chunks::<4>()
            .0
            .iter()
            .map(|pixel| pixel[0])
            .collect();
        values.sort_unstable();
        assert_eq!(values, vec![1, 2, 3, 4, 5, 6]);
    }
}

#[test]
fn matches_outputs_by_name_and_one_pixel_tolerance() {
    let outputs = [
        OutputGeometry {
            name: Some("DP-3".into()),
            position: (0, 0),
            size: (1000, 1600),
        },
        OutputGeometry {
            name: Some("DP-1".into()),
            position: (1000, 0),
            size: (3792, 1600),
        },
    ];
    let by_pos = Source {
        id: 1,
        display_number: 1,
        name: None,
        width: 3793,
        height: 1600,
        node_id: 0,
        pipewire_serial: None,
        mapping_id: None,
        position: Some((1000, 0)),
    };
    assert_eq!(match_output(&by_pos, &outputs), Some(1));
    let by_name = Source {
        mapping_id: Some("DP-3".into()),
        position: None,
        ..by_pos
    };
    assert_eq!(match_output(&by_name, &outputs), Some(0));
}
