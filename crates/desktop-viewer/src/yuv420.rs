//! System-memory decoder output. Upload the visible planes before returning
//! the codec buffer. Color conversion happens in the final presentation draw.

use std::time::Instant;

use crate::{Error, Frame, FramePixels, GpuTarget, yuv_pipeline::YuvPlanes};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Chroma {
    I420,
    Nv12,
    Nv21,
}

#[derive(Clone, Copy)]
pub(crate) struct Layout {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) stride: usize,
    pub(crate) slice_height: usize,
    pub(crate) crop_left: usize,
    pub(crate) crop_top: usize,
    pub(crate) chroma: Chroma,
    pub(crate) bt709: bool,
    pub(crate) full_range: bool,
}

struct Planes<'a> {
    layout: Layout,
    y: &'a [u8],
    u: &'a [u8],
    v: &'a [u8],
    uv_stride: usize,
}

impl Layout {
    pub(crate) fn frame(self, data: &[u8], target: Option<&GpuTarget>) -> Result<Frame, Error> {
        let planes = self.planes(data)?;
        let pixels = target
            .and_then(|gpu| planes.upload(gpu))
            .unwrap_or_else(|| planes.packed());
        Ok(Frame {
            width: self.width,
            height: self.height,
            pixels,
            ready_at: Instant::now(),
        })
    }

    fn planes(mut self, data: &[u8]) -> Result<Planes<'_>, Error> {
        let width = self.width as usize;
        let height = self.height as usize;
        if width == 0
            || height == 0
            || width
                .checked_mul(height)
                .and_then(|n| n.checked_mul(4))
                .is_none_or(|n| n > isize::MAX as usize)
        {
            return Err("invalid YUV frame dimensions".into());
        }
        let right = self
            .crop_left
            .checked_add(width)
            .ok_or("invalid YUV crop")?;
        let bottom = self
            .crop_top
            .checked_add(height)
            .ok_or("invalid YUV crop")?;
        self.stride = self.stride.max(right);
        self.slice_height = self.slice_height.max(bottom);
        let y_bytes = self
            .stride
            .checked_mul(self.slice_height)
            .ok_or("invalid YUV stride")?;
        let (y, chroma) = data
            .split_at_checked(y_bytes)
            .ok_or("truncated luma plane")?;
        let (uv_stride, u, v) = match self.chroma {
            Chroma::I420 => {
                let uv_stride = self.stride.div_ceil(2);
                let u_bytes = uv_stride * self.slice_height.div_ceil(2);
                let (u, v) = chroma
                    .split_at_checked(u_bytes)
                    .ok_or("truncated U plane")?;
                (uv_stride, u, v)
            }
            Chroma::Nv12 | Chroma::Nv21 => {
                if self.stride / 2 < right.div_ceil(2) {
                    return Err("invalid interleaved chroma stride".into());
                }
                (self.stride, chroma, chroma)
            }
        };
        if v.len() < uv_stride * bottom.div_ceil(2) {
            return Err("truncated chroma plane".into());
        }
        Ok(Planes {
            layout: self,
            y,
            u,
            v,
            uv_stride,
        })
    }

    // Fixed-point coefficients shared by the shader parameters and fallback.
    // Unspecified SDR metadata follows the platform decoders' BT.601 default.
    fn coefficients(self) -> [i32; 5] {
        match (self.bt709, self.full_range) {
            (true, false) => [298, 459, 55, 136, 541],
            (false, false) => [298, 409, 100, 208, 516],
            (true, true) => [256, 403, 48, 120, 475],
            (false, true) => [256, 359, 88, 183, 454],
        }
    }
}

