//! Mobile GPU drawing is independent of frame selection.

#![cfg_attr(any(target_os = "ios", target_env = "ohos"), allow(unsafe_code))]

#[cfg(target_os = "android")]
pub(crate) use ndk::native_window::NativeWindow;

#[cfg(target_env = "ohos")]
#[link(name = "native_window")]
unsafe extern "C" {
    fn OH_NativeWindow_NativeObjectReference(obj: *mut std::ffi::c_void) -> i32;
    fn OH_NativeWindow_NativeObjectUnreference(obj: *mut std::ffi::c_void) -> i32;
}

#[cfg(target_env = "ohos")]
#[derive(Debug)]
pub(crate) struct NativeWindow(std::ptr::NonNull<std::ffi::c_void>);

#[cfg(target_env = "ohos")]
// SAFETY: `OHNativeWindow` reference counting and surface queue operations are
// thread-safe across HarmonyOS Graphic2D (`libnative_window.so`) and `wgpu`.
unsafe impl Send for NativeWindow {}
#[cfg(target_env = "ohos")]
// SAFETY: Shared references only expose the immutable retained `OHNativeWindow` pointer.
unsafe impl Sync for NativeWindow {}

#[cfg(target_env = "ohos")]
impl NativeWindow {
    /// Retain a live `OHNativeWindow*` delivered by `OH_NativeXComponent`.
    ///
    /// # Safety
    /// `ptr` must point to a valid `OHNativeWindow` instance provided by ArkUI.
    pub(crate) unsafe fn retain_raw(ptr: std::ptr::NonNull<std::ffi::c_void>) -> Self {
        // SAFETY: `ptr` is a valid `OHNativeWindow*` guaranteed by the caller.
        unsafe {
            let _ = OH_NativeWindow_NativeObjectReference(ptr.as_ptr());
        }
        Self(ptr)
    }

    fn width(&self) -> i32 {
        0
    }

    fn height(&self) -> i32 {
        0
    }
}

#[cfg(target_env = "ohos")]
impl Clone for NativeWindow {
    fn clone(&self) -> Self {
        // SAFETY: `self.0` was retained on construction and remains live while `self` exists.
        unsafe {
            let _ = OH_NativeWindow_NativeObjectReference(self.0.as_ptr());
        }
        Self(self.0)
    }
}

#[cfg(target_env = "ohos")]
impl Drop for NativeWindow {
    fn drop(&mut self) {
        // SAFETY: Balances `OH_NativeWindow_NativeObjectReference` from `retain_raw` / `clone`.
        unsafe {
            let _ = OH_NativeWindow_NativeObjectUnreference(self.0.as_ptr());
        }
    }
}

#[cfg(target_env = "ohos")]
impl wgpu::rwh::HasWindowHandle for NativeWindow {
    fn window_handle(&self) -> Result<wgpu::rwh::WindowHandle<'_>, wgpu::rwh::HandleError> {
        let handle = wgpu::rwh::OhosNdkWindowHandle::new(self.0);
        // SAFETY: `self.0` remains retained for the lifetime of `self`.
        Ok(unsafe {
            wgpu::rwh::WindowHandle::borrow_raw(wgpu::rwh::RawWindowHandle::OhosNdk(handle))
        })
    }
}

#[cfg(target_env = "ohos")]
impl wgpu::rwh::HasDisplayHandle for NativeWindow {
    fn display_handle(&self) -> Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        let handle = wgpu::rwh::OhosDisplayHandle::new();
        // SAFETY: `OhosDisplayHandle` carries no borrowed pointers.
        Ok(unsafe {
            wgpu::rwh::DisplayHandle::borrow_raw(wgpu::rwh::RawDisplayHandle::Ohos(handle))
        })
    }
}

#[cfg(target_os = "ios")]
#[derive(Clone, Debug)]
pub(crate) struct NativeWindow(objc2::rc::Retained<objc2_quartz_core::CAMetalLayer>);

#[cfg(target_os = "ios")]
// SAFETY: `CAMetalLayer` reference counting is thread-safe,
// and `wgpu`'s Metal backend synchronizes layer access internally.
unsafe impl Send for NativeWindow {}
#[cfg(target_os = "ios")]
// SAFETY: Shared references only pass the `CAMetalLayer` pointer to `wgpu` surface creation.
unsafe impl Sync for NativeWindow {}

#[cfg(target_os = "ios")]
impl NativeWindow {
    pub(crate) fn from_layer(layer: objc2::rc::Retained<objc2_quartz_core::CAMetalLayer>) -> Self {
        Self(layer)
    }

    fn as_ptr(&self) -> *mut std::ffi::c_void {
        objc2::rc::Retained::as_ptr(&self.0).cast_mut().cast()
    }

