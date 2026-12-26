//! AppKit hosts the CAMetalLayer between GPUI's base scene and the toolbar.
//! The YUV draw samples codec textures on Metal and the layer retains the last
//! presented drawable when the window repaints without a new video frame.
#![allow(unsafe_code)]

use std::any::Any;
use std::cell::Cell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use gpui::{
    Bounds, DevicePixels, Pixels, PlatformSurfaceAttachment, Point, Window,
    WindowCompositionSurface,
};
use objc2::rc::Retained;
use objc2::{MainThreadMarker, MainThreadOnly, define_class, msg_send};
use objc2_app_kit::NSView;
use objc2_foundation::{NSPoint, NSRect, NSSize};
use objc2_quartz_core::CAMetalLayer;

use super::nsh_video_surface::Canvas;
use crate::{Error, GpuTarget, rotation::VideoRotation, session::Frames};

define_class!(
    #[unsafe(super(NSView))]
    #[thread_kind = MainThreadOnly]
    #[name = "DeskfleetPyroWaveView"]
    #[ivars = ()]
    struct VideoView;

    impl VideoView {
        #[unsafe(method(hitTest:))]
        fn hit_test(&self, _point: NSPoint) -> *mut NSView {
            // Remote input belongs to GPUI's window-level pointer handlers.
            std::ptr::null_mut()
        }
    }
);

struct Attachment {
    view: Retained<VideoView>,
    bounds: Cell<Bounds<DevicePixels>>,
    parent_origin: Cell<Point<DevicePixels>>,
}

impl PlatformSurfaceAttachment for Attachment {
    fn set_bounds(&self, bounds: Bounds<DevicePixels>) -> gpui::Result<()> {
        self.bounds.set(bounds);
        // SAFETY: GPUI sets the superview on this main thread while the
        // composition surface is registered. Keep it retained for this call.
        if let Some(parent) = unsafe { self.view.superview() } {
            let scale = parent.convertSizeToBacking(NSSize::new(1., 1.)).width;
            let origin = self.parent_origin.get();
            let width = f64::from(bounds.size.width.0) / scale;
            let height = f64::from(bounds.size.height.0) / scale;
            let x = f64::from(bounds.origin.x.0 - origin.x.0) / scale;
            let y = f64::from(bounds.origin.y.0 - origin.y.0) / scale;
            let parent_bounds = parent.bounds();
            let y = if parent.isFlipped() {
                y
            } else {
                parent_bounds.size.height - y - height
            };
            self.view.setFrame(NSRect::new(
                NSPoint::new(parent_bounds.origin.x + x, parent_bounds.origin.y + y),
                NSSize::new(width, height),
            ));
        }
        Ok(())
    }

    fn bounds(&self) -> Bounds<DevicePixels> {
        self.bounds.get()
    }

    fn set_parent_origin(&self, origin: Point<DevicePixels>) -> gpui::Result<()> {
        self.parent_origin.set(origin);
        self.set_bounds(self.bounds.get())
    }

    fn set_visible(&self, visible: bool) -> gpui::Result<()> {
        self.view.setHidden(!visible);
        Ok(())
    }

    fn platform_handle(&self) -> gpui::Result<Box<dyn Any>> {
        Ok(Box::new(Retained::as_ptr(&self.view) as usize))
    }
}

pub(super) struct Renderer {
    canvas: Canvas,
    device: wgpu::Device,
    queue: wgpu::Queue,
    attachment: Rc<Attachment>,
    portal: Option<WindowCompositionSurface>,
    lost: Arc<AtomicBool>,
}

impl Renderer {
    fn new() -> Result<Self, Error> {
        let mtm = MainThreadMarker::new().ok_or("Metal view requires the AppKit main thread")?;
        let allocated = VideoView::alloc(mtm).set_ivars(());
        // SAFETY: Initialize the newly allocated NSView subclass exactly once.
        let view: Retained<VideoView> =
            unsafe { msg_send![super(allocated), initWithFrame: NSRect::ZERO] };
        let layer = CAMetalLayer::new();
        view.setLayer(Some(&layer));
        view.setWantsLayer(true);

        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        // SAFETY: The layer is retained by the view in attachment until after
        // surface is dropped. wgpu uses this layer as its Metal swapchain.
        let surface = unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(
                Retained::as_ptr(&layer).cast_mut().cast(),
            ))?
        };
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))?;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                required_limits: wgpu::Limits::default().using_resolution(adapter.limits()),
                ..Default::default()
            }))?;
        let canvas = Canvas::new(surface, &adapter, &device)?;
        let lost = Arc::new(AtomicBool::new(false));
        let signal = lost.clone();
        device.set_device_lost_callback(move |_, _| signal.store(true, Ordering::Release));
        let attachment = Rc::new(Attachment {
            view,
            bounds: Cell::default(),
            parent_origin: Cell::default(),
        });
        Ok(Self {
            canvas,
            device,
            queue,
            attachment,
            portal: None,
            lost,
        })
    }

    pub(super) fn clear(&mut self, window: &mut Window) {
        self.canvas.clear();
        if let Some(portal) = self.portal.take() {
            if let Err(error) = window
                .enable_window_composition()
                .and_then(|c| c.remove_surface(portal.id()))
            {
                tracing::warn!(%error, "remove PyroWave composition surface");
            }
            self.attachment.view.removeFromSuperview();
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
        let gpu = Self::new()?;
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
        _size: (u32, u32),
        window: &mut Window,
    ) -> Result<(), Error> {
        if self.portal.is_none() {
            self.attachment.view.setHidden(false);
            self.portal = Some(
                window
                    .enable_window_composition()?
                    .create_external_gpu_surface(self.attachment.clone())?,
            );
        }
        self.canvas.update(&self.device, planes);
        Ok(())
    }

    pub(super) fn paint(
        &mut self,
        bounds: Bounds<Pixels>,
        rotation: VideoRotation,
        window: &mut Window,
    ) -> Result<bool, Error> {
        let Some(portal) = &self.portal else {
            return Ok(false);
        };
        self.canvas
            .paint(&self.device, &self.queue, portal, bounds, rotation, window)
    }
}
