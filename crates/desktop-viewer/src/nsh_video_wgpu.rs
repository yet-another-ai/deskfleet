//! Linux GPUI's sprite pipeline can sample a render target written on its device.

use gpui::{Bounds, DevicePixels, Pixels, Window, size};
use gpui_wgpu::{WgpuContext, WgpuDynamicTexture};

use crate::{Error, GpuTarget, session::Frames, yuv_pipeline::YuvPipeline};

pub(super) struct Renderer {
    context: WgpuContext,
    pipeline: YuvPipeline,
    image: Option<((u32, u32), WgpuDynamicTexture)>,
}

impl Renderer {
    /// GPUI can replace its device after device loss. Register the new device
    /// with the decode worker and release views owned by the old renderer.
    pub(super) fn sync(
        renderer: &mut Option<Self>,
        frames: &Frames,
        _window: &mut Window,
    ) -> Result<(), Error> {
        let context = gpui_wgpu::wgpu_context().filter(|ctx| !ctx.device_lost());
        match (renderer.as_ref(), context) {
            (Some(old), Some(new)) if old.context.device == new.device => {}
            (_, Some(context)) => {
                frames.set_gpu_target(Some(GpuTarget::new(
                    (*context.device).clone(),
                    (*context.queue).clone(),
                )));
                *renderer = Some(Self {
                    pipeline: YuvPipeline::new(&context.device, context.color_texture_format()),
                    context,
                    image: None,
                });
            }
            (Some(_), None) => {
                frames.set_gpu_target(None);
                *renderer = None;
            }
            (None, None) => {}
        }
        Ok(())
    }

    pub(super) fn matches(&self, device: &wgpu::Device) -> bool {
        self.context.device.as_ref() == device
    }

    pub(super) fn update(
        &mut self,
        planes: &[wgpu::Texture; 3],
        dimensions: (u32, u32),
        window: &mut Window,
    ) -> Result<(), Error> {
        let (width, height) = dimensions;
        if self
            .image
            .as_ref()
            .is_none_or(|(old, _)| *old != dimensions)
        {
            let texture = self.context.create_dynamic_texture(size(
                DevicePixels(width.try_into()?),
                DevicePixels(height.try_into()?),
            ))?;
            self.image = Some((dimensions, texture));
        }
        let (_, texture) = self.image.as_ref().expect("render target established");
        let binding = self.pipeline.bind(&self.context.device, planes);
        texture.render(window, |view| {
            self.pipeline
                .submit(&self.context.device, &self.context.queue, view, &binding);
            Ok(())
        })?;
        Ok(())
    }

    pub(super) fn paint(&self, bounds: Bounds<Pixels>, window: &mut Window) -> Result<bool, Error> {
        if let Some((_, texture)) = &self.image {
            texture.paint(window, bounds)?;
            return Ok(true);
        }
        Ok(false)
    }

    pub(super) fn clear(&mut self, _window: &mut Window) {
        self.image = None;
    }
}
