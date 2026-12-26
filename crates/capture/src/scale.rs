//! Resize captured frames before they reach the encoder.

use crate::{CaptureError, Frame};

#[cfg(target_os = "windows")]
mod windows;

/// Keeps reusable platform scaling resources on the capture worker.
#[derive(Default)]
pub struct FrameScaler {
    #[cfg(target_os = "windows")]
    windows: Option<windows::GpuScaler>,
}

impl FrameScaler {
    /// Resize a frame to the requested dimensions, preserving its timestamp.
    /// macOS capture must request its output dimensions from ScreenCaptureKit.
    pub fn resize(&mut self, frame: Frame, width: u32, height: u32) -> Result<Frame, CaptureError> {
        if width == 0 || height == 0 || width > frame.width || height > frame.height {
            return Err(CaptureError::InvalidConfig(
                "scaled dimensions must be positive and no larger than the source",
            ));
        }
        if (width, height) == (frame.width, frame.height) {
            return Ok(frame);
        }
        #[cfg(target_os = "windows")]
        {
            if self
                .windows
                .as_ref()
                .is_none_or(|scaler| !scaler.matches(&frame, width, height))
            {
                self.windows = Some(windows::GpuScaler::new(&frame, width, height)?);
            }
            self.windows
                .as_ref()
                .expect("scaler was initialized")
                .resize(&frame)
        }
        #[cfg(target_os = "linux")]
        {
            let crate::surface::LinuxFrameStorage::Bgra(bgra) = frame.surface().linux_storage()
            else {
                return Err(CaptureError::Unsupported("CPU scaling a VA surface"));
            };
            let pixels = resize_bgra(bgra, frame.width, frame.height, frame.stride, width, height)?;
            Ok(Frame::new(
                width,
                height,
                width * 4,
                frame.pixel_format,
                frame.timestamp_ns,
                crate::NativeSurface {
                    inner: pixels.into(),
                },
            ))
        }
        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        {
            Err(CaptureError::Unsupported(
                "resize this platform's frames in the capture configuration",
            ))
        }
    }
}

/// Box filtering keeps thin text and high-frequency desktop details visible in
/// small previews made from system-memory BGRA frames.
#[cfg(any(target_os = "linux", test))]
fn resize_bgra(
    pixels: &[u8],
    source_width: u32,
    source_height: u32,
    stride: u32,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, CaptureError> {
    use rayon::prelude::*;

    // Box filtering visits every source pixel, even for a tiny preview.
    // Keep small frames serial and give each Rayon job enough rows to amortize scheduling.
    const MIN_SOURCE_PIXELS_PER_JOB: u64 = 64 * 1024;

    let source_row = source_width
        .checked_mul(4)
        .ok_or(CaptureError::InvalidConfig("source row is too large"))?;
    let length = usize::try_from(u64::from(stride) * u64::from(source_height))
        .map_err(|_| CaptureError::InvalidConfig("source frame is too large"))?;
    if stride < source_row || pixels.len() < length {
        return Err(CaptureError::InvalidConfig("invalid BGRA resize layout"));
    }
    let output_length = usize::try_from(u64::from(width) * u64::from(height) * 4)
        .map_err(|_| CaptureError::InvalidConfig("scaled frame is too large"))?;
    let mut output = vec![0; output_length];
    let row_bytes = width as usize * 4;
    let resize_row = move |(y, row): (usize, &mut [u8])| {
        let y = y as u64;
        let top = y * u64::from(source_height) / u64::from(height);
        let bottom = (y + 1) * u64::from(source_height) / u64::from(height);
        let mut left = 0;
        for (x, pixel) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let right = (x as u64 + 1) * u64::from(source_width) / u64::from(width);
            let mut sums = [0_u64; 4];
            for source_y in top..bottom {
                let base = source_y as usize * stride as usize;
                let colors = &pixels[base + left as usize * 4..base + right as usize * 4];
                for color in colors.as_chunks::<4>().0 {
                    for (sum, channel) in sums.iter_mut().zip(color) {
                        *sum += u64::from(*channel);
                    }
                }
            }
            let count = (bottom - top) * (right - left);
            for (channel, sum) in pixel.iter_mut().zip(sums) {
                *channel = (sum / count) as u8;
            }
            left = right;
        }
    };
    let source_pixels = u64::from(source_width) * u64::from(source_height);
    if source_pixels >= 4 * MIN_SOURCE_PIXELS_PER_JOB && height > 1 {
        let min_rows = (MIN_SOURCE_PIXELS_PER_JOB * u64::from(height)).div_ceil(source_pixels);
        output
            .par_chunks_mut(row_bytes)
            .enumerate()
            .with_min_len(min_rows as usize)
            .for_each(resize_row);
    } else {
        output
            .chunks_mut(row_bytes)
            .enumerate()
            .for_each(resize_row);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::resize_bgra;

    #[test]
    fn averages_pixels_without_including_row_padding() {
        let pixels = [
            0, 10, 20, 255, 100, 110, 120, 255, 255, 255, 255, 255, 20, 30, 40, 255, 120, 130, 140,
            255, 255, 255, 255, 255,
        ];
        assert_eq!(
            resize_bgra(&pixels, 2, 2, 12, 1, 1).unwrap(),
            [60, 70, 80, 255]
        );
    }

    #[test]
    fn retains_edges_when_source_dimensions_are_not_divisible() {
        let pixels = [0, 0, 0, 255, 90, 90, 90, 255, 150, 150, 150, 255];
        assert_eq!(
            resize_bgra(&pixels, 3, 1, 12, 2, 1).unwrap(),
            [0, 0, 0, 255, 120, 120, 120, 255]
        );
    }

    #[test]
    fn parallel_resize_matches_serial_strips_with_padding_and_fractional_edges() {
        let stride = 853 * 4 + 12;
        let pixels: Vec<_> = (0..stride * 489).map(|i| (i ^ (i >> 9)) as u8).collect();
        // The same box boundaries fall at each third of the frame. Each strip
        // is small enough for the serial path, while the full frame uses Rayon.
        let expected: Vec<_> = pixels
            .chunks_exact(stride as usize * 163)
            .flat_map(|strip| resize_bgra(strip, 853, 163, stride, 421, 80).unwrap())
            .collect();
        assert_eq!(
            resize_bgra(&pixels, 853, 489, stride, 421, 240).unwrap(),
            expected
        );
    }

    #[test]
    fn rejects_invalid_layouts() {
        for (pixels, stride, width, height) in
            [(&[0_u8; 15][..], 8, 1, 1), (&[0_u8; 16][..], 7, 1, 1)]
        {
            assert!(resize_bgra(pixels, 2, 2, stride, width, height).is_err());
        }
    }
}
