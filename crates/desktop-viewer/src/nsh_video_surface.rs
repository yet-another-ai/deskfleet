//! A GPUI composition surface presents imported YUV planes on macOS and Windows.

use gpui::{Bounds, DevicePixels, Pixels, Window, WindowCompositionSurface};

use crate::{Error, rotation::VideoRotation, yuv_pipeline::YuvPipeline};

pub(super) struct Canvas {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    pipeline: YuvPipeline,
    planes: Option<wgpu::BindGroup>,
    rotation: VideoRotation,
    dirty: bool,
}

impl Canvas {
    pub(super) fn new(
        surface: wgpu::Surface<'static>,
        adapter: &wgpu::Adapter,
        device: &wgpu::Device,
    ) -> Result<Self, Error> {
        let mut config = surface
            .get_default_config(adapter, 1, 1)
            .ok_or("no GPU surface format")?;
        if let Some(format) = surface
            .get_capabilities(adapter)
            .formats
            .into_iter()
            .find(wgpu::TextureFormat::has_srgb_suffix)
        {
            config.format = format;
        }
        config.desired_maximum_frame_latency = 2;
        let pipeline = YuvPipeline::new(device, config.format);
        // Use the portal's actual size for the first configuration.
        config.width = 0;
        config.height = 0;
        Ok(Self {
            surface,
            config,
            pipeline,
            planes: None,
            rotation: VideoRotation::Deg0,
            dirty: false,
        })
    }

    pub(super) fn update(
        &mut self,
        device: &wgpu::Device,
        planes: &crate::yuv_pipeline::YuvPlanes,
    ) {
        self.planes = Some(self.pipeline.bind(device, planes));
        self.dirty = true;
    }

    #[cfg(target_os = "macos")]
    pub(super) fn clear(&mut self) {
        self.planes = None;
        self.dirty = false;
    }

    pub(super) fn paint(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        portal: &WindowCompositionSurface,
        bounds: Bounds<Pixels>,
        rotation: VideoRotation,
        window: &mut Window,
    ) -> Result<bool, Error> {
        let Some(planes) = &self.planes else {
            return Ok(false);
        };
        if self.rotation != rotation {
            self.rotation = rotation;
            self.dirty = true;
        }
        let bounds = bounds
            .scale(window.scale_factor())
            .map(|p| DevicePixels::from(p.round()));
        let (width, height) = (
            bounds.size.width.0.max(0) as u32,
            bounds.size.height.0.max(0) as u32,
        );
        if width == 0 || height == 0 {
            portal.platform_surface()?.set_bounds(bounds)?;
            return Ok(false);
        }
        if (width, height) != (self.config.width, self.config.height) {
            self.config.width = width;
            self.config.height = height;
            self.surface.configure(device, &self.config);
            self.dirty = true;
        }
        // On Windows, configure attaches the new swapchain to the visual. The
        // following geometry update commits that attachment to DirectComposition.
        portal.platform_surface()?.set_bounds(bounds)?;
        if !self.dirty {
            return Ok(true);
        }
        use wgpu::CurrentSurfaceTexture as Current;
        let drawable = match self.surface.get_current_texture() {
            Current::Success(drawable) | Current::Suboptimal(drawable) => drawable,
            Current::Occluded | Current::Timeout => {
                window.request_animation_frame();
                return Ok(false);
            }
            Current::Outdated => {
                self.surface.configure(device, &self.config);
                window.request_animation_frame();
                return Ok(false);
            }
            Current::Lost => return Err("native GPU presentation surface was lost".into()),
            Current::Validation => return Err("invalid native GPU presentation surface".into()),
        };
        let target = drawable.texture.create_view(&Default::default());
        self.pipeline
            .submit(device, queue, &target, planes, self.rotation);
        queue.present(drawable);
        self.dirty = false;
        Ok(true)
    }
}
