//! GPU views (`MountItem::GpuView`): app-authored `wgpu` renderers
//! (`nsh_gpu::GpuRenderer`) run on a surface-owned render thread and present
//! zero-copy directly into per-view HarmonyOS `XComponent` (`OHNativeWindow`)
//! swapchains — via native Vulkan (`VK_OHOS_surface` + `VK_KHR_swapchain`) on
//! hardware that exposes Vulkan, or an OpenGL ES 3.x `EGLWindowSurface`
//! GPU-to-GPU blit fallback (never calling `eglTerminate` on the shared
//! `EGL_DEFAULT_DISPLAY`).
//!
//! Pure geometry and swapchain selection helpers live in [`helpers`] so host
//! unit tests can exercise them without compiling the OHOS runtime; the `wgpu`
//! runtime is gated behind the optional `gpu` Cargo feature.

#[cfg(feature = "gpu")]
mod helpers;

#[cfg(feature = "gpu")]
use helpers::{
    argb_to_rgba, choose_swapchain_extent, choose_swapchain_image_count, should_recreate_swapchain,
    surface_change_needs_recreate, target_pixels,
};

#[cfg(not(feature = "gpu"))]
mod runtime {
    use std::{rc::Rc, sync::Arc};

    use nsh_core::{JsonValue, NodeId, animation::AnimatedPropValue, gpu::GpuSource};

    use crate::{
        app::{frame_rate::FrameRate, runtime::Dispatcher},
        render::node::{NativeNode, Node, Result},
    };

    /// No-op GPU view coordinator when built without the `gpu` feature.
    pub(crate) struct GpuViews;

    impl GpuViews {
        pub(crate) fn new(_dispatcher: std::sync::Weak<Dispatcher>, _rate: Arc<FrameRate>) -> Self {
            Self
        }

        pub(crate) fn set(&self, _owner: &Rc<Node>, source: Option<GpuSource>) -> Result<()> {
            if source.is_some() {
                static WARNED: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if !WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    log::warn!(
                        "nsh: GpuView requires the `gpu` feature on nsh-platform-harmonyos; \
                         rendering container children only"
                    );
                }
            }
            Ok(())
        }

        pub(crate) fn contains(&self, _id: NodeId) -> bool {
            false
        }

        pub(crate) fn native(&self, _id: NodeId) -> Option<NativeNode> {
            None
        }

        pub(crate) fn set_props(
            &self,
            _id: NodeId,
            _props: &[(Arc<str>, Option<JsonValue>)],
        ) -> bool {
            false
        }

        pub(crate) fn set_animated(
            &self,
            _id: NodeId,
            _name: &str,
            _value: AnimatedPropValue,
        ) -> bool {
            false
        }

        pub(crate) fn remove(&self, _id: NodeId) {}

        pub(crate) fn reveal(&self) {}

        pub(crate) fn frame(&self) -> Result<bool> {
            Ok(false)
        }

        pub(crate) fn collect(&self) -> Result<()> {
            Ok(())
        }

        pub(crate) fn close(&self) -> Result<()> {
            Ok(())
        }
    }
}

#[cfg(feature = "gpu")]
mod runtime {
    use std::{
        cell::{Cell, RefCell},
        collections::hash_map::Entry,
        ffi::{CStr, c_void},
        future::Future,
        marker::PhantomData,
        pin::pin,
        ptr::NonNull,
        rc::{Rc, Weak},
        sync::{
            Arc, Condvar, Mutex, PoisonError,
            atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        },
        task::{Context, Poll, Waker},
        time::Instant,
    };

    use ash::{khr, vk};
    use glow::HasContext;
    use khronos_egl as egl;
    use nsh_core::{
        EventKind, EventPayload, JsonValue, NodeId, Rgba, animation::AnimatedPropValue,
        gpu::GpuSource,
    };
    use nsh_gpu::{GpuContext, GpuEvent, GpuFrame, GpuFrameParts, GpuRenderer, wgpu};
    use ohos_arkui_binding::{
        common::{attribute::ArkUINodeAttributeNumber as Number, node_registry},
        component::{attribute::ArkUICommonAttribute, built_in_component::XComponent},
        types::{
            advanced::{LengthMetricUnit, NodeDirtyFlag},
            attribute::ArkUINodeAttributeType as A,
            view::{AccessibilityMode, HitTestMode},
        },
    };
    use ohos_native_window_binding::NativeWindow;
    use ohos_xcomponent_binding::{NativeXComponent, WindowRaw, XComponentRaw};
    use rustc_hash::FxHashMap;

    use super::{
        argb_to_rgba, choose_swapchain_extent, choose_swapchain_image_count,
        should_recreate_swapchain, surface_change_needs_recreate, target_pixels,
    };
    use crate::{
        app::{
            frame_rate::{FrameRate, Vote},
            runtime::{Dispatcher, Message},
        },
        render::node::{NativeNode, Node, Result, callback},
    };

    const VK_OHOS_SURFACE_EXT: &CStr = c"VK_OHOS_surface";
    const VK_STRUCTURE_TYPE_SURFACE_CREATE_INFO_OHOS: vk::StructureType =
        vk::StructureType::from_raw(1_000_685_000);
    const FRAMES_IN_FLIGHT: usize = 3;
    const MAX_PRESENT_RETRIES: u8 = 3;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum PresentOutcome {
        Presented,
        Retry,
        Failed,
    }

    #[repr(C)]
    struct VkSurfaceCreateInfoOHOS {
        s_type: vk::StructureType,
        p_next: *const c_void,
        flags: u32,
        window: *mut c_void,
    }

    type PfnVkCreateSurfaceOHOS = unsafe extern "system" fn(
        vk::Instance,
        *const VkSurfaceCreateInfoOHOS,
        *const vk::AllocationCallbacks<'_>,
        *mut vk::SurfaceKHR,
    ) -> vk::Result;

    const BLIT_WGSL: &str = r#"
struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
    var out: VsOut;
    let x = f32((idx & 1u) << 2u) - 1.0;
    let y = f32((idx & 2u) << 1u) - 1.0;
    out.pos = vec4<f32>(x, y, 0.0, 1.0);
    out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
    return out;
}