    fn width(&self) -> i32 {
        0
    }

    fn height(&self) -> i32 {
        0
    }
}

use crate::rotation::{VideoRotation, rotated_dimensions};
use crate::yuv_pipeline::{YuvPipeline, build_rotation_pipelines};
use crate::zoom::Zoom;
use crate::{Error, Frame, FramePixels, GpuTarget};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalSize<T> {
    pub(crate) width: T,
    pub(crate) height: T,
}

impl<T> PhysicalSize<T> {
    pub(crate) const fn new(width: T, height: T) -> Self {
        Self { width, height }
    }
}

enum Image {
    Packed(wgpu::Texture, wgpu::BindGroup),
    Yuv(wgpu::BindGroup),
}

pub(crate) struct Renderer {
    instance: wgpu::Instance,
    target: Option<(wgpu::Surface<'static>, NativeWindow)>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    pipelines: [wgpu::RenderPipeline; 4],
    packed_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    yuv: YuvPipeline,
    image: Option<Image>,
    pub(crate) video_size: (u32, u32),
}

#[cfg(target_os = "android")]
#[derive(Clone, Debug)]
struct AndroidSurfaceWindow(NativeWindow);

#[cfg(target_os = "android")]
impl wgpu::rwh::HasWindowHandle for AndroidSurfaceWindow {
    fn window_handle(&self) -> Result<wgpu::rwh::WindowHandle<'_>, wgpu::rwh::HandleError> {
        self.0.window_handle()
    }
}

#[cfg(target_os = "android")]
impl wgpu::rwh::HasDisplayHandle for AndroidSurfaceWindow {
    fn display_handle(&self) -> Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        Ok(wgpu::rwh::DisplayHandle::android())
    }
}

fn create_surface(
    instance: &wgpu::Instance,
    window: &NativeWindow,
) -> Result<wgpu::Surface<'static>, wgpu::CreateSurfaceError> {
    #[cfg(target_os = "android")]
    {
        instance.create_surface(AndroidSurfaceWindow(window.clone()))
    }
    #[cfg(target_env = "ohos")]
    {
        instance.create_surface(window.clone())
    }
    #[cfg(target_os = "ios")]
    {
        // SAFETY: `window` holds a retained `CAMetalLayer` pointer.
        unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::CoreAnimationLayer(
                window.as_ptr(),
            ))
        }
    }
}

/// Kept solely for `target_abi = "sim"` builds so automated iOS Simulator E2E acceptance
/// tests can render live remote desktop video without physical device hardware.
/// `wgpu 31` probes `MTLSimDevice` via `newIndirectCommandBufferWithDescriptor:maxCommandCount:options:`,
/// which aborts inside `MTLReportFailure` on Simulator instead of returning `nil`.
#[cfg(all(target_os = "ios", target_abi = "sim"))]
#[allow(unsafe_code)]
fn disable_simulator_icb_abort() {
    use std::ffi::c_void;
    use std::sync::Once;
    static INIT: Once = Once::new();
    extern "C" fn nil_icb(
        _this: *mut objc2::runtime::AnyObject,
        _cmd: objc2::runtime::Sel,
        _desc: *mut c_void,
        _max_count: usize,
        _options: usize,
    ) -> *mut c_void {
        std::ptr::null_mut()
    }
    INIT.call_once(|| {
        // SAFETY: iOS Simulator's `MTLSimDevice` aborts inside `MTLReportFailure` when wgpu 31
        // probes `newIndirectCommandBufferWithDescriptor:maxCommandCount:options:`. Returning
        // nil makes wgpu's probe cleanly fall back to its per-draw indirect loop.
        unsafe {
            let cls = objc2::ffi::objc_getClass(c"MTLSimDevice".as_ptr());
            if !cls.is_null() {
                let sel =
                    objc2::sel!(newIndirectCommandBufferWithDescriptor:maxCommandCount:options:);
                let imp: objc2::runtime::Imp = std::mem::transmute::<
                    extern "C" fn(
                        *mut objc2::runtime::AnyObject,
                        objc2::runtime::Sel,
                        *mut c_void,
                        usize,
                        usize,
                    ) -> *mut c_void,
                    unsafe extern "C-unwind" fn(),
                >(nil_icb);
                objc2::ffi::class_replaceMethod(cls.cast_mut(), sel, imp, c"@@:@QQ".as_ptr());
            }
        }
    });
}

