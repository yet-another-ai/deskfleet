//! Sized AV1 OBUs returned by the native RTP depacketizer.

use crate::Error;

pub(crate) fn next<'a>(bytes: &mut &'a [u8]) -> Result<(u8, &'a [u8]), Error> {
    let (&header, mut rest) = bytes.split_first().ok_or("missing OBU header")?;
    if header & 0x83 != 2 {
        return Err("invalid sized AV1 OBU".into());
    }
    if header & 4 != 0 {
        rest = rest.get(1..).ok_or("truncated AV1 OBU extension")?;
    }
    let mut length = 0u64;
    for shift in (0..56).step_by(7) {
        let (&byte, tail) = rest.split_first().ok_or("truncated AV1 OBU size")?;
        rest = tail;
        length |= u64::from(byte & 127) << shift;
        if byte & 128 == 0 {
            let length = usize::try_from(length).map_err(|_| "AV1 OBU size overflow")?;
            let (body, tail) = rest.split_at_checked(length).ok_or("truncated AV1 OBU")?;
            *bytes = tail;
            return Ok(((header >> 3) & 15, body));
        }
    }
    Err("invalid AV1 OBU size".into())
}

/// The RTP N bit alone only proves the presence of a sequence header.
/// Restrict early restart to a sequence and a complete shown KEY_FRAME.
pub(crate) fn is_refresh(mut bytes: &[u8]) -> bool {
    let mut sequence = false;
    let mut frame = false;
    while !bytes.is_empty() {
        // Leave layered streams and reduced still-picture headers on the
        // normal reorder path. Their frame header layout can differ.
        if bytes[0] & 4 != 0 {
            return false;
        }
        match next(&mut bytes) {
            Ok((1, [first, ..])) if !sequence && first & 8 == 0 => sequence = true,
            // show_existing_frame = 0, frame_type = KEY_FRAME, show_frame = 1
            Ok((6, [first, ..])) if sequence && !frame && first >> 4 == 1 => frame = true,
            Ok((2 | 5 | 15, _)) => {}
            _ => return false,
        }
    }
    frame
}