@group(0) @binding(0)
var src_tex: texture_2d<f32>;
@group(0) @binding(1)
var src_sampler: sampler;

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
    return textureSampleLevel(src_tex, src_sampler, in.uv, 0.0);
}
"#;

    fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = pin!(future);
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        loop {
            if let Poll::Ready(output) = future.as_mut().poll(&mut cx) {
                return output;
            }
            std::thread::yield_now();
        }
    }

    /// Synchronizes UI teardown (`on_surface_destroyed` / `remove`) with the
    /// `nsh-gpu-views` thread so swapchains and `NativeWindow` handles always
    /// drop before ArkUI tears down the `XComponent`.
    #[derive(Clone, Default)]
    struct TeardownBarrier {
        inner: Arc<(Mutex<bool>, Condvar)>,
    }

    impl TeardownBarrier {
        fn signal(&self) {
            let (lock, cv) = &*self.inner;
            let mut done = lock.lock().unwrap_or_else(PoisonError::into_inner);
            *done = true;
            cv.notify_all();
        }

        fn wait(&self, worker: &WorkerShared) {
            let (lock, cv) = &*self.inner;
            let mut done = lock.lock().unwrap_or_else(PoisonError::into_inner);
            while !*done {
                if worker.exited.load(Ordering::Acquire) {
                    return;
                }
                let (next, _) = cv
                    .wait_timeout(done, std::time::Duration::from_millis(50))
                    .unwrap_or_else(PoisonError::into_inner);
                done = next;
            }
        }
    }

    /// Minimal thread-confined EGL 1.5 / GLES 3.x context for the `wgpu` GLES
    /// fallback and zero-copy `EGLWindowSurface` presentation. Never calls
    /// `eglTerminate` on the shared `EGL_DEFAULT_DISPLAY` so ArkUI Rosen and
    /// the GLES shader compositor keep their contexts intact.
    struct EglContext {
        egl: egl::Instance<egl::Static>,
        display: egl::Display,
        config: egl::Config,
        context: egl::Context,
        pbuffer: egl::Surface,
        gl: glow::Context,
        read_fbo: glow::Framebuffer,
        _not_send: PhantomData<Rc<()>>,
    }

    impl EglContext {
        fn new() -> Option<Self> {
            let egl = egl::Instance::new(egl::Static);
            if egl.bind_api(egl::OPENGL_ES_API).is_err() {
                return None;
            }
            // SAFETY: EGL_DEFAULT_DISPLAY is the platform's default display sentinel.
            let display = unsafe { egl.get_display(egl::DEFAULT_DISPLAY) }?;
            egl.initialize(display).ok()?;
            let choose = |surface_type, renderable| {
                egl.choose_first_config(
                    display,
                    &[
                        egl::SURFACE_TYPE,
                        surface_type,
                        egl::RENDERABLE_TYPE,
                        renderable,
                        egl::RED_SIZE,
                        8,
                        egl::GREEN_SIZE,
                        8,
                        egl::BLUE_SIZE,
                        8,
                        egl::ALPHA_SIZE,
                        8,
                        egl::NONE,
                    ],
                )
                .ok()
                .flatten()
            };
            // EGL_OPENGL_ES3_BIT_KHR (0x0040), falling back to ES2 bit when needed.
            let both = egl::WINDOW_BIT | egl::PBUFFER_BIT;
            let config = choose(both, 0x0040)
                .or_else(|| choose(both, egl::OPENGL_ES2_BIT))
                .or_else(|| choose(egl::PBUFFER_BIT, 0x0040))
                .or_else(|| choose(egl::PBUFFER_BIT, egl::OPENGL_ES2_BIT))?;
            let pbuffer = egl
                .create_pbuffer_surface(
                    display,
                    config,
                    &[egl::WIDTH, 1, egl::HEIGHT, 1, egl::NONE],
                )
                .ok()?;
            let mut context = None;
            for minor in [2, 1, 0] {
                if let Ok(ctx) = egl.create_context(
                    display,
                    config,
                    None,
                    &[
                        egl::CONTEXT_MAJOR_VERSION,
                        3,
                        egl::CONTEXT_MINOR_VERSION,
                        minor,
                        egl::NONE,
                    ],
                ) {
                    context = Some(ctx);
                    break;
                }
            }
            let Some(context) = context else {
                let _ = egl.destroy_surface(display, pbuffer);
                return None;
            };
            if egl
                .make_current(display, Some(pbuffer), Some(pbuffer), Some(context))
                .is_err()
            {
                let _ = egl.destroy_context(display, context);
                let _ = egl.destroy_surface(display, pbuffer);
                return None;
            }
            // SAFETY: EGL context is current on this thread and `get_proc_address`
            // resolves OpenGL ES entry points valid for this context.
            let gl = unsafe {
                glow::Context::from_loader_function(|name| {
                    egl.get_proc_address(name)
                        .map_or(std::ptr::null(), |f| f as *const c_void)
                })
            };
            // SAFETY: context is current on this thread.
            let read_fbo = match unsafe { gl.create_framebuffer() } {
                Ok(fbo) => fbo,
                Err(_) => {
                    let _ = egl.make_current(display, None, None, None);
                    let _ = egl.destroy_context(display, context);
                    let _ = egl.destroy_surface(display, pbuffer);
                    return None;
                }
            };
            Some(Self {
                egl,
                display,
                config,
                context,
                pbuffer,
                gl,
                read_fbo,
                _not_send: PhantomData,
            })
        }

        fn proc_address(&self, name: &str) -> *const c_void {
            self.egl
                .get_proc_address(name)
                .map_or(std::ptr::null(), |f| f as *const c_void)
        }

        fn make_pbuffer_current(&self) {
            let _ = self.egl.make_current(
                self.display,
                Some(self.pbuffer),
                Some(self.pbuffer),
                Some(self.context),
            );
        }
    }

    impl Drop for EglContext {
        fn drop(&mut self) {
            self.make_pbuffer_current();
            // SAFETY: `read_fbo` belongs to this context which is current.
            unsafe { self.gl.delete_framebuffer(self.read_fbo) };
            let _ = self.egl.make_current(self.display, None, None, None);
            let _ = self.egl.destroy_surface(self.display, self.pbuffer);
            let _ = self.egl.destroy_context(self.display, self.context);
            // Do NOT terminate `self.display`: `EGL_DEFAULT_DISPLAY` is shared
            // with ArkUI Rosen and the GLES shader compositor.
        }
    }

    /// Cached fullscreen-triangle blit pipeline for converting the `Rgba8Unorm`
    /// render target into non-RGBA swapchain formats (e.g. `Bgra8Unorm`).
    struct BlitPipeline {
        bgl: wgpu::BindGroupLayout,
        sampler: wgpu::Sampler,
        pipelines: FxHashMap<wgpu::TextureFormat, wgpu::RenderPipeline>,
        shader: wgpu::ShaderModule,
    }

    impl BlitPipeline {
        fn new(device: &wgpu::Device) -> Self {
            let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
                label: Some("nsh GPU view blit shader"),
                source: wgpu::ShaderSource::Wgsl(BLIT_WGSL.into()),
            });
            let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some("nsh GPU view blit bgl"),
                entries: &[
                    wgpu::BindGroupLayoutEntry {
                        binding: 0,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Texture {
                            sample_type: wgpu::TextureSampleType::Float { filterable: true },
                            view_dimension: wgpu::TextureViewDimension::D2,
                            multisampled: false,
                        },
                        count: None,
                    },
                    wgpu::BindGroupLayoutEntry {
                        binding: 1,
                        visibility: wgpu::ShaderStages::FRAGMENT,
                        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                        count: None,
                    },
                ],
            });
            let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
                label: Some("nsh GPU view blit sampler"),
                mag_filter: wgpu::FilterMode::Nearest,
                min_filter: wgpu::FilterMode::Nearest,
                ..Default::default()
            });
            Self {
                bgl,
                sampler,
                pipelines: FxHashMap::default(),
                shader,
            }
        }

        fn pipeline_for(
            &mut self,
            device: &wgpu::Device,
            format: wgpu::TextureFormat,
        ) -> &wgpu::RenderPipeline {
            self.pipelines.entry(format).or_insert_with(|| {
                let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                    label: Some("nsh GPU view blit layout"),
                    bind_group_layouts: &[Some(&self.bgl)],
                    immediate_size: 0,
                });
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some("nsh GPU view blit pipeline"),
                    layout: Some(&layout),
                    vertex: wgpu::VertexState {
                        module: &self.shader,
                        entry_point: Some("vs_main"),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        buffers: &[],
                    },
                    fragment: Some(wgpu::FragmentState {
                        module: &self.shader,
                        entry_point: Some("fs_main"),
                        compilation_options: wgpu::PipelineCompilationOptions::default(),
                        targets: &[Some(wgpu::ColorTargetState {
                            format,
                            blend: Some(wgpu::BlendState::REPLACE),
                            write_mask: wgpu::ColorWrites::ALL,
                        })],
                    }),
                    primitive: wgpu::PrimitiveState::default(),
                    depth_stencil: None,
                    multisample: wgpu::MultisampleState::default(),
                    multiview_mask: None,
                    cache: None,
                })
            })
        }
    }

    struct VulkanPresenter {
        raw_instance: ash::Instance,
        raw_device: ash::Device,
        physical_device: vk::PhysicalDevice,
        raw_queue: vk::Queue,
        queue_family_index: u32,
        surface_loader: khr::surface::Instance,
        swapchain_loader: khr::swapchain::Device,
        create_surface_ohos: PfnVkCreateSurfaceOHOS,
        command_pool: vk::CommandPool,
        blit: Option<BlitPipeline>,
    }

    impl VulkanPresenter {
        fn new(device: &wgpu::Device) -> Option<Self> {
            // SAFETY: extract raw Vulkan handles while the `as_hal` guard is live;
            // the handles stay valid for the lifetime of `wgpu::Device` (which drops
            // AFTER `VulkanPresenter` in `Device`).
            let (
                entry,
                raw_instance,
                raw_device,
                physical_device,
                raw_queue,
                queue_family_index,
                has_swapchain,
            ) = unsafe {
                let hal_dev = device.as_hal::<wgpu::hal::api::Vulkan>()?;
                let shared_inst = hal_dev.shared_instance();
                let has_swapchain = hal_dev
                    .enabled_device_extensions()
                    .contains(&khr::swapchain::NAME);
                (
                    shared_inst.entry().clone(),
                    shared_inst.raw_instance().clone(),
                    hal_dev.raw_device().clone(),
                    hal_dev.raw_physical_device(),
                    hal_dev.raw_queue(),
                    hal_dev.queue_family_index(),
                    has_swapchain,
                )
            };
            if !has_swapchain {
                log::warn!("OHOS GPU views: Vulkan device lacks VK_KHR_swapchain");
                return None;
            }
            // SAFETY: `raw_instance` was created with `VK_OHOS_surface` when advertised.
            let create_surface_ptr = unsafe {
                entry.get_instance_proc_addr(raw_instance.handle(), c"vkCreateSurfaceOHOS".as_ptr())
            }?;
            // SAFETY: `vkCreateSurfaceOHOS` matches the HarmonyOS Vulkan SDK signature.
            let create_surface_ohos: PfnVkCreateSurfaceOHOS =
                unsafe { std::mem::transmute(create_surface_ptr) };
            let surface_loader = khr::surface::Instance::new(&entry, &raw_instance);
            let swapchain_loader = khr::swapchain::Device::new(&raw_instance, &raw_device);
            let pool_info = vk::CommandPoolCreateInfo::default()
                .queue_family_index(queue_family_index)
                .flags(vk::CommandPoolCreateFlags::RESET_COMMAND_BUFFER);
            // SAFETY: `raw_device` and `queue_family_index` belong to the active Vulkan device.
            let command_pool = unsafe { raw_device.create_command_pool(&pool_info, None) }.ok()?;
            log::info!("OHOS GPU views: Vulkan VK_OHOS_surface zero-copy swapchain enabled");
            Some(Self {
                raw_instance,
                raw_device,
                physical_device,
                raw_queue,
                queue_family_index,
                surface_loader,
                swapchain_loader,
                create_surface_ohos,
                command_pool,
                blit: None,
            })
        }

        fn destroy_command_pool(&mut self) {
            if self.command_pool != vk::CommandPool::null() {
                // SAFETY: caller ensures all views/command buffers using this pool are dropped
                // and the Vulkan queue is idle before tearing down `Device`.
                unsafe {
                    let _ = self.raw_device.queue_wait_idle(self.raw_queue);
                    self.raw_device
                        .destroy_command_pool(self.command_pool, None);
                }
                self.command_pool = vk::CommandPool::null();
            }
        }
    }

    impl Drop for VulkanPresenter {
        fn drop(&mut self) {
            self.destroy_command_pool();
        }
    }

    struct VulkanFrameSync {
        cmd: vk::CommandBuffer,
        render_done: vk::Semaphore,
        in_flight: vk::Fence,
        submitted: bool,
    }

    struct VulkanSwapchain {
        raw: vk::SwapchainKHR,
        desired_extent: (u32, u32),
        extent: vk::Extent2D,
        wgpu_format: wgpu::TextureFormat,
        direct_copy: bool,
        images: Vec<vk::Image>,
        present_ready: Vec<vk::Semaphore>,
        acquire_fence: vk::Fence,
        frames: [VulkanFrameSync; FRAMES_IN_FLIGHT],
        frame_cursor: usize,
        needs_recreate: bool,
    }

    impl VulkanSwapchain {
        fn create(
            presenter: &VulkanPresenter,
            vk_surface: vk::SurfaceKHR,
            desired: (u32, u32),
        ) -> Option<Self> {
            // SAFETY: `vk_surface` is valid and owned by `VulkanWindow`.
            let supported = unsafe {
                presenter
                    .surface_loader
                    .get_physical_device_surface_support(
                        presenter.physical_device,
                        presenter.queue_family_index,
                        vk_surface,
                    )
            }
            .ok()?;
            if !supported {
                log::warn!("OHOS GPU views: Vulkan queue family cannot present to OHOS surface");
                return None;
            }
            // SAFETY: `physical_device` and `vk_surface` are valid.
            let caps = unsafe {
                presenter
                    .surface_loader
                    .get_physical_device_surface_capabilities(presenter.physical_device, vk_surface)
            }
            .ok()?;
            let formats = unsafe {
                presenter
                    .surface_loader
                    .get_physical_device_surface_formats(presenter.physical_device, vk_surface)
            }
            .ok()?;
            let present_modes = unsafe {
                presenter
                    .surface_loader
                    .get_physical_device_surface_present_modes(
                        presenter.physical_device,
                        vk_surface,
                    )
            }
            .ok()?;

            let (surface_format, wgpu_format) = pick_vulkan_surface_format(&formats)?;
            let extent_tuple = choose_swapchain_extent(
                desired,
                (caps.current_extent.width, caps.current_extent.height),
                (caps.min_image_extent.width, caps.min_image_extent.height),
                (caps.max_image_extent.width, caps.max_image_extent.height),
            );
            let extent = vk::Extent2D {
                width: extent_tuple.0,
                height: extent_tuple.1,
            };
            let image_count =
                choose_swapchain_image_count(caps.min_image_count, caps.max_image_count);
            let direct_copy = wgpu_format == wgpu::TextureFormat::Rgba8Unorm
                && caps
                    .supported_usage_flags
                    .contains(vk::ImageUsageFlags::TRANSFER_DST);
            let mut image_usage = vk::ImageUsageFlags::COLOR_ATTACHMENT;
            if direct_copy {
                image_usage |= vk::ImageUsageFlags::TRANSFER_DST;
            }
            let composite_alpha = pick_composite_alpha(caps.supported_composite_alpha);
            let present_mode = if present_modes.contains(&vk::PresentModeKHR::MAILBOX) {
                vk::PresentModeKHR::MAILBOX
            } else {
                vk::PresentModeKHR::FIFO
            };
            let pre_transform = if caps
                .supported_transforms
                .contains(vk::SurfaceTransformFlagsKHR::IDENTITY)
            {
                vk::SurfaceTransformFlagsKHR::IDENTITY
            } else {
                caps.current_transform
            };

            let create_info = vk::SwapchainCreateInfoKHR::default()
                .surface(vk_surface)
                .min_image_count(image_count)
                .image_format(surface_format.format)
                .image_color_space(surface_format.color_space)
                .image_extent(extent)
                .image_array_layers(1)
                .image_usage(image_usage)
                .image_sharing_mode(vk::SharingMode::EXCLUSIVE)
                .pre_transform(pre_transform)
                .composite_alpha(composite_alpha)
                .present_mode(present_mode)
                .clipped(true);

            // SAFETY: all fields in `create_info` satisfy Vulkan surface capabilities.
            let raw = match unsafe {
                presenter
                    .swapchain_loader
                    .create_swapchain(&create_info, None)
            } {
                Ok(sc) => sc,
                Err(err) => {
                    log::warn!("OHOS GPU views: vkCreateSwapchainKHR failed ({err})");
                    return None;
                }
            };
            // SAFETY: `raw` is a newly created valid swapchain.
            let images = match unsafe { presenter.swapchain_loader.get_swapchain_images(raw) } {
                Ok(imgs) if !imgs.is_empty() => imgs,
                _ => {
                    unsafe { presenter.swapchain_loader.destroy_swapchain(raw, None) };
                    return None;
                }
            };
            let alloc_info = vk::CommandBufferAllocateInfo::default()
                .command_pool(presenter.command_pool)
                .level(vk::CommandBufferLevel::PRIMARY)
                .command_buffer_count(FRAMES_IN_FLIGHT as u32);
            // SAFETY: `command_pool` belongs to `raw_device`.
            let cmds = match unsafe { presenter.raw_device.allocate_command_buffers(&alloc_info) } {
                Ok(cmds) => cmds,
                Err(_) => {
                    unsafe { presenter.swapchain_loader.destroy_swapchain(raw, None) };
                    return None;
                }
            };
            let acquire_fence = match unsafe {
                presenter
                    .raw_device
                    .create_fence(&vk::FenceCreateInfo::default(), None)
            } {
                Ok(f) => f,
                Err(_) => {
                    unsafe {
                        presenter
                            .raw_device
                            .free_command_buffers(presenter.command_pool, &cmds);
                        presenter.swapchain_loader.destroy_swapchain(raw, None);
                    }
                    return None;
                }
            };
            let cleanup_base = || unsafe {
                presenter.raw_device.destroy_fence(acquire_fence, None);
                presenter
                    .raw_device
                    .free_command_buffers(presenter.command_pool, &cmds);
                presenter.swapchain_loader.destroy_swapchain(raw, None);
            };
            let mut present_ready = Vec::with_capacity(images.len());
            for _ in 0..images.len() {
                match unsafe {
                    presenter
                        .raw_device
                        .create_semaphore(&vk::SemaphoreCreateInfo::default(), None)
                } {
                    Ok(sem) => present_ready.push(sem),
                    Err(_) => {
                        unsafe {
                            for sem in present_ready {
                                presenter.raw_device.destroy_semaphore(sem, None);
                            }
                        }
                        cleanup_base();
                        return None;
                    }
                }
            }
            let mut frames_vec = Vec::with_capacity(FRAMES_IN_FLIGHT);
            for &cmd in &cmds {
                let render_done = unsafe {
                    presenter
                        .raw_device
                        .create_semaphore(&vk::SemaphoreCreateInfo::default(), None)
                };
                let in_flight = unsafe {
                    presenter
                        .raw_device
                        .create_fence(&vk::FenceCreateInfo::default(), None)
                };
                match (render_done, in_flight) {
                    (Ok(render_done), Ok(in_flight)) => {
                        frames_vec.push(VulkanFrameSync {
                            cmd,
                            render_done,
                            in_flight,
                            submitted: false,
                        });
                    }
                    (rd, fl) => {
                        unsafe {
                            if let Ok(s) = rd {
                                presenter.raw_device.destroy_semaphore(s, None);
                            }
                            if let Ok(f) = fl {
                                presenter.raw_device.destroy_fence(f, None);
                            }
                            for prev in frames_vec {
                                presenter
                                    .raw_device
                                    .destroy_semaphore(prev.render_done, None);
                                presenter.raw_device.destroy_fence(prev.in_flight, None);
                            }
                            for sem in present_ready {
                                presenter.raw_device.destroy_semaphore(sem, None);
                            }
                        }
                        cleanup_base();
                        return None;
                    }
                }
            }
            let Ok(frames): std::result::Result<[VulkanFrameSync; FRAMES_IN_FLIGHT], _> =
                frames_vec.try_into()
            else {
                return None;
            };
            log::info!(
                "OHOS GPU views: Vulkan swapchain {}x{}, {} images, {:?}, {:?}, alpha={:?}, direct_copy={}",
                extent.width,
                extent.height,
                images.len(),
                wgpu_format,
                present_mode,
                composite_alpha,
                direct_copy,
            );
            Some(Self {
                raw,
                desired_extent: desired,
                extent,
                wgpu_format,
                direct_copy,
                images,
                present_ready,
                acquire_fence,
                frames,
                frame_cursor: 0,
                needs_recreate: false,
            })
        }

        fn destroy(self, device: &wgpu::Device, presenter: &VulkanPresenter) {
            let _ = device.poll(wgpu::PollType::Wait {
                submission_index: None,
                timeout: None,
            });
            // SAFETY: queue is drained before destroying fences, semaphores,
            // command buffers, and swapchain.
            unsafe {
                let _ = presenter.raw_device.queue_wait_idle(presenter.raw_queue);
                let mut cmds = Vec::with_capacity(self.frames.len());
                for frame in self.frames {
                    cmds.push(frame.cmd);
                    presenter
                        .raw_device
                        .destroy_semaphore(frame.render_done, None);
                    presenter.raw_device.destroy_fence(frame.in_flight, None);
                }
                for sem in self.present_ready {
                    presenter.raw_device.destroy_semaphore(sem, None);
                }
                presenter
                    .raw_device
                    .free_command_buffers(presenter.command_pool, &cmds);
                presenter.raw_device.destroy_fence(self.acquire_fence, None);
                presenter.swapchain_loader.destroy_swapchain(self.raw, None);
            }
        }
    }

    fn pick_vulkan_surface_format(
        formats: &[vk::SurfaceFormatKHR],
    ) -> Option<(vk::SurfaceFormatKHR, wgpu::TextureFormat)> {
        let map = |f: vk::Format| match f {
            vk::Format::R8G8B8A8_UNORM => Some(wgpu::TextureFormat::Rgba8Unorm),
            vk::Format::B8G8R8A8_UNORM => Some(wgpu::TextureFormat::Bgra8Unorm),
            vk::Format::R8G8B8A8_SRGB => Some(wgpu::TextureFormat::Rgba8UnormSrgb),
            vk::Format::B8G8R8A8_SRGB => Some(wgpu::TextureFormat::Bgra8UnormSrgb),
            _ => None,
        };
        let preferred = [
            vk::Format::R8G8B8A8_UNORM,
            vk::Format::B8G8R8A8_UNORM,
            vk::Format::R8G8B8A8_SRGB,
            vk::Format::B8G8R8A8_SRGB,
        ];
        for wanted in preferred {
            if let Some(&sf) = formats.iter().find(|sf| {
                sf.format == wanted && sf.color_space == vk::ColorSpaceKHR::SRGB_NONLINEAR
            }) {
                return Some((sf, map(sf.format)?));
            }
        }
        for &sf in formats {
            if let Some(wf) = map(sf.format) {
                return Some((sf, wf));
            }
        }
        None
    }

    fn pick_composite_alpha(flags: vk::CompositeAlphaFlagsKHR) -> vk::CompositeAlphaFlagsKHR {
        for candidate in [
            vk::CompositeAlphaFlagsKHR::PRE_MULTIPLIED,
            vk::CompositeAlphaFlagsKHR::INHERIT,
            vk::CompositeAlphaFlagsKHR::POST_MULTIPLIED,
            vk::CompositeAlphaFlagsKHR::OPAQUE,
        ] {
            if flags.contains(candidate) {
                return candidate;
            }
        }
        vk::CompositeAlphaFlagsKHR::OPAQUE
    }

    struct VulkanWindow {
        // `swapchain` and `vk_surface` are explicitly destroyed via `destroy()`
        // BEFORE `window` drops.
        window: NativeWindow,
        vk_surface: vk::SurfaceKHR,
        swapchain: Option<VulkanSwapchain>,
        geometry: (u32, u32),
    }

    impl VulkanWindow {
        fn new(presenter: &VulkanPresenter, window: NativeWindow) -> Option<Self> {
            let info = VkSurfaceCreateInfoOHOS {
                s_type: VK_STRUCTURE_TYPE_SURFACE_CREATE_INFO_OHOS,
                p_next: std::ptr::null(),
                flags: 0,
                window: window.raw().cast(),
            };
            let mut vk_surface = vk::SurfaceKHR::null();
            // SAFETY: `raw_instance` enabled `VK_OHOS_surface` and `window` is a
            // retained `OHNativeWindow*` that outlives `vk_surface`.
            let res = unsafe {
                (presenter.create_surface_ohos)(
                    presenter.raw_instance.handle(),
                    &info,
                    std::ptr::null(),
                    &mut vk_surface,
                )
            };
            if res != vk::Result::SUCCESS || vk_surface == vk::SurfaceKHR::null() {
                log::warn!("OHOS GPU views: vkCreateSurfaceOHOS failed ({res:?})");
                return None;
            }
            Some(Self {
                window,
                vk_surface,
                swapchain: None,
                geometry: (0, 0),
            })
        }

        fn ensure_swapchain(
            &mut self,
            device: &wgpu::Device,
            presenter: &VulkanPresenter,
            width: u32,
            height: u32,
        ) -> Option<&mut VulkanSwapchain> {
            let recreate = match self.swapchain.as_ref() {
                Some(sc) => {
                    should_recreate_swapchain(sc.needs_recreate, sc.desired_extent, (width, height))
                }
                None => true,
            };
            if recreate {
                if let Some(old) = self.swapchain.take() {
                    old.destroy(device, presenter);
                }
                if self.geometry != (width, height) {
                    if let Err(err) = self.window.set_buffer_geometry(width as i32, height as i32) {
                        log::warn!("OHOS GPU views: set_buffer_geometry failed ({err})");
                    } else {
                        self.geometry = (width, height);
                    }
                }
                self.swapchain =
                    VulkanSwapchain::create(presenter, self.vk_surface, (width, height));
            }
            self.swapchain.as_mut()
        }

        fn destroy(mut self, device: &wgpu::Device, presenter: &VulkanPresenter) {
            if let Some(sc) = self.swapchain.take() {
                sc.destroy(device, presenter);
            }
            if self.vk_surface != vk::SurfaceKHR::null() {
                // SAFETY: swapchain is already destroyed and queue is idle.
                unsafe {
                    presenter
                        .surface_loader
                        .destroy_surface(self.vk_surface, None);
                }
                self.vk_surface = vk::SurfaceKHR::null();
            }
            drop(self.window);
        }
    }

    struct GlesWindow {
        window: NativeWindow,
        egl_surface: Option<egl::Surface>,
        geometry: (u32, u32),
        swap_interval_zero: bool,
    }

    impl GlesWindow {
        fn new(window: NativeWindow) -> Self {
            Self {
                window,
                egl_surface: None,
                geometry: (0, 0),
                swap_interval_zero: false,
            }
        }

        fn ensure_surface(
            &mut self,
            egl: &EglContext,
            width: u32,
            height: u32,
        ) -> Option<egl::Surface> {
            if self.geometry != (width, height)
                && self
                    .window
                    .set_buffer_geometry(width as i32, height as i32)
                    .is_ok()
            {
                self.geometry = (width, height);
            }
            if let Some(surface) = self.egl_surface {
                return Some(surface);
            }
            // SAFETY: `self.window` is a retained `OHNativeWindow*` that outlives
            // `egl_surface` (destroyed explicitly in `destroy()`).
            let surface = unsafe {
                egl.egl.create_window_surface(
                    egl.display,
                    egl.config,
                    self.window.raw().cast(),
                    None,
                )
            }
            .map_err(|err| {
                log::warn!("OHOS GPU views: eglCreateWindowSurface failed ({err})");
            })
            .ok()?;
            self.egl_surface = Some(surface);
            self.swap_interval_zero = false;
            Some(surface)
        }

        fn destroy(mut self, egl: &EglContext) {
            if let Some(surface) = self.egl_surface.take() {
                egl.make_pbuffer_current();
                let _ = egl.egl.destroy_surface(egl.display, surface);
            }
            drop(self.window);
        }
    }

    enum PresenterWindow {
        Vulkan(VulkanWindow),
        Gles(GlesWindow),
    }

    /// Offscreen render target owned by each view. `nsh-gpu` renderers always
    /// draw into this `Rgba8Unorm` texture; presentation copies or blits it
    /// zero-copy on the GPU into the view's native swapchain.
    struct OffscreenTarget {
        width: u32,
        height: u32,
        texture: wgpu::Texture,
        view: wgpu::TextureView,
    }

    impl OffscreenTarget {
        const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

        fn new(device: &wgpu::Device, width: u32, height: u32) -> Self {
            let texture = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("nsh GPU view target"),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: Self::FORMAT,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::COPY_SRC
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            Self {
                width,
                height,
                texture,
                view,
            }
        }
    }

    enum BackendPresenter {
        Vulkan(Box<VulkanPresenter>),
        Gles(Box<EglContext>),
    }

    /// GPU device owned exclusively by the `nsh-gpu-views` render thread.
    /// `Device::drop` tears down the Vulkan command pool while `device` is
    /// still alive, and field declaration order guarantees `device` and `queue`
    /// drop BEFORE `EglContext` on the GLES fallback.
    struct Device {
        device: wgpu::Device,
        queue: wgpu::Queue,
        presenter: Option<BackendPresenter>,
    }

    impl Drop for Device {
        fn drop(&mut self) {
            match self.presenter.as_mut() {
                Some(BackendPresenter::Vulkan(vk)) => {
                    let _ = self.device.poll(wgpu::PollType::Wait {
                        submission_index: None,
                        timeout: None,
                    });
                    vk.destroy_command_pool();
                }
                Some(BackendPresenter::Gles(egl)) => {
                    egl.make_pbuffer_current();
                }
                None => {}
            }
        }
    }

    fn request_device(adapter: &wgpu::Adapter) -> Option<(wgpu::Device, wgpu::Queue)> {
        let descriptor = wgpu::DeviceDescriptor {
            label: Some("nsh GPU views"),
            required_features: adapter.features() - wgpu::Features::all_experimental_mask(),
            required_limits: adapter.limits(),
            ..Default::default()
        };
        match block_on(adapter.request_device(&descriptor)) {
            Ok((device, queue)) => {
                device.on_uncaptured_error(Arc::new(|err: wgpu::Error| {
                    log::warn!("OHOS GPU views: {err}");
                }));
                log::info!("OHOS GPU views: {:?}", adapter.get_info());
                Some((device, queue))
            }
            Err(err) => {
                log::warn!(
                    "OHOS GPU views: request_device failed on {:?} ({err})",
                    adapter.get_info().backend
                );
                None
            }
        }
    }

    /// Opens a native HarmonyOS Vulkan device via `libvulkan.so` with
    /// `VK_KHR_surface` + `VK_OHOS_surface` enabled for zero-copy swapchain
    /// presentation (`ash::Entry::load()` in `wgpu 29` looks for
    /// `libvulkan.so.1`, which is absent on OHOS).
    fn open_vulkan_device() -> Option<Device> {
        // SAFETY: loads the system Vulkan loader shared library if available.
        let entry = match unsafe { ash::Entry::load_from("libvulkan.so") } {
            Ok(entry) => entry,
            Err(err) => {
                log::debug!("OHOS GPU views: libvulkan.so unavailable ({err})");
                return None;
            }
        };
        // SAFETY: `entry` was loaded from `libvulkan.so`.
        let instance_api_version = match unsafe { entry.try_enumerate_instance_version() } {
            Ok(Some(version)) => version,
            Ok(None) => vk::API_VERSION_1_0,
            Err(err) => {
                log::debug!("OHOS GPU views: vkEnumerateInstanceVersion failed ({err})");
                return None;
            }
        };
        let flags = wgpu::InstanceFlags::empty().with_env();
        let mut extensions = match wgpu::hal::vulkan::Instance::desired_extensions(
            &entry,
            instance_api_version,
            flags,
        ) {
            Ok(ext) => ext,
            Err(err) => {
                log::debug!("OHOS GPU views: Vulkan extension query failed ({err})");
                return None;
            }
        };
        // Enable `VK_KHR_surface` + `VK_OHOS_surface` when advertised by the OHOS loader.
        if let Ok(available) = unsafe { entry.enumerate_instance_extension_properties(None) } {
            let has = |target: &CStr| {
                available
                    .iter()
                    .any(|p| p.extension_name_as_c_str().ok() == Some(target))
            };
            if has(khr::surface::NAME) && !extensions.contains(&khr::surface::NAME) {
                extensions.push(khr::surface::NAME);
            }
            if has(VK_OHOS_SURFACE_EXT) && !extensions.contains(&VK_OHOS_SURFACE_EXT) {
                extensions.push(VK_OHOS_SURFACE_EXT);
            }
        }
        let api_version = if instance_api_version < vk::API_VERSION_1_1 {
            vk::API_VERSION_1_0
        } else {
            vk::API_VERSION_1_3
        };
        let app_info = vk::ApplicationInfo::default()
            .application_name(c"nsh-gpu-views")
            .application_version(1)
            .engine_name(c"wgpu-hal")
            .engine_version(2)
            .api_version(api_version);
        let ext_ptrs: Vec<*const std::ffi::c_char> =
            extensions.iter().map(|ext| ext.as_ptr()).collect();
        let create_info = vk::InstanceCreateInfo::default()
            .application_info(&app_info)
            .enabled_extension_names(&ext_ptrs);
        // SAFETY: `create_info` references stack-local `app_info` and `ext_ptrs` for this call.
        let raw_instance = match unsafe { entry.create_instance(&create_info, None) } {
            Ok(inst) => inst,
            Err(err) => {
                log::debug!("OHOS GPU views: vkCreateInstance failed ({err})");
                return None;
            }
        };
        // SAFETY: `raw_instance` was created from `entry` with `extensions` and `api_version`;
        // `drop_callback` is `None` so `wgpu-hal` owns destroying `raw_instance`.
        let hal_instance = match unsafe {
            wgpu::hal::vulkan::Instance::from_raw(
                entry,
                raw_instance,
                instance_api_version,
                0,
                None,
                extensions,
                flags,
                wgpu::MemoryBudgetThresholds::default(),
                false,
                None,
            )
        } {
            Ok(inst) => inst,
            Err(err) => {
                log::debug!("OHOS GPU views: wgpu-hal Vulkan init failed ({err})");
                return None;
            }
        };
        // SAFETY: `hal_instance` is a valid `wgpu_hal::vulkan::Instance`.
        let instance = unsafe { wgpu::Instance::from_hal::<wgpu::hal::api::Vulkan>(hal_instance) };
        let adapter = match block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            ..Default::default()
        })) {
            Ok(adapter) => adapter,
            Err(err) => {
                log::debug!("OHOS GPU views: no Vulkan adapter ({err})");
                return None;
            }
        };
        let (device, queue) = request_device(&adapter)?;
        let presenter = VulkanPresenter::new(&device)?;
        Some(Device {
            presenter: Some(BackendPresenter::Vulkan(Box::new(presenter))),
            device,
            queue,
        })
    }

    /// Opens an OpenGL ES 3.x fallback device on a thread-local EGL context
    /// capable of zero-copy `EGLWindowSurface` presentation.
    fn open_gles_device() -> Option<Device> {
        let egl = EglContext::new()?;
        // SAFETY: `egl`'s OpenGL ES 3.x context is current on this render thread
        // and stays current until all returned `wgpu` objects drop.
        let exposed = unsafe {
            wgpu::hal::gles::Adapter::new_external(
                |name| egl.proc_address(name),
                wgpu::GlBackendOptions::default(),
            )
        }?;
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            backends: wgpu::Backends::empty(),
            flags: wgpu::InstanceFlags::empty().with_env(),
            ..wgpu::InstanceDescriptor::new_without_display_handle()
        });
        // SAFETY: `exposed` is a valid `wgpu_hal::gles::Adapter` created on this thread.
        let adapter = unsafe { instance.create_adapter_from_hal::<wgpu::hal::api::Gles>(exposed) };
        let (device, queue) = request_device(&adapter)?;
        Some(Device {
            presenter: Some(BackendPresenter::Gles(Box::new(egl))),
            device,
            queue,
        })
    }

    fn open_device() -> Option<Device> {
        if let Some(device) = open_vulkan_device() {
            return Some(device);
        }
        if let Some(device) = open_gles_device() {
            return Some(device);
        }
        log::warn!("OHOS GPU views: no Vulkan or OpenGL ES adapter available; they draw nothing");
        None
    }

    #[derive(Default)]
    struct Shared {
        due: AtomicBool,
        hidden: AtomicBool,
        has_window: AtomicBool,
    }

    #[derive(Default)]
    struct Outbox {
        events: Vec<(NodeId, Arc<str>, JsonValue)>,
    }

    enum Command {
        Set(NodeId, Arc<Shared>, Option<GpuSource>),
        Props(NodeId, Vec<(Arc<str>, Option<JsonValue>)>),
        Number(NodeId, Arc<str>, f64),
        Color(NodeId, Arc<str>, Rgba),
        Size(NodeId, (u32, u32), f32),
        SurfaceCreated(NodeId, NativeWindow),
        SurfaceChanged(NodeId, Option<(u32, u32)>),
        SurfaceDestroyed(NodeId, TeardownBarrier),
        Remove(NodeId, TeardownBarrier),
    }

    #[derive(Default)]
    struct WorkerState {
        commands: Vec<Command>,
        frame_pending: bool,
        shutdown: bool,
    }

    struct WorkerShared {
        state: Mutex<WorkerState>,
        cv: Condvar,
        exited: AtomicBool,
    }

    impl WorkerShared {
        fn new() -> Self {
            Self {
                state: Mutex::default(),
                cv: Condvar::new(),
                exited: AtomicBool::new(false),
            }
        }

        fn push(&self, command: Command) {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if state.shutdown {
                if let Command::SurfaceDestroyed(_, barrier) | Command::Remove(_, barrier) = command
                {
                    barrier.signal();
                }
                return;
            }
            state.commands.push(command);
            self.cv.notify_one();
        }

        fn request_frame(&self) {
            let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
            if !state.shutdown && !state.frame_pending {
                state.frame_pending = true;
                self.cv.notify_one();
            }
        }
    }

    struct RenderView {
        shared: Arc<Shared>,
        renderer: Option<Box<dyn GpuRenderer>>,
        prepared: bool,
        // Replaced with the renderer so older wakers cannot dirty its successor.
        external_dirty: Arc<AtomicBool>,
        made: Instant,
        pixels: (u32, u32),
        scale: f32,
        dirty: bool,
        retry_count: u8,
        target: Option<OffscreenTarget>,
        window: Option<PresenterWindow>,
    }

    impl RenderView {
        fn update_flags(&self) {
            let due = self.renderer.is_some()
                && (self.dirty
                    || self.external_dirty.load(Ordering::Acquire)
                    || self.renderer.as_ref().is_some_and(|r| r.animating()));
            self.shared.due.store(due, Ordering::Release);
            self.shared
                .has_window
                .store(self.window.is_some(), Ordering::Release);
        }

        fn destroy_window(&mut self, device: Option<&Device>) {
            let Some(window) = self.window.take() else {
                return;
            };
            match (window, device) {
                (PresenterWindow::Vulkan(vk_win), Some(dev)) => {
                    if let Some(BackendPresenter::Vulkan(vk)) = dev.presenter.as_ref() {
                        vk_win.destroy(&dev.device, vk);
                    }
                }
                (PresenterWindow::Gles(gles_win), Some(dev)) => {
                    if let Some(BackendPresenter::Gles(egl)) = dev.presenter.as_ref() {
                        gles_win.destroy(egl);
                    }
                }
                _ => {}
            }
            self.shared.has_window.store(false, Ordering::Release);
        }
    }

    fn has_area((w, h): (u32, u32)) -> bool {
        w > 0 && h > 0
    }

    struct WorkerExitGuard(Arc<WorkerShared>);

    impl Drop for WorkerExitGuard {
        fn drop(&mut self) {
            self.0.exited.store(true, Ordering::Release);
        }
    }

    fn run_worker(
        shared: Arc<WorkerShared>,
        outbox: Arc<Mutex<Outbox>>,
        dispatcher: std::sync::Weak<Dispatcher>,
    ) {
        let _exit = WorkerExitGuard(shared.clone());
        let mut device = open_device();
        let mut views: FxHashMap<NodeId, RenderView> = FxHashMap::default();
        let pending = Arc::new(AtomicUsize::new(0));

        loop {
            let (commands, want_frame, shutdown) = {
                let mut state = shared.state.lock().unwrap_or_else(PoisonError::into_inner);
                while state.commands.is_empty() && !state.frame_pending && !state.shutdown {
                    if pending.load(Ordering::Acquire) == 0 {
                        state = shared
                            .cv
                            .wait(state)
                            .unwrap_or_else(PoisonError::into_inner);
                    } else {
                        // wgpu callbacks also need polling once the last frame
                        // has stopped. Never hold the lock across a callback.
                        state = shared
                            .cv
                            .wait_timeout(state, std::time::Duration::from_millis(8))
                            .unwrap_or_else(PoisonError::into_inner)
                            .0;
                        break;
                    }
                }
                (
                    std::mem::take(&mut state.commands),
                    std::mem::take(&mut state.frame_pending),
                    state.shutdown,
                )
            };

            let mut need_frame = want_frame;
            for command in commands {
                need_frame |= apply_command(&mut views, device.as_ref(), &shared, command);
            }
            if shutdown {
                break;
            }
            let Some(dev) = device.as_mut() else {
                for view in views.values() {
                    view.shared.due.store(false, Ordering::Release);
                }
                continue;
            };
            if pending.load(Ordering::Acquire) != 0 {
                let _ = dev.device.poll(wgpu::PollType::Poll);
            }
            if !need_frame {
                continue;
            }

            let mut events = Vec::new();
            let mut request_retry = false;
            for (&id, view) in &mut views {
                request_retry |= render_and_present(dev, view, &shared, &pending, |ev| {
                    events.push((id, ev.name, ev.data));
                });
            }
            for view in views.values() {
                view.update_flags();
            }
            if request_retry && let Some(route) = dispatcher.upgrade() {
                route.request_frame();
            }
            if !events.is_empty() {
                outbox
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .events
                    .extend(events);
                if let Some(route) = dispatcher.upgrade() {
                    route.send(Message::Gpu);
                }
            }
        }

        // Strict teardown ordering: destroy every swapchain & NativeWindow
        // BEFORE dropping renderers, textures, and `device` / `EglContext`.
        for view in views.values_mut() {
            view.destroy_window(device.as_ref());
        }
        views.clear();
        drop(device);
    }

    fn prepare_renderer(
        renderer: &mut dyn GpuRenderer,
        dev: &Device,
        dirty: &Arc<AtomicBool>,
        worker: &Arc<WorkerShared>,
    ) {
        if let Some(BackendPresenter::Gles(egl)) = dev.presenter.as_ref() {
            egl.make_pbuffer_current();
        }
        let dirty = Arc::downgrade(dirty);
        let worker = Arc::downgrade(worker);
        let waker = nsh_gpu::GpuWaker::new(move || {
            if let Some(dirty) = dirty.upgrade()
                && !dirty.swap(true, Ordering::AcqRel)
                && let Some(worker) = worker.upgrade()
            {
                worker.request_frame();
            }
        });
        renderer.prepare(&GpuContext::new(&dev.device, &dev.queue).with_waker(waker));
    }

    fn apply_command(
        views: &mut FxHashMap<NodeId, RenderView>,
        device: Option<&Device>,
        worker: &Arc<WorkerShared>,
        command: Command,
    ) -> bool {
        match command {
            Command::Set(id, shared, source) => {
                let renderer = source.as_ref().and_then(|s| {
                    let made = nsh_gpu::make_renderer(s);
                    if made.is_none() {
                        log::warn!("OHOS GPU views: view {id}'s renderer is no GPU renderer");
                    }
                    made
                });
                let view = match views.entry(id) {
                    Entry::Occupied(entry) => {
                        let view = entry.into_mut();
                        view.shared = shared;
                        view.external_dirty = Arc::default();
                        view
                    }
                    Entry::Vacant(entry) => entry.insert(RenderView {
                        shared,
                        renderer: None,
                        prepared: false,
                        external_dirty: Arc::default(),
                        made: Instant::now(),
                        pixels: (0, 0),
                        scale: 1.0,
                        dirty: true,
                        retry_count: 0,
                        target: None,
                        window: None,
                    }),
                };
                view.renderer = renderer;
                view.prepared = false;
                view.made = Instant::now();
                view.dirty = true;
                view.retry_count = 0;
                if view.renderer.is_none() {
                    view.target = None;
                } else if let (Some(dev), Some(renderer)) = (device, view.renderer.as_mut()) {
                    prepare_renderer(renderer.as_mut(), dev, &view.external_dirty, worker);
                    view.prepared = true;
                }
                view.update_flags();
                view.window.is_some() && view.renderer.is_some()
            }
            Command::Props(id, props) => {
                if let Some(view) = views.get_mut(&id) {
                    if let Some(renderer) = view.renderer.as_mut() {
                        for (name, value) in &props {
                            renderer.set_prop(name, value.as_ref());
                        }
                    }
                    view.dirty = true;
                    view.retry_count = 0;
                    view.update_flags();
                    return view.window.is_some();
                }
                false
            }
            Command::Number(id, name, value) => {
                if let Some(view) = views.get_mut(&id) {
                    if let Some(renderer) = view.renderer.as_mut() {
                        renderer.set_animated_number(&name, value);
                    }
                    view.dirty = true;
                    view.retry_count = 0;
                    view.update_flags();
                    return view.window.is_some();
                }
                false
            }
            Command::Color(id, name, color) => {
                if let Some(view) = views.get_mut(&id) {
                    if let Some(renderer) = view.renderer.as_mut() {
                        renderer.set_animated_color(&name, color);
                    }
                    view.dirty = true;
                    view.retry_count = 0;
                    view.update_flags();
                    return view.window.is_some();
                }
                false
            }
            Command::Size(id, pixels, scale) => {
                if let Some(view) = views.get_mut(&id) {
                    if view.pixels != pixels || (view.scale - scale).abs() > f32::EPSILON {
                        view.pixels = pixels;
                        view.scale = scale;
                        view.dirty = true;
                        view.retry_count = 0;
                    }
                    if !has_area(pixels) {
                        view.target = None;
                    }
                    view.update_flags();
                    return has_area(pixels) && view.window.is_some();
                }
                false
            }
            Command::SurfaceCreated(id, window) => {
                if let Some(view) = views.get_mut(&id) {
                    view.destroy_window(device);
                    view.window = match device.and_then(|d| d.presenter.as_ref()) {
                        Some(BackendPresenter::Vulkan(vk)) => {
                            VulkanWindow::new(vk, window).map(PresenterWindow::Vulkan)
                        }
                        Some(BackendPresenter::Gles(_)) => {
                            Some(PresenterWindow::Gles(GlesWindow::new(window)))
                        }
                        None => None,
                    };
                    view.dirty = true;
                    view.retry_count = 0;
                    view.update_flags();
                    return view.window.is_some() && has_area(view.pixels);
                }
                false
            }
            Command::SurfaceChanged(id, surface_pixels) => {
                if let Some(view) = views.get_mut(&id) {
                    if let Some(PresenterWindow::Vulkan(vk_win)) = view.window.as_mut()
                        && let Some(sc) = vk_win.swapchain.as_mut()
                        && surface_change_needs_recreate(
                            surface_pixels,
                            (sc.extent.width, sc.extent.height),
                        )
                    {
                        sc.needs_recreate = true;
                    }
                    view.dirty = true;
                    view.retry_count = 0;
                    view.update_flags();
                    return has_area(view.pixels) && view.window.is_some();
                }
                false
            }
            Command::SurfaceDestroyed(id, barrier) => {
                if let Some(view) = views.get_mut(&id) {
                    view.destroy_window(device);
                    view.update_flags();
                }
                barrier.signal();
                false
            }
            Command::Remove(id, barrier) => {
                if let Some(mut view) = views.remove(&id) {
                    view.destroy_window(device);
                }
                barrier.signal();
                false
            }
        }
    }

    fn render_and_present(
        dev: &mut Device,
        view: &mut RenderView,
        worker: &Arc<WorkerShared>,
        pending: &Arc<AtomicUsize>,
        mut emit: impl FnMut(GpuEvent),
    ) -> bool {
        if !has_area(view.pixels) || view.window.is_none() {
            return false;
        }
        let Some(renderer) = view.renderer.as_mut() else {
            return false;
        };
        if view.shared.hidden.load(Ordering::Acquire) {
            return false;
        }
        if !view.prepared {
            prepare_renderer(renderer.as_mut(), dev, &view.external_dirty, worker);
            view.prepared = true;
        }
        view.dirty |= view.external_dirty.swap(false, Ordering::AcqRel);
        if !view.dirty && !renderer.animating() {
            return false;
        }
        let (width, height) = view.pixels;
        let target = match view.target.as_mut() {
            Some(existing) if existing.width == width && existing.height == height => existing,
            _ => {
                if let Some(BackendPresenter::Gles(egl)) = dev.presenter.as_ref() {
                    egl.make_pbuffer_current();
                }
                view.target
                    .insert(OffscreenTarget::new(&dev.device, width, height))
            }
        };

        let mut events = Vec::new();
        let mut callbacks = Vec::new();
        let outcome = match (dev.presenter.as_mut(), view.window.as_mut()) {
            (Some(BackendPresenter::Vulkan(vk)), Some(PresenterWindow::Vulkan(vk_win))) => {
                present_vulkan(
                    &dev.device,
                    &dev.queue,
                    vk,
                    vk_win,
                    target,
                    renderer.as_mut(),
                    view.scale,
                    view.made.elapsed(),
                    &mut events,
                    &mut callbacks,
                )
            }
            (Some(BackendPresenter::Gles(egl)), Some(PresenterWindow::Gles(gles_win))) => {
                present_gles(
                    &dev.device,
                    &dev.queue,
                    egl,
                    gles_win,
                    target,
                    renderer.as_mut(),
                    view.scale,
                    view.made.elapsed(),
                    &mut events,
                    &mut callbacks,
                )
            }
            _ => return false,
        };

        if !callbacks.is_empty() {
            let pending = pending.clone();
            pending.fetch_add(1, Ordering::AcqRel);
            dev.queue.on_submitted_work_done(move || {
                for done in callbacks {
                    done();
                }
                pending.fetch_sub(1, Ordering::AcqRel);
            });
        }
        for event in events {
            emit(event);
        }
        match outcome {
            PresentOutcome::Presented | PresentOutcome::Failed => {
                view.dirty = false;
                view.retry_count = 0;
                false
            }
            PresentOutcome::Retry => {
                if view.retry_count < MAX_PRESENT_RETRIES {
                    view.retry_count += 1;
                    true
                } else {
                    view.dirty = false;
                    view.retry_count = 0;
                    false
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn present_vulkan(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        presenter: &mut VulkanPresenter,
        vk_win: &mut VulkanWindow,
        target: &OffscreenTarget,
        renderer: &mut dyn GpuRenderer,
        scale: f32,
        elapsed: std::time::Duration,
        events: &mut Vec<GpuEvent>,
        callbacks: &mut Vec<Box<dyn FnOnce() + Send>>,
    ) -> PresentOutcome {
        let (width, height) = (target.width, target.height);
        for attempt in 0..2 {
            let Some(swapchain) = vk_win.ensure_swapchain(device, presenter, width, height) else {
                return PresentOutcome::Failed;
            };
            let slot_idx = swapchain.frame_cursor;
            let frame_sync = &mut swapchain.frames[slot_idx];
            if frame_sync.submitted {
                // SAFETY: `in_flight` fence was submitted by us in a prior frame.
                let waited = unsafe {
                    presenter
                        .raw_device
                        .wait_for_fences(&[frame_sync.in_flight], true, 100_000_000)
                };
                if waited.is_err() {
                    return PresentOutcome::Retry;
                }
                let _ = unsafe { presenter.raw_device.reset_fences(&[frame_sync.in_flight]) };
                frame_sync.submitted = false;
            }
            let _ = unsafe {
                presenter
                    .raw_device
                    .reset_fences(&[swapchain.acquire_fence])
            };
            // SAFETY: `swapchain.raw` and `acquire_fence` are valid and unsignaled.
            let acquire = unsafe {
                presenter.swapchain_loader.acquire_next_image(
                    swapchain.raw,
                    100_000_000,
                    vk::Semaphore::null(),
                    swapchain.acquire_fence,
                )
            };
            let (image_index, suboptimal) = match acquire {
                Ok(pair) => pair,
                Err(vk::Result::ERROR_OUT_OF_DATE_KHR) => {
                    swapchain.needs_recreate = true;
                    if attempt == 0 {
                        continue;
                    }
                    return PresentOutcome::Retry;
                }
                Err(err) => {
                    log::debug!("OHOS GPU views: vkAcquireNextImageKHR failed ({err:?})");
                    return PresentOutcome::Retry;
                }
            };
            if suboptimal {
                swapchain.needs_recreate = true;
            }
            if unsafe {
                presenter
                    .raw_device
                    .wait_for_fences(&[swapchain.acquire_fence], true, 100_000_000)
            }
            .is_err()
            {
                return PresentOutcome::Retry;
            }
            let Some(&present_ready) = swapchain.present_ready.get(image_index as usize) else {
                return PresentOutcome::Failed;
            };

            let swap_image = swapchain.images[image_index as usize];
            let swap_extent = swapchain.extent;
            let swap_format = swapchain.wgpu_format;
            let direct_copy =
                swapchain.direct_copy && swap_extent.width == width && swap_extent.height == height;
            let hal_usage = if direct_copy {
                wgpu::TextureUses::COPY_DST
            } else {
                wgpu::TextureUses::COLOR_TARGET
            };
            let wgpu_usage = if direct_copy {
                wgpu::TextureUsages::COPY_DST
            } else {
                wgpu::TextureUsages::RENDER_ATTACHMENT
            };
            let hal_desc = wgpu::hal::TextureDescriptor {
                label: Some("nsh GPU view swapchain image"),
                size: wgpu::Extent3d {
                    width: swap_extent.width,
                    height: swap_extent.height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: swap_format,
                usage: hal_usage,
                memory_flags: wgpu::hal::MemoryFlags::empty(),
                view_formats: Vec::new(),
            };
            let wgpu_desc = wgpu::TextureDescriptor {
                label: Some("nsh GPU view swapchain image"),
                size: hal_desc.size,
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: swap_format,
                usage: wgpu_usage,
                view_formats: &[],
            };
            // SAFETY: `swap_image` belongs to the active `VkSwapchainKHR`, is acquired
            // exclusively via `acquire_fence`, and `drop_callback` is a no-op with
            // `TextureMemory::External` so wgpu never destroys the swapchain image.
            let Some(hal_tex) = (unsafe {
                device.as_hal::<wgpu::hal::api::Vulkan>().map(|hal_dev| {
                    hal_dev.texture_from_raw(
                        swap_image,
                        &hal_desc,
                        Some(Box::new(|| {})),
                        wgpu::hal::vulkan::TextureMemory::External,
                    )
                })
            }) else {
                return PresentOutcome::Failed;
            };
            // SAFETY: `hal_tex` matches `wgpu_desc`.
            let swap_wgpu_tex = unsafe {
                // Each acquisition overwrites the entire image; previous
                // swapchain contents need no layout or data preservation.
                device.create_texture_from_hal::<wgpu::hal::api::Vulkan>(
                    hal_tex,
                    &wgpu_desc,
                    wgpu::TextureUses::UNINITIALIZED,
                )
            };

            let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("nsh GPU view"),
            });
            let mut frame = GpuFrame::new(GpuFrameParts::new(
                device,
                queue,
                &target.view,
                OffscreenTarget::FORMAT,
                (width, height),
                scale,
                elapsed,
                &mut encoder,
                events,
            ));
            renderer.render(&mut frame);
            callbacks.extend(frame.take_on_gpu_done());

            if direct_copy {
                encoder.copy_texture_to_texture(
                    target.texture.as_image_copy(),
                    swap_wgpu_tex.as_image_copy(),
                    wgpu::Extent3d {
                        width,
                        height,
                        depth_or_array_layers: 1,
                    },
                );
            } else {
                let blit = presenter
                    .blit
                    .get_or_insert_with(|| BlitPipeline::new(device));
                let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some("nsh GPU view blit bg"),
                    layout: &blit.bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::TextureView(&target.view),
                        },
                        wgpu::BindGroupEntry {
                            binding: 1,
                            resource: wgpu::BindingResource::Sampler(&blit.sampler),
                        },
                    ],
                });
                let pipeline = blit.pipeline_for(device, swap_format);
                let swap_view = swap_wgpu_tex.create_view(&wgpu::TextureViewDescriptor::default());
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("nsh GPU view blit"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &swap_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                pass.set_pipeline(pipeline);
                pass.set_bind_group(0, &bg, &[]);
                pass.draw(0..3, 0..1);
            }

            let render_done = swapchain.frames[slot_idx].render_done;
            let in_flight = swapchain.frames[slot_idx].in_flight;
            let cmd = swapchain.frames[slot_idx].cmd;

            // Attach `render_done` so our transition barrier waits for wgpu's submit.
            // SAFETY: `render_done` is a valid binary semaphore belonging to `raw_device`.
            unsafe {
                if let Some(hal_queue) = queue.as_hal::<wgpu::hal::api::Vulkan>() {
                    hal_queue.add_signal_semaphore(render_done, None);
                }
            }
            queue.submit([encoder.finish()]);
            drop(swap_wgpu_tex);

            let (src_layout, src_access, src_stage) = if direct_copy {
                (
                    vk::ImageLayout::TRANSFER_DST_OPTIMAL,
                    vk::AccessFlags::TRANSFER_WRITE,
                    vk::PipelineStageFlags::TRANSFER,
                )
            } else {
                (
                    vk::ImageLayout::COLOR_ATTACHMENT_OPTIMAL,
                    vk::AccessFlags::COLOR_ATTACHMENT_WRITE,
                    vk::PipelineStageFlags::COLOR_ATTACHMENT_OUTPUT,
                )
            };

            // Record a single layout barrier (`src_layout` -> `PRESENT_SRC_KHR`)
            // and submit on the same Vulkan queue before presenting.
            // SAFETY: `cmd` is idle (we waited on `in_flight`), `swap_image` is acquired.
            let submitted_barrier = unsafe {
                let dev = &presenter.raw_device;
                dev.reset_command_buffer(cmd, vk::CommandBufferResetFlags::empty())
                    .and_then(|()| {
                        dev.begin_command_buffer(
                            cmd,
                            &vk::CommandBufferBeginInfo::default()
                                .flags(vk::CommandBufferUsageFlags::ONE_TIME_SUBMIT),
                        )
                    })
                    .and_then(|()| {
                        let barrier = vk::ImageMemoryBarrier::default()
                            .old_layout(src_layout)
                            .new_layout(vk::ImageLayout::PRESENT_SRC_KHR)
                            .src_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .dst_queue_family_index(vk::QUEUE_FAMILY_IGNORED)
                            .image(swap_image)
                            .subresource_range(vk::ImageSubresourceRange {
                                aspect_mask: vk::ImageAspectFlags::COLOR,
                                base_mip_level: 0,
                                level_count: 1,
                                base_array_layer: 0,
                                layer_count: 1,
                            })
                            .src_access_mask(src_access)
                            .dst_access_mask(vk::AccessFlags::empty());
                        dev.cmd_pipeline_barrier(
                            cmd,
                            src_stage,
                            vk::PipelineStageFlags::BOTTOM_OF_PIPE,
                            vk::DependencyFlags::empty(),
                            &[],
                            &[],
                            &[barrier],
                        );
                        dev.end_command_buffer(cmd)
                    })
                    .and_then(|()| {
                        let wait_sems = [render_done];
                        let wait_stages = [vk::PipelineStageFlags::ALL_COMMANDS];
                        let cmds = [cmd];
                        let signal_sems = [present_ready];
                        let submit_info = vk::SubmitInfo::default()
                            .wait_semaphores(&wait_sems)
                            .wait_dst_stage_mask(&wait_stages)
                            .command_buffers(&cmds)
                            .signal_semaphores(&signal_sems);
                        dev.queue_submit(presenter.raw_queue, &[submit_info], in_flight)
                    })
            };

            if let Err(err) = submitted_barrier {
                log::warn!("OHOS GPU views: Vulkan present barrier submit failed ({err:?})");
                swapchain.needs_recreate = true;
                return PresentOutcome::Retry;
            }
            swapchain.frames[slot_idx].submitted = true;

            let wait_sems = [present_ready];
            let swapchains = [swapchain.raw];
            let image_indices = [image_index];
            let present_info = vk::PresentInfoKHR::default()
                .wait_semaphores(&wait_sems)
                .swapchains(&swapchains)
                .image_indices(&image_indices);
            // SAFETY: `swapchain.raw` and `present_ready` are valid and `image_index` is acquired.
            let outcome = match unsafe {
                presenter
                    .swapchain_loader
                    .queue_present(presenter.raw_queue, &present_info)
            } {
                Ok(false) => PresentOutcome::Presented,
                Ok(true) => {
                    swapchain.needs_recreate = true;
                    PresentOutcome::Presented
                }
                Err(vk::Result::ERROR_OUT_OF_DATE_KHR) => {
                    swapchain.needs_recreate = true;
                    PresentOutcome::Retry
                }
                Err(err) => {
                    log::debug!("OHOS GPU views: vkQueuePresentKHR failed ({err:?})");
                    swapchain.needs_recreate = true;
                    PresentOutcome::Retry
                }
            };
            swapchain.frame_cursor = (slot_idx + 1) % FRAMES_IN_FLIGHT;
            let _ = device.poll(wgpu::PollType::Poll);
            return outcome;
        }
        PresentOutcome::Retry
    }

    enum GlesAttachment {
        Texture(glow::Texture),
        Renderbuffer(glow::Renderbuffer),
    }

    #[allow(clippy::too_many_arguments)]
    fn present_gles(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        egl: &EglContext,
        gles_win: &mut GlesWindow,
        target: &OffscreenTarget,
        renderer: &mut dyn GpuRenderer,
        scale: f32,
        elapsed: std::time::Duration,
        events: &mut Vec<GpuEvent>,
        callbacks: &mut Vec<Box<dyn FnOnce() + Send>>,
    ) -> PresentOutcome {
        let (width, height) = (target.width, target.height);
        egl.make_pbuffer_current();

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("nsh GPU view"),
        });
        let mut frame = GpuFrame::new(GpuFrameParts::new(
            device,
            queue,
            &target.view,
            OffscreenTarget::FORMAT,
            (width, height),
            scale,
            elapsed,
            &mut encoder,
            events,
        ));
        renderer.render(&mut frame);
        callbacks.extend(frame.take_on_gpu_done());
        queue.submit([encoder.finish()]);

        // SAFETY: extract the raw GL texture/renderbuffer handle owned by `target.texture`
        // while `egl` context is current on this thread.
        let attachment = unsafe {
            let hal_tex = target.texture.as_hal::<wgpu::hal::api::Gles>();
            match hal_tex.as_deref().map(|t| &t.inner) {
                Some(wgpu::hal::gles::TextureInner::Texture { raw, .. }) => {
                    Some(GlesAttachment::Texture(glow::NativeTexture(raw.0)))
                }
                Some(wgpu::hal::gles::TextureInner::Renderbuffer { raw }) => Some(
                    GlesAttachment::Renderbuffer(glow::NativeRenderbuffer(raw.0)),
                ),
                _ => None,
            }
        };
        let Some(attachment) = attachment else {
            return PresentOutcome::Failed;
        };

        let Some(window_surface) = gles_win.ensure_surface(egl, width, height) else {
            return PresentOutcome::Failed;
        };
        if egl
            .egl
            .make_current(
                egl.display,
                Some(window_surface),
                Some(window_surface),
                Some(egl.context),
            )
            .is_err()
        {
            egl.make_pbuffer_current();
            return PresentOutcome::Failed;
        }
        if !gles_win.swap_interval_zero {
            let _ = egl.egl.swap_interval(egl.display, 0);
            gles_win.swap_interval_zero = true;
        }

        // SAFETY: `window_surface` and `egl.context` are current on this thread,
        // and `read_fbo` / `attachment` belong to this context.
        unsafe {
            let gl = &egl.gl;
            gl.disable(glow::SCISSOR_TEST);
            gl.color_mask(true, true, true, true);
            gl.bind_framebuffer(glow::DRAW_FRAMEBUFFER, None);
            gl.bind_framebuffer(glow::READ_FRAMEBUFFER, Some(egl.read_fbo));
            match attachment {
                GlesAttachment::Texture(raw) => {
                    gl.framebuffer_texture_2d(
                        glow::READ_FRAMEBUFFER,
                        glow::COLOR_ATTACHMENT0,
                        glow::TEXTURE_2D,
                        Some(raw),
                        0,
                    );
                }
                GlesAttachment::Renderbuffer(raw) => {
                    gl.framebuffer_renderbuffer(
                        glow::READ_FRAMEBUFFER,
                        glow::COLOR_ATTACHMENT0,
                        glow::RENDERBUFFER,
                        Some(raw),
                    );
                }
            }
            // Flip Y when blitting wgpu's offscreen texture onto the EGL window
            // default framebuffer (matching wgpu-hal's GLES presentation path).
            gl.blit_framebuffer(
                0,
                height as i32,
                width as i32,
                0,
                0,
                0,
                width as i32,
                height as i32,
                glow::COLOR_BUFFER_BIT,
                glow::NEAREST,
            );
            match attachment {
                GlesAttachment::Texture(_) => {
                    gl.framebuffer_texture_2d(
                        glow::READ_FRAMEBUFFER,
                        glow::COLOR_ATTACHMENT0,
                        glow::TEXTURE_2D,
                        None,
                        0,
                    );
                }
                GlesAttachment::Renderbuffer(_) => {
                    gl.framebuffer_renderbuffer(
                        glow::READ_FRAMEBUFFER,
                        glow::COLOR_ATTACHMENT0,
                        glow::RENDERBUFFER,
                        None,
                    );
                }
            }
            gl.bind_framebuffer(glow::READ_FRAMEBUFFER, None);
        }
        let outcome = match egl.egl.swap_buffers(egl.display, window_surface) {
            Ok(()) => PresentOutcome::Presented,
            Err(_) => PresentOutcome::Retry,
        };
        egl.make_pbuffer_current();
        outcome
    }

    struct WorkerHandle {
        shared: Arc<WorkerShared>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl Drop for WorkerHandle {
        fn drop(&mut self) {
            {
                let mut state = self
                    .shared
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                state.shutdown = true;
                self.shared.cv.notify_all();
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn surface_size(xc_raw: &XComponentRaw, window_raw: WindowRaw) -> Option<(u32, u32)> {
        xc_raw
            .size(window_raw)
            .ok()
            .filter(|s| s.width > 0 && s.height > 0)
            .map(|s| {
                (
                    s.width.min(u64::from(u32::MAX)) as u32,
                    s.height.min(u64::from(u32::MAX)) as u32,
                )
            })
    }

    static NEXT_SURFACE_SEQ: AtomicU64 = AtomicU64::new(1);

    type Placement = ((f32, f32), [f32; 4]);

    struct GpuXComponent {
        native: NativeNode,
        xcomponent: NativeXComponent,
        applied_box: Cell<Option<Placement>>,
        applied_rate: Cell<Option<(i32, i32, i32)>>,
        disposed: Cell<bool>,
    }

    impl GpuXComponent {
        fn new(
            id: NodeId,
            worker: Arc<WorkerShared>,
            dispatcher: std::sync::Weak<Dispatcher>,
        ) -> Result<Self> {
            let seq = NEXT_SURFACE_SEQ.fetch_add(1, Ordering::Relaxed);
            let name = format!("nsh-gpu-view-{id}-{seq}");
            let native = XComponent::new()?.into_node();
            {
                let node = native.borrow();
                node.set_length_metric_unit(LengthMetricUnit::Vp)?;
                node.set_string_attribute(A::XComponentId, name)?;
                node.set_i32_attribute(A::HitTestBehavior, HitTestMode::None.into())?;
                node.set_i32_attribute(A::AccessibilityMode, AccessibilityMode::Disabled.into())?;
                node.set_bool_attribute(A::Clip, true)?;
                node.background_color(0)?;
            }
            let xcomponent = native.borrow().native_xcomponent().ok_or_else(|| {
                napi_ohos::Error::from_reason("GPU view XComponent is unavailable")
            })?;

            let created_worker = worker.clone();
            let created_dispatch = dispatcher.clone();
            xcomponent.on_surface_created(move |_, window_raw| {
                let raw = NonNull::new(window_raw.0).ok_or_else(|| {
                    napi_ohos::Error::from_reason("GPU view native window is null")
                })?;
                // SAFETY: ArkUI lends a live `OHNativeWindow*`; we retain our own
                // reference and `on_surface_destroyed` synchronously joins the
                // worker's release before returning to ArkUI.
                let window = unsafe { NativeWindow::retain_from_ptr(raw) }
                    .map_err(|err| napi_ohos::Error::from_reason(err.to_string()))?;
                created_worker.push(Command::SurfaceCreated(id, window));
                if let Some(route) = created_dispatch.upgrade() {
                    route.request_frame();
                }
                Ok(())
            });

            let changed_worker = worker.clone();
            let changed_dispatch = dispatcher;
            xcomponent.on_surface_changed(move |xc_raw, window_raw| {
                let surface_pixels = surface_size(&xc_raw, window_raw);
                changed_worker.push(Command::SurfaceChanged(id, surface_pixels));
                if let Some(route) = changed_dispatch.upgrade() {
                    route.request_frame();
                }
                Ok(())
            });

            xcomponent.on_surface_destroyed(move |_, _| {
                let barrier = TeardownBarrier::default();
                worker.push(Command::SurfaceDestroyed(id, barrier.clone()));
                barrier.wait(&worker);
                Ok(())
            });

            xcomponent.register_callback()?;
            Ok(Self {
                native,
                xcomponent,
                applied_box: Cell::new(None),
                applied_rate: Cell::new(None),
                disposed: Cell::new(false),
            })
        }

        fn place(&self, size: (f32, f32), radii: [f32; 4]) -> Result<bool> {
            if self.applied_box.get() == Some((size, radii)) {
                return Ok(false);
            }
            self.applied_box.set(Some((size, radii)));
            let node = self.native.borrow();
            node.width(size.0)?;
            node.height(size.1)?;
            node.set_number_slice_attribute(A::BorderRadius, &radii.map(Number::Float))?;
            Ok(true)
        }

        fn set_rate(&self, active: bool, hz: i32) {
            let range = if active {
                (hz, hz, hz)
            } else {
                (0, hz, hz.min(60))
            };
            if self.applied_rate.get() == Some(range) {
                return;
            }
            if self
                .xcomponent
                .set_frame_rate(range.0, range.1, range.2)
                .is_ok()
            {
                self.applied_rate.set(Some(range));
            }
        }

        fn hide(&self) {
            if self.native.borrow().is_owned() {
                let node = self.native.borrow();
                let _ = node.opacity(0.0);
                let _ = node.set_i32_attribute(A::Visibility, 2);
            }
        }

        fn dispose(&self, parent: Option<&NativeNode>) -> Result<()> {
            if self.disposed.replace(true) {
                return Ok(());
            }
            self.xcomponent.unregister_callbacks();
            if !self.native.borrow().is_owned() {
                return Ok(());
            }
            node_registry::unregister(&self.native.borrow());
            let index = parent.and_then(|parent| {
                parent
                    .borrow()
                    .children()
                    .iter()
                    .position(|child| Rc::ptr_eq(child, &self.native))
            });
            match (parent, index) {
                (Some(parent), Some(index)) => {
                    if self.native.borrow().parent()?.is_some() {
                        parent.borrow_mut().remove_child(index)?;
                    } else {
                        parent.borrow_mut().children_mut().remove(index);
                    }
                }
                _ => self.native.borrow().remove_from_parent()?,
            }
            self.native.borrow_mut().dispose()?;
            Ok(())
        }
    }

    struct UiView {
        owner: Weak<Node>,
        parent: NativeNode,
        surface: GpuXComponent,
        shared: Arc<Shared>,
        cached_pixels: (u32, u32),
        scale: f32,
    }

    impl UiView {
        fn wants_frame(&self) -> bool {
            self.shared.due.load(Ordering::Acquire)
                && !self.shared.hidden.load(Ordering::Acquire)
                && has_area(self.cached_pixels)
        }
    }

    /// Surface-level coordinator for all mounted `MountItem::GpuView` nodes on the UI thread.
    pub(crate) struct GpuViews {
        dispatcher: std::sync::Weak<Dispatcher>,
        rate: Arc<FrameRate>,
        outbox: Arc<Mutex<Outbox>>,
        worker: RefCell<Option<WorkerHandle>>,
        views: RefCell<FxHashMap<NodeId, UiView>>,
        vote: RefCell<Vote>,
    }

    impl GpuViews {
        pub(crate) fn new(dispatcher: std::sync::Weak<Dispatcher>, rate: Arc<FrameRate>) -> Self {
            let vote = rate.gpu_vote();
            Self {
                dispatcher,
                rate,
                outbox: Arc::default(),
                worker: RefCell::default(),
                views: RefCell::default(),
                vote: RefCell::new(vote),
            }
        }

        fn ensure_worker(&self) -> Arc<WorkerShared> {
            let mut slot = self.worker.borrow_mut();
            let handle = slot.get_or_insert_with(|| {
                let shared = Arc::new(WorkerShared::new());
                let worker_shared = shared.clone();
                let outbox = self.outbox.clone();
                let dispatcher = self.dispatcher.clone();
                let thread = std::thread::Builder::new()
                    .name("nsh-gpu-views".into())
                    .spawn(move || run_worker(worker_shared, outbox, dispatcher))
                    .map_err(|err| {
                        log::warn!("OHOS GPU views: failed to spawn render thread ({err})");
                    })
                    .ok();
                if thread.is_none() {
                    shared.exited.store(true, Ordering::Release);
                }
                WorkerHandle { shared, thread }
            });
            handle.shared.clone()
        }

        pub(crate) fn set(&self, owner: &Rc<Node>, source: Option<GpuSource>) -> Result<()> {
            let id = owner.id;
            let Some(source) = source else {
                self.remove(id);
                return Ok(());
            };
            let worker = self.ensure_worker();
            let existing_shared = {
                let mut views = self.views.borrow_mut();
                views.get_mut(&id).map(|existing| {
                    existing.owner = Rc::downgrade(owner);
                    existing.shared.due.store(true, Ordering::Release);
                    existing.shared.clone()
                })
            };
            if let Some(shared) = existing_shared {
                owner.invalidate_composites();
                worker.push(Command::Set(id, shared, Some(source)));
                owner.animator.request_frame();
                return Ok(());
            }

            let shared = Arc::new(Shared::default());
            shared.due.store(true, Ordering::Release);
            worker.push(Command::Set(id, shared.clone(), Some(source)));

            let surface = match GpuXComponent::new(id, worker.clone(), self.dispatcher.clone()) {
                Ok(surface) => surface,
                Err(err) => {
                    worker.push(Command::Remove(id, TeardownBarrier::default()));
                    return Err(err);
                }
            };
            if let Err(err) = owner.promote_direct_paint() {
                callback(|| surface.dispose(None));
                worker.push(Command::Remove(id, TeardownBarrier::default()));
                return Err(err);
            }
            let index = owner.child_index(0);
            if let Err(err) = owner
                .native
                .borrow_mut()
                .insert_child(surface.native.clone(), index)
            {
                callback(|| surface.dispose(None));
                worker.push(Command::Remove(id, TeardownBarrier::default()));
                return Err(err.into());
            }
            self.views.borrow_mut().insert(
                id,
                UiView {
                    owner: Rc::downgrade(owner),
                    parent: owner.native.clone(),
                    surface,
                    shared,
                    cached_pixels: (0, 0),
                    scale: 0.0,
                },
            );
            owner.enable_layout();
            owner.invalidate_composites();
            owner.animator.request_frame();
            Ok(())
        }

        pub(crate) fn contains(&self, id: NodeId) -> bool {
            self.views.borrow().contains_key(&id)
        }

        pub(crate) fn native(&self, id: NodeId) -> Option<NativeNode> {
            self.views
                .borrow()
                .get(&id)
                .map(|v| v.surface.native.clone())
        }

        pub(crate) fn set_props(
            &self,
            id: NodeId,
            props: &[(Arc<str>, Option<JsonValue>)],
        ) -> bool {
            let owner = {
                let views = self.views.borrow();
                let Some(view) = views.get(&id) else {
                    return false;
                };
                if !props.is_empty() {
                    view.shared.due.store(true, Ordering::Release);
                }
                view.owner.upgrade()
            };
            if !props.is_empty() {
                self.ensure_worker()
                    .push(Command::Props(id, props.to_vec()));
                if let Some(node) = owner {
                    node.animator.request_frame();
                }
            }
            true
        }

        pub(crate) fn set_animated(
            &self,
            id: NodeId,
            name: &str,
            value: AnimatedPropValue,
        ) -> bool {
            let owner = {
                let views = self.views.borrow();
                let Some(view) = views.get(&id) else {
                    return false;
                };
                view.shared.due.store(true, Ordering::Release);
                view.owner.upgrade()
            };
            let command = match value {
                AnimatedPropValue::Number(n) => Command::Number(id, name.into(), n),
                AnimatedPropValue::Color(argb) => {
                    Command::Color(id, name.into(), argb_to_rgba(argb))
                }
                _ => return true,
            };
            self.ensure_worker().push(command);
            if let Some(node) = owner {
                node.animator.request_frame();
            }
            true
        }

        pub(crate) fn remove(&self, id: NodeId) {
            let Some(view) = self.views.borrow_mut().remove(&id) else {
                return;
            };
            if let Some(owner) = view.owner.upgrade() {
                owner.invalidate_composites();
            }
            view.surface.hide();
            view.surface.xcomponent.unregister_callbacks();
            if let Some(worker) = self.worker.borrow().as_ref() {
                let barrier = TeardownBarrier::default();
                worker.shared.push(Command::Remove(id, barrier.clone()));
                barrier.wait(&worker.shared);
            }
            callback(|| view.surface.dispose(Some(&view.parent)));
            let keep_ticking = self.views.borrow().values().any(UiView::wants_frame);
            self.update_vote(keep_ticking);
        }

        pub(crate) fn reveal(&self) {
            if self.views.borrow().is_empty() {
                return;
            }
            if let Ok(any_visible_due) = self.sync_views()
                && any_visible_due
                && let Some(route) = self.dispatcher.upgrade()
            {
                route.request_frame();
            }
        }

        fn sync_views(&self) -> Result<bool> {
            let panel_hz = self.rate.desired_range().max.max(60);
            let mut size_updates = Vec::new();
            let mut dead_views = Vec::new();
            let mut wants = false;
            let mut views = self.views.borrow_mut();
            let ids: Vec<NodeId> = views.keys().copied().collect();
            for id in ids {
                let Some(view) = views.get_mut(&id) else {
                    continue;
                };
                let Some(node) = view.owner.upgrade() else {
                    if let Some(dead) = views.remove(&id) {
                        dead_views.push((id, dead));
                    }
                    continue;
                };
                let frame = node.frame.get();
                let scale = node.scale.get();
                let (pixels, effective_scale) = target_pixels(frame.width, frame.height, scale);
                if view.cached_pixels != pixels
                    || (view.scale - effective_scale).abs() > f32::EPSILON
                {
                    view.cached_pixels = pixels;
                    view.scale = effective_scale;
                    view.shared.due.store(true, Ordering::Release);
                    size_updates.push((id, pixels, effective_scale));
                }
                if view
                    .surface
                    .place((frame.width, frame.height), node.border_radii())?
                {
                    node.native
                        .borrow()
                        .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
                }
                let hidden = !node.paint_visible()
                    || node.in_culled_subtree.get()
                    || !crate::render::shader::in_sight(&node);
                view.shared.hidden.store(hidden, Ordering::Release);
                let view_wants = view.wants_frame();
                view.surface.set_rate(view_wants, panel_hz);
                wants |= view_wants;
            }
            drop(views);

            if !dead_views.is_empty() {
                for (id, dead) in dead_views {
                    dead.surface.hide();
                    dead.surface.xcomponent.unregister_callbacks();
                    if let Some(worker) = self.worker.borrow().as_ref() {
                        let barrier = TeardownBarrier::default();
                        worker.shared.push(Command::Remove(id, barrier.clone()));
                        barrier.wait(&worker.shared);
                    }
                    callback(|| dead.surface.dispose(Some(&dead.parent)));
                }
            }
            if !size_updates.is_empty() {
                let worker = self.ensure_worker();
                for (id, pixels, scale) in size_updates {
                    worker.push(Command::Size(id, pixels, scale));
                }
            }
            Ok(wants)
        }

        pub(crate) fn frame(&self) -> Result<bool> {
            if self.views.borrow().is_empty() {
                self.update_vote(false);
                return Ok(false);
            }
            let wants = self.sync_views()?;
            self.collect()?;
            if wants && let Some(worker) = self.worker.borrow().as_ref() {
                worker.shared.request_frame();
            }
            let keep_ticking = wants || self.views.borrow().values().any(UiView::wants_frame);
            self.update_vote(keep_ticking);
            Ok(keep_ticking)
        }

        pub(crate) fn collect(&self) -> Result<()> {
            let events = {
                let mut guard = self.outbox.lock().unwrap_or_else(PoisonError::into_inner);
                std::mem::take(&mut guard.events)
            };
            if !events.is_empty() {
                let mut control = None;
                for (id, name, data) in events {
                    let ctrl = control.get_or_insert_with(|| {
                        self.views
                            .borrow()
                            .values()
                            .find_map(|v| v.owner.upgrade().map(|n| n.control.clone()))
                    });
                    if let Some(ctrl) = ctrl.as_ref() {
                        ctrl.dispatch_event(
                            id,
                            EventKind::NativeEvent,
                            EventPayload::Native { name, data },
                        );
                    }
                }
            }
            let keep_ticking = self.views.borrow().values().any(UiView::wants_frame);
            self.update_vote(keep_ticking);
            Ok(())
        }

        pub(crate) fn close(&self) -> Result<()> {
            self.update_vote(false);
            let drained: Vec<UiView> = self.views.borrow_mut().drain().map(|(_, v)| v).collect();
            for view in &drained {
                view.surface.hide();
                view.surface.xcomponent.unregister_callbacks();
            }
            // Join the render thread FIRST so every swapchain and NativeWindow is
            // dropped before disposing the backing XComponents.
            self.worker.borrow_mut().take();
            for view in drained {
                callback(|| view.surface.dispose(Some(&view.parent)));
            }
            self.outbox
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .events
                .clear();
            Ok(())
        }

        fn update_vote(&self, active: bool) {
            if self.vote.borrow_mut().update(active)
                && let Some(route) = self.dispatcher.upgrade()
            {
                route.request_frame();
            }
        }
    }
}

pub(crate) use runtime::GpuViews;
