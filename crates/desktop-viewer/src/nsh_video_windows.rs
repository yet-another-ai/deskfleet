//! A DXGI swap chain attached to GPUI's DirectComposition visual. The visual
//! has no HWND or its own input routing. GPUI layers the toolbar above it.

use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use gpui::{Bounds, Pixels, Window, WindowCompositionSurface};
use windows::Win32::Graphics::DirectComposition::IDCompositionVisual;
use windows::core::{IUnknown, Interface};

use super::nsh_video_surface::Canvas;
use crate::{Error, GpuTarget, rotation::VideoRotation, session::Frames};

pub(super) struct Renderer {
    instance: wgpu::Instance,
    adapter: wgpu::Adapter,
    device: wgpu::Device,
    queue: wgpu::Queue,
    lost: Arc<AtomicBool>,
    video: Option<(WindowCompositionSurface, Canvas)>,
}

impl Renderer {
    fn new(window: &Window) -> Result<Self, Error> {
        window.enable_window_composition()?;
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::DX12,
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            ..Default::default()
        }))?;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                required_limits: wgpu::Limits::default().using_resolution(adapter.limits()),
                ..Default::default()
            }))?;
        let lost = Arc::new(AtomicBool::new(false));
        let signal = lost.clone();
        device.set_device_lost_callback(move |_, _| signal.store(true, Ordering::Release));
        Ok(Self {
            instance,
            adapter,
            device,
            queue,
            lost,
            video: None,
        })
    }

    fn canvas(&self, portal: &WindowCompositionSurface) -> Result<Canvas, Error> {
        let attachment = portal.platform_surface()?;
        let handle = attachment
            .platform_handle()?
            .downcast::<IUnknown>()
            .map_err(|_| "unexpected Windows composition handle")?;
        let visual: IDCompositionVisual = handle.cast()?;
        // SAFETY: QueryInterface supplied a live IDCompositionVisual. wgpu
        // takes its own COM reference for the lifetime of the surface.
        #[allow(unsafe_code)]
        let surface = unsafe {
            self.instance
                .create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CompositionVisual(
                    visual.as_raw(),
                ))?
        };
        let canvas = Canvas::new(surface, &self.adapter, &self.device)?;
        // GPUI replaces visuals when its own rendering device is lost. Wake
        // our normal recovery path even if the separate DX12 device survived.
        let lost = self.lost.clone();
        attachment.set_compositor_recreated_callback(Rc::new(move |_| {
            lost.store(true, Ordering::Release);
            Ok(())
        }))?;
        Ok(canvas)
    }

    pub(super) fn clear(&mut self, window: &Window) {
        if let Some((portal, _)) = self.video.take()
            && let Err(error) = window
                .enable_window_composition()
                .and_then(|composition| composition.remove_surface(portal.id()))
        {
            tracing::warn!(%error, "remove DirectComposition video surface");
        }
    }

    pub(super) fn sync(
        renderer: &mut Option<Self>,
        frames: &Frames,
        window: &mut Window,
    ) -> Result<(), Error> {
        if let Some(existing) = renderer {
            if !existing.lost.load(Ordering::Acquire) {
                return Ok(());
            }
            frames.set_gpu_target(None);
            existing.clear(window);
            *renderer = None;
        }
        let gpu = Self::new(window)?;
        frames.set_gpu_target(Some(GpuTarget::new(gpu.device.clone(), gpu.queue.clone())));
        *renderer = Some(gpu);
        Ok(())
    }

    pub(super) fn matches(&self, device: &wgpu::Device) -> bool {
        &self.device == device
    }

    pub(super) fn update(
        &mut self,
        planes: &crate::yuv_pipeline::YuvPlanes,
        _dimensions: (u32, u32),
        window: &mut Window,
    ) -> Result<(), Error> {
        if self.video.is_none() {
            let composition = window.enable_window_composition()?;
            let portal = composition.create_native_surface()?;
            match self.canvas(&portal) {
                Ok(canvas) => self.video = Some((portal, canvas)),
                Err(error) => {
                    composition.remove_surface(portal.id())?;
                    return Err(error);
                }
            }
        }
        let (_, canvas) = self.video.as_mut().expect("video surface established");
        canvas.update(&self.device, planes);
        Ok(())
    }

    pub(super) fn paint(
        &mut self,
        bounds: Bounds<Pixels>,
        rotation: VideoRotation,
        window: &mut Window,
    ) -> Result<bool, Error> {
        let Some((portal, canvas)) = &mut self.video else {
            return Ok(false);
        };
        canvas.paint(&self.device, &self.queue, portal, bounds, rotation, window)
    }
}