impl Renderer {
    pub(crate) async fn new(window: NativeWindow, size: PhysicalSize<u32>) -> Result<Self, Error> {
        #[cfg(all(target_os = "ios", target_abi = "sim"))]
        disable_simulator_icb_abort();
        #[cfg(not(target_env = "ohos"))]
        let instance_desc = wgpu::InstanceDescriptor::new_without_display_handle();
        #[cfg(target_env = "ohos")]
        let instance_desc = {
            // Use OpenHarmony's universal EGL/GLES3 backend (`OHNativeWindow` + `libEGL.so`).
            // Probing Vulkan on HarmonyOS emulators aborts inside `libvulkan.so` loader
            // terminators (such as `terminator_GetPhysicalDeviceCooperativeMatrixPropertiesKHR`)
            // when virtualized ICDs advertise host extensions without guest entry points,
            // and `InstanceFlags::DEBUG` dereferences NULL in `libdgles.z.so`.
            let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
            desc.backends = wgpu::Backends::GL;
            desc.flags = wgpu::InstanceFlags::empty();
            desc
        };
        let instance = wgpu::Instance::new(instance_desc);
        let surface = create_surface(&instance, &window)?;
        Self::init(instance, surface, window, size).await
    }

    async fn init(
        instance: wgpu::Instance,
        surface: wgpu::Surface<'static>,
        window: NativeWindow,
        size: PhysicalSize<u32>,
    ) -> Result<Self, Error> {
        let adapter = instance
            .request_adapter(&wgpu::RequestAdapterOptions {
                compatible_surface: Some(&surface),
                power_preference: wgpu::PowerPreference::HighPerformance,
                force_fallback_adapter: false,
                ..Default::default()
            })
            .await?;
        let adapter_limits = adapter.limits();
        let (device, queue) = adapter
            .request_device(&wgpu::DeviceDescriptor {
                label: Some("desktop viewer"),
                required_limits: wgpu::Limits::downlevel_defaults()
                    .using_resolution(adapter_limits.clone())
                    .or_worse_values_from(&adapter_limits),
                ..Default::default()
            })
            .await?;
        let mut config = surface
            .get_default_config(&adapter, size.width.max(1), size.height.max(1))
            .ok_or("no compatible window surface")?;
        config.present_mode = wgpu::PresentMode::Fifo;
        // Keep CAMetalLayer's default 3-drawable pool on iOS so scanout retirement never stalls 60-120 Hz frames.
        config.desired_maximum_frame_latency = if cfg!(target_os = "ios") { 2 } else { 1 };
        config.format = surface
            .get_capabilities(&adapter)
            .formats
            .into_iter()
            .find(wgpu::TextureFormat::has_srgb_suffix)
            .unwrap_or(config.format);
        surface.configure(&device, &config);
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("desktop pixels"),
            source: wgpu::ShaderSource::Wgsl(include_str!("video.wgsl").into()),
        });
        let (pipelines, packed_layout) = build_rotation_pipelines(
            &device,
            &shader,
            "fragment",
            config.format,
            crate::yuv_pipeline::Source::Packed,
            "desktop video",
        );
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("desktop scale"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let yuv = YuvPipeline::new(&device, config.format);
        tracing::info!(adapter = ?adapter.get_info(), "native viewer GPU");
        Ok(Self {
            instance,
            target: Some((surface, window)),
            device,
            queue,
            config,
            pipelines,
            packed_layout,
            sampler,
            yuv,
            image: None,
            video_size: (0, 0),
        })
    }

    pub(crate) fn has_surface(&self) -> bool {
        self.target.is_some()
    }

    pub(crate) fn detach_surface(&mut self) {
        self.target = None;
    }

    pub(crate) fn attach_surface(
        &mut self,
        window: NativeWindow,
        size: PhysicalSize<u32>,
    ) -> Result<(), Error> {
        self.target = None;
        let surface = create_surface(&self.instance, &window)?;
        self.config.width = size.width.max(1);
        self.config.height = size.height.max(1);
        surface.configure(&self.device, &self.config);
        self.target = Some((surface, window));
        Ok(())
    }

    pub(crate) fn resize(&mut self, size: PhysicalSize<u32>) {
        if size.width == 0 || size.height == 0 {
            return;
        }
        self.config.width = size.width;
        self.config.height = size.height;
        if let Some((surface, _)) = &self.target {
            surface.configure(&self.device, &self.config);
        }
    }

    pub(crate) fn surface_size(&self) -> PhysicalSize<u32> {
        PhysicalSize::new(self.config.width, self.config.height)
    }

    fn current_size(&self) -> PhysicalSize<u32> {
        let (raw_w, raw_h) = self
            .target
            .as_ref()
            .map_or((0, 0), |(_, window)| (window.width(), window.height()));
        let width = u32::try_from(raw_w.max(0)).unwrap_or(self.config.width);
        let height = u32::try_from(raw_h.max(0)).unwrap_or(self.config.height);
        PhysicalSize::new(
            if width > 0 { width } else { self.config.width },
            if height > 0 {
                height
            } else {
                self.config.height
            },
        )
    }

    pub(crate) fn acquire(&mut self) -> Result<Option<wgpu::SurfaceTexture>, Error> {
        use wgpu::CurrentSurfaceTexture as Current;
        let Some((surface, _)) = &self.target else {
            return Ok(None);
        };
        match surface.get_current_texture() {
            Current::Success(texture) | Current::Suboptimal(texture) => Ok(Some(texture)),
            Current::Timeout | Current::Occluded => Ok(None),
            Current::Outdated => {
                self.resize(self.current_size());
                Ok(None)
            }
            Current::Lost => {
                if let Some((_, window)) = self.target.take() {
                    let surface = create_surface(&self.instance, &window)?;
                    self.target = Some((surface, window));
                    self.resize(self.current_size());
                }
                Ok(None)
            }
            Current::Validation => Err("GPU surface validation failed".into()),
        }
    }

    pub(crate) fn gpu_target(&self) -> GpuTarget {
        GpuTarget::new(self.device.clone(), self.queue.clone())
    }

    pub(crate) fn prepare(&mut self, frame: &Frame) -> Result<bool, Error> {
        let (width, height) = (frame.width, frame.height);
        let limit = self.device.limits().max_texture_dimension_2d;
        if width == 0 || height == 0 || width > limit || height > limit {
            return Err("decoded frame has unsupported dimensions".into());
        }
        let bytes = match &frame.pixels {
            FramePixels::Wgpu { device, planes } => {
                if device != &self.device {
                    // The surface was recreated while this frame was queued.
                    return Ok(false);
                }
                self.image = Some(Image::Yuv(self.yuv.bind(&self.device, planes)));
                self.video_size = (width, height);
                return Ok(true);
            }
            #[cfg(not(target_os = "ios"))]
            FramePixels::Rgba(bytes) => bytes,
            #[cfg(target_os = "ios")]
            FramePixels::Bgra(bytes) => bytes,
        };
        if u64::from(width) * u64::from(height) * 4 != bytes.len() as u64 {
            return Err("invalid packed buffer length".into());
        }
        if self.video_size != (width, height) || !matches!(self.image, Some(Image::Packed(..))) {
            let texture = self.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("decoded desktop"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: if cfg!(target_os = "ios") {
                    wgpu::TextureFormat::Bgra8UnormSrgb
                } else {
                    wgpu::TextureFormat::Rgba8UnormSrgb
                },
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });
            let view = texture.create_view(&Default::default());
            let bind_group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("desktop image"),
                layout: &self.packed_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&self.sampler),
                    },
                ],
            });
            self.image = Some(Image::Packed(texture, bind_group));
            self.video_size = (width, height);
        }
        if let Some(Image::Packed(texture, _)) = &self.image {
            self.queue.write_texture(
                texture.as_image_copy(),
                bytes,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(width * 4),
                    rows_per_image: Some(height),
                },
                wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
            );
        }
        Ok(true)
    }

    /// The largest viewport extent; zoom never presents a larger rect.
    pub(crate) fn max_viewport(&self) -> f64 {
        f64::from(self.device.limits().max_texture_dimension_2d)
    }

    pub(crate) fn draw(
        &self,
        output: wgpu::SurfaceTexture,
        zoom: &Zoom,
        rotation: VideoRotation,
    ) -> Result<(), Error> {
        let view = output.texture.create_view(&Default::default());
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("desktop present"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some(image) = &self.image {
                let (pipeline, group) = match image {
                    Image::Packed(_, group) => (&self.pipelines[rotation.quarter_turns()], group),
                    Image::Yuv(group) => (self.yuv.pipeline(rotation), group),
                };
                let size = self.current_size();
                let surface = (f64::from(size.width), f64::from(size.height));
                let display_size = rotated_dimensions(self.video_size, rotation);
                // A zoomed rect may start off-screen; wgpu clips it to the target.
                let (x, y, width, height) = zoom.rect(surface, viewport(size, display_size));
                pass.set_viewport(x as f32, y as f32, width as f32, height as f32, 0., 1.);
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, group, &[]);
                pass.draw(0..3, 0..1);
            }
        }
        self.queue.submit([encoder.finish()]);
        self.queue.present(output);
        Ok(())
    }
}

pub(crate) fn viewport(size: PhysicalSize<u32>, video: (u32, u32)) -> (f64, f64, f64, f64) {
    let width = f64::from(size.width);
    let height = f64::from(size.height);
    if video.0 == 0 || video.1 == 0 {
        return (0., 0., width, height);
    }
    let scale = (width / f64::from(video.0)).min(height / f64::from(video.1));
    let (w, h) = (f64::from(video.0) * scale, f64::from(video.1) * scale);
    ((width - w) / 2., (height - h) / 2., w, h)
}