impl Planes<'_> {
    fn upload(&self, gpu: &GpuTarget) -> Option<FramePixels> {
        let layout = self.layout;
        let (width, height) = (layout.width, layout.height);
        let max = gpu.device.limits().max_texture_dimension_2d;
        // Odd crop origins or dimensions need a different chroma sampling grid.
        // Keep the exact addressing of the scalar path for those rare layouts.
        if width > max
            || height > max
            || !width.is_multiple_of(2)
            || !height.is_multiple_of(2)
            || !layout.crop_left.is_multiple_of(2)
            || !layout.crop_top.is_multiple_of(2)
            || (layout.chroma != Chroma::I420 && !self.uv_stride.is_multiple_of(2))
        {
            return None;
        }
        let pitch = u32::try_from(layout.stride).ok()?;
        let uv_pitch = u32::try_from(self.uv_stride).ok()?;
        let oom = gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let internal = gpu.device.push_error_scope(wgpu::ErrorFilter::Internal);
        let validation = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let upload = |format, width, height, bytes: &[u8], stride| {
            let size = wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            };
            let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("Decoded YUV plane"),
                size,
                dimension: wgpu::TextureDimension::D2,
                format,
                mip_level_count: 1,
                sample_count: 1,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });
            gpu.queue.write_texture(
                texture.as_image_copy(),
                bytes,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(stride),
                    rows_per_image: None,
                },
                size,
            );
            texture
        };
        let y_start = layout.crop_top * layout.stride + layout.crop_left;
        let y = upload(
            wgpu::TextureFormat::R8Unorm,
            width,
            height,
            &self.y[y_start..],
            pitch,
        );
        let row = (layout.crop_top / 2) * self.uv_stride;
        let [u, v] = if layout.chroma == Chroma::I420 {
            let start = row + layout.crop_left / 2;
            [self.u, self.v].map(|bytes| {
                upload(
                    wgpu::TextureFormat::R8Unorm,
                    width / 2,
                    height / 2,
                    &bytes[start..],
                    uv_pitch,
                )
            })
        } else {
            let bytes = &self.u[row + layout.crop_left..];
            let uv = upload(
                wgpu::TextureFormat::Rg8Unorm,
                width / 2,
                height / 2,
                bytes,
                uv_pitch,
            );
            [uv.clone(), uv]
        };
        // Flush the staging writes even when the renderer is paused and this
        // candidate gets evicted before any draw can submit them.
        gpu.queue.submit([]);
        for scope in [validation, internal, oom] {
            if let Some(error) = pollster::block_on(scope.pop()) {
                tracing::warn!(%error, "YUV upload failed, using packed pixels");
                return None;
            }
        }

        let [scale, r, gu, gv, b] = layout.coefficients().map(|value| value as f32 / 256.);
        let conversion = [
            scale,
            if layout.full_range { 0. } else { 16. / 255. },
            if layout.chroma != Chroma::I420 {
                1.
            } else {
                0.
            },
            if layout.chroma == Chroma::Nv21 {
                1.
            } else {
                0.
            },
            r,
            gu,
            gv,
            b,
        ];
        Some(FramePixels::Wgpu {
            device: gpu.device.clone(),
            planes: Box::new(YuvPlanes {
                textures: [y, u, v],
                conversion,
            }),
        })
    }

    fn packed(&self) -> FramePixels {
        let layout = self.layout;
        let [scale, red, green_u, green_v, blue] = layout.coefficients();
        let black = if layout.full_range { 0 } else { 16 };
        let (width, height) = (layout.width as usize, layout.height as usize);
        let mut pixels = Vec::with_capacity(width * height * 4);
        for y in layout.crop_top..layout.crop_top + height {
            let cy = y / 2 * self.uv_stride;
            for x in layout.crop_left..layout.crop_left + width {
                let luma = scale * (i32::from(self.y[y * layout.stride + x]) - black);
                let (u, v) = match layout.chroma {
                    Chroma::I420 => (self.u[cy + x / 2], self.v[cy + x / 2]),
                    Chroma::Nv12 => (self.u[cy + (x & !1)], self.v[cy + (x | 1)]),
                    Chroma::Nv21 => (self.u[cy + (x | 1)], self.v[cy + (x & !1)]),
                };
                let (u, v) = (i32::from(u) - 128, i32::from(v) - 128);
                let [r, g, b] = [red * v, -green_u * u - green_v * v, blue * u]
                    .map(|delta| ((luma + delta + 128) >> 8).clamp(0, 255) as u8);
                #[cfg(any(target_os = "android", target_env = "ohos"))]
                pixels.extend_from_slice(&[r, g, b, 255]);
                #[cfg(not(any(target_os = "android", target_env = "ohos")))]
                pixels.extend_from_slice(&[b, g, r, 255]);
            }
        }
        #[cfg(any(target_os = "android", target_env = "ohos"))]
        return FramePixels::Rgba(pixels);
        #[cfg(not(any(target_os = "android", target_env = "ohos")))]
        return FramePixels::Bgra(pixels);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout(chroma: Chroma) -> Layout {
        Layout {
            width: 2,
            height: 2,
            stride: 2,
            slice_height: 2,
            crop_left: 0,
            crop_top: 0,
            chroma,
            bt709: true,
            full_range: false,
        }
    }

    #[test]
    fn limited_range_black_and_white() {
        let frame = layout(Chroma::Nv12)
            .frame(&[16, 235, 16, 235, 128, 128], None)
            .unwrap();
        #[cfg(any(target_os = "android", target_env = "ohos"))]
        let FramePixels::Rgba(bytes) = frame.pixels else {
            panic!("expected packed pixels")
        };
        #[cfg(not(any(target_os = "android", target_env = "ohos")))]
        let FramePixels::Bgra(bytes) = frame.pixels else {
            panic!("expected packed pixels")
        };
        assert_eq!(
            bytes,
            [
                0, 0, 0, 255, 255, 255, 255, 255, 0, 0, 0, 255, 255, 255, 255, 255
            ]
        );
    }

    #[test]
    fn invalid_crops_and_truncated_planes_fail_before_upload() {
        for chroma in [Chroma::I420, Chroma::Nv12, Chroma::Nv21] {
            let mut layout = layout(chroma);
            assert!(layout.frame(&[0; 5], None).is_err());
            layout.crop_left = usize::MAX;
            assert!(layout.frame(&[0; 6], None).is_err());
            layout.crop_left = 0;
            layout.slice_height = usize::MAX;
            assert!(layout.frame(&[0; 6], None).is_err());
        }
    }
}
