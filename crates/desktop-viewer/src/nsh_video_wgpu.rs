//! Linux GPUI's sprite pipeline can sample a render target written on its device.

use gpui::{Bounds, DevicePixels, Pixels, Window, size};
use gpui_wgpu::{WgpuContext, WgpuDynamicTexture};

use crate::{
    Error, GpuTarget,
    rotation::{VideoRotation, rotated_dimensions},
    session::Frames,
    yuv_pipeline::YuvPipeline,
};

pub(super) struct Renderer {
    context: WgpuContext,
    pipeline: YuvPipeline,
    image: Option<((u32, u32), WgpuDynamicTexture)>,
    planes: Option<(wgpu::BindGroup, (u32, u32))>,
    rotation: VideoRotation,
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
                    planes: None,
                    rotation: VideoRotation::Deg0,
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
        planes: &crate::yuv_pipeline::YuvPlanes,
        dimensions: (u32, u32),
        window: &mut Window,
    ) -> Result<(), Error> {
        let binding = self.pipeline.bind(&self.context.device, planes);
        self.planes = Some((binding, dimensions));
        self.render_planes(window)
    }

    fn render_planes(&mut self, window: &mut Window) -> Result<(), Error> {
        let Some((binding, dimensions)) = &self.planes else {
            return Ok(());
        };
        let target_dims = rotated_dimensions(*dimensions, self.rotation);
        let (width, height) = target_dims;
        if self
            .image
            .as_ref()
            .is_none_or(|(old, _)| *old != target_dims)
        {
            let texture = self.context.create_dynamic_texture(size(
                DevicePixels(width.try_into()?),
                DevicePixels(height.try_into()?),
            ))?;
            self.image = Some((target_dims, texture));
        }
        let (_, texture) = self.image.as_ref().expect("render target established");
        texture.render(window, |view| {
            self.pipeline.submit(
                &self.context.device,
                &self.context.queue,
                view,
                binding,
                self.rotation,
            );
            Ok(())
        })?;
        Ok(())
    }

    pub(super) fn set_rotation(
        &mut self,
        rotation: VideoRotation,
        window: &mut Window,
    ) -> Result<(), Error> {
        if self.rotation != rotation {
            self.rotation = rotation;
            self.render_planes(window)?;
        }
        Ok(())
    }

    pub(super) fn paint(
        &mut self,
        bounds: Bounds<Pixels>,
        _rotation: VideoRotation,
        window: &mut Window,
    ) -> Result<bool, Error> {
        if let Some((_, texture)) = &self.image {
            texture.paint(window, bounds)?;
            return Ok(true);
        }
        Ok(false)
    }

    pub(super) fn clear(&mut self, _window: &mut Window) {
        self.image = None;
        self.planes = None;
    }
}
