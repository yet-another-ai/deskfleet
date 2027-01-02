//! Host-owned native widgets. Factories run on the ArkTS thread before their
//! first property batch; their FrameNode owner stays retained until detachment.
//! Instance handles survive source replacement without reusing node identifiers.

use std::{
    cell::{Cell, RefCell},
    rc::Rc,
    sync::Arc,
};

use napi_derive_ohos::napi;
use napi_ohos::{
    Env,
    bindgen_prelude::{FnArgs, Function, FunctionRef, Object, ObjectRef, Uint8Array},
};
use nsh_core::{JsonValue, NodeId};
use nsh_engine::EngineControl;
use ohos_arkui_binding::{
    component::{attribute::ArkUICommonAttribute, built_in_component::Stack},
    types::advanced::LengthMetricUnit,
};
use rustc_hash::FxHashMap;

use crate::{
    interop::attachment::NativeAttachment,
    render::node::{NativeNode, Result},
};

/// One changed property of a host native component. A component receives
/// one array per batch; values cross Node-API directly without JSON strings.
#[napi(object)]
pub struct NshNativeProperty {
    /// Property name.
    pub name: String,
    /// Property value; `removed` distinguishes a removed property from null.
    #[napi(ts_type = "string | number | boolean | object | null")]
    pub value: JsonValue,
    /// The property was removed.
    pub removed: bool,
}
type Factory = FunctionRef<u32, ObjectRef>;
pub(crate) type TabFactory = FunctionRef<TabBarContext, ObjectRef>;

/// Rasterized premultiplied RGBA8888 bitmap for an inline SVG tab icon.
#[napi(object)]
#[allow(unreachable_pub)] // Node-API requires public struct and fields for generated JS object conversion.
pub struct TabSvgIcon {
    /// Raster width in physical pixels.
    pub width: u32,
    /// Raster height in physical pixels.
    pub height: u32,
    /// Premultiplied RGBA8888 pixel bytes (`width * height * 4`).
    pub pixels: Uint8Array,
}

/// Native callback ownership for the system tab bar, scoped to its surface load.
#[napi]
pub(crate) struct TabBarContext {
    context: Context,
    host: Arc<crate::app::session::Services>,
    name: String,
}
#[napi]
#[allow(unreachable_pub)] // Node-API requires public methods on its internal callback object.
impl TabBarContext {
    /// The built-in NSH component requested by the engine.
    #[napi(getter)]
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Reports the controlled value selected in a built-in mobile control.
    #[napi]
    pub fn value_changed(&self, value: serde_json::Value) {
        if self.context.active.get() {
            self.context.control.dispatch_event(
                self.context.node,
                nsh_core::EventKind::NativeEvent,
                nsh_core::EventPayload::Native {
                    name: "change".into(),
                    data: value,
                },
            );
        }
    }

    /// Supplies the intrinsic size in logical points.
    #[napi]
    pub fn size(&self, width: f64, height: f64) {
        if self.context.active.get() && [width, height].iter().all(|v| (0.0..=16384.0).contains(v))
        {
            self.context.control.set_component_size(
                self.context.node,
                nsh_core::Size::new(
                    nsh_core::Points(width as f32),
                    nsh_core::Points(height as f32),
                ),
            );
        }
    }

    /// Reports the native selection while the component remains mounted.
    #[napi]
    pub fn change(&self, index: u32) {
        if self.context.active.get() {
            self.context.control.dispatch_event(
                self.context.node,
                nsh_core::EventKind::NativeEvent,
                nsh_core::EventPayload::Native {
                    name: "change".into(),
                    data: index.into(),
                },
            );
        }
    }
    /// Supplies the tab bar's intrinsic height in vp.
    #[napi]
    pub fn height(&self, height: f64) {
        if self.context.active.get() && height.is_finite() && (0.0..=16384.0).contains(&height) {
            self.context.control.set_component_size(
                self.context.node,
                nsh_core::Size::new(nsh_core::Points::ZERO, nsh_core::Points(height as f32)),
            );
        }
    }
    /// Reports a named native event from a built-in mobile component (`open`, `select`, `close`).
    #[napi]
    pub fn emit(&self, name: String, data: serde_json::Value) {
        if self.context.active.get() {
            if name == "open" && data.as_str() == Some("touch") {
                let _ = self
                    .host
                    .haptic(nsh_core::Haptic::Impact(nsh_core::HapticImpact::Medium));
            }
            self.context.control.dispatch_event(
                self.context.node,
                nsh_core::EventKind::NativeEvent,
                nsh_core::EventPayload::Native {
                    name: name.into(),
                    data,
                },
            );
        }
    }
    /// Rasterizes an inline SVG document into premultiplied RGBA8888 pixels fitted
    /// inside a `max_px` square for the tab bar's 24 vp icon slot.
    #[napi]
    pub fn rasterize_svg(&self, markup: String, max_px: u32) -> Option<TabSvgIcon> {
        const MAX_SVG_BYTES: usize = 256 * 1024;
        if !self.context.active.get() || markup.is_empty() || markup.len() > MAX_SVG_BYTES {
            return None;
        }
        let side = max_px.clamp(1, 256);
        let raster = nsh_core::svg::rasterize(markup.as_bytes(), side).ok()?;
        Some(TabSvgIcon {
            width: raster.width,
            height: raster.height,
            pixels: raster.pixels.into(),
        })
    }
}

#[derive(Clone)]
pub(crate) struct Context {
    pub(crate) node: NodeId,
    pub(crate) control: EngineControl,
    active: Rc<Cell<bool>>,
}
#[derive(Default)]
pub(crate) struct Registry {
    factories: FxHashMap<Arc<str>, Rc<Factory>>,
    contexts: FxHashMap<u32, Context>,
    gpu_surfaces: Vec<std::rc::Weak<crate::interop::gpu_surface::GpuSurfaceInstance>>,
    next: u32,
}
#[derive(Clone, Default)]
pub(crate) struct Components(Rc<RefCell<Registry>>);
impl Components {
    pub(crate) fn register(&self, name: String, factory: Factory) -> napi_ohos::Result<()> {
        check_name(&name)?;
        self.0
            .borrow_mut()
            .factories
            .insert(name.into(), Rc::new(factory));
        Ok(())
    }
    pub(crate) fn unregister(&self, name: &str) -> napi_ohos::Result<()> {
        check_name(name)?;
        self.0.borrow_mut().factories.remove(name);
        Ok(())
    }
    pub(crate) fn clear(&self) {
        self.0.borrow_mut().factories.clear();
    }
    fn live_gpu_surfaces(&self) -> Vec<Rc<crate::interop::gpu_surface::GpuSurfaceInstance>> {
        let mut registry = self.0.borrow_mut();
        let mut live = Vec::new();
        registry.gpu_surfaces.retain(|weak| {
            if let Some(surface) = weak.upgrade() {
                live.push(surface);
                true
            } else {
                false
            }
        });
        live
    }
    pub(crate) fn tick_gpu_surfaces(&self, timestamp_ns: u64) {
        for surface in self.live_gpu_surfaces() {
            surface.on_vsync(timestamp_ns);
        }
    }
    pub(crate) fn set_gpu_surfaces_active(&self, active: bool) {
        for surface in self.live_gpu_surfaces() {
            surface.set_host_active(active);
            surface.sync_xcomponent_rate();
        }
    }
    pub(crate) fn sync_gpu_surface_rates(&self) {
        for surface in self.live_gpu_surfaces() {
            surface.sync_xcomponent_rate();
        }
    }
    pub(crate) fn context(&self, handle: u32) -> napi_ohos::Result<Context> {
        self.0
            .borrow()
            .contexts
            .get(&handle)
            .filter(|context| context.active.get())
            .cloned()
            .ok_or_else(|| napi_ohos::Error::from_reason("native component is disposed"))
    }
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn make(
        &self,
        env: Env,
        name: &str,
        node: NodeId,
        control: EngineControl,
        host: &Arc<crate::app::session::Services>,
        scale: f32,
        frame_rate: Arc<crate::app::frame_rate::FrameRate>,
        dispatcher: std::sync::Weak<crate::app::runtime::Dispatcher>,
    ) -> Result<Option<Instance>> {
        let (factory, handle, context) = {
            let mut registry = self.0.borrow_mut();
            let factory = registry.factories.get(name).cloned();
            if factory.is_none()
                && let Some(registered) = crate::interop::gpu_surface::lookup_gpu_surface(name)
            {
                drop(registry);
                let surface = crate::interop::gpu_surface::GpuSurfaceInstance::new(
                    registered,
                    node,
                    control,
                    scale,
                    frame_rate,
                    dispatcher,
                    host.max_refresh_rate(),
                )?;
                let native = surface.native.clone();
                self.0
                    .borrow_mut()
                    .gpu_surfaces
                    .push(Rc::downgrade(&surface));
                return Ok(Some(Instance {
                    name: Arc::from(name),
                    native,
                    kind: InstanceKind::GpuSurface(surface),
                    disposed: Cell::new(false),
                    #[cfg(feature = "dev")]
                    accessibility_label: RefCell::new(None),
                    #[cfg(feature = "dev")]
                    disabled: Cell::new(false),
                }));
            }
            let is_builtin_mobile = matches!(
                name,
                nsh_core::platform::TAB_BAR_COMPONENT
                    | nsh_core::platform::MENU_BUTTON_COMPONENT
                    | nsh_core::platform::CONTEXT_MENU_COMPONENT
            );
            if factory.is_none() && !is_builtin_mobile {
                log::warn!("OHOS native component is not registered: {name}");
                return Ok(None);
            }
            registry.next = registry.next.checked_add(1).ok_or_else(|| {
                napi_ohos::Error::from_reason("native component handles exhausted")
            })?;
            let handle = registry.next;
            let context = Context {
                node,
                control,
                active: Rc::new(Cell::new(true)),
            };
            registry.contexts.insert(handle, context.clone());
            (factory, handle, context)
        };
        // Release the registry borrow before calling the host: it can register
        // another factory, emit events or report intrinsic size synchronously.
        let registration = Registration {
            components: self.clone(),
            handle,
            context: context.clone(),
        };
        let value = if let Some(factory) = factory {
            factory.borrow_back(&env)?.call(handle)?
        } else {
            host.tab_bar_factory()?
                .borrow_back(&env)?
                .call(TabBarContext {
                    context,
                    host: host.clone(),
                    name: name.to_owned(),
                })?
        };
        let retained = RetainedObject {
            value: Some(value),
            env,
            disposed: Cell::new(false),
        };
        let object = retained.object()?;
        let node: Object<'_> = object.get("node")?.ok_or_else(|| {
            napi_ohos::Error::from_reason(
                "native component factory must return an object with node",
            )
        })?;
        // Ability retains the callback-scoped FrameNode until its native
        // borrowing edge is retired. The business object remains independently
        // retained for props, commands and the host's disposal callback.
        let native = Stack::new()?.into_node();
        native
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        let target = NativeAttachment::new(&native)?;
        NativeAttachment::attach(&env, target.id(), &node)?;
        Ok(Some(Instance {
            name: Arc::from(name),
            native,
            kind: InstanceKind::Host {
                target,
                retained: Some(retained),
                registration,
            },
            disposed: Cell::new(false),
            #[cfg(feature = "dev")]
            accessibility_label: RefCell::new(None),
            #[cfg(feature = "dev")]
            disabled: Cell::new(false),
        }))
    }
}
struct Registration {
    components: Components,
    handle: u32,
    context: Context,
}
impl Drop for Registration {
    fn drop(&mut self) {
        self.context.active.set(false);
        self.components.0.borrow_mut().contexts.remove(&self.handle);
    }
}
struct RetainedObject {
    value: Option<ObjectRef>,
    env: Env,
    disposed: Cell<bool>,
}
impl RetainedObject {
    fn object(&self) -> napi_ohos::Result<Object<'_>> {
        self.value
            .as_ref()
            .ok_or_else(|| napi_ohos::Error::from_reason("native component is disposed"))?
            .get_value(&self.env)
    }
    fn dispose(&self) -> napi_ohos::Result<()> {
        if self.disposed.replace(true) {
            return Ok(());
        }
        self.env.run_in_scope(|| {
            let object = self.object()?;
            let dispose: Option<Function<'_, (), ()>> = object.get("dispose")?;
            if let Some(dispose) = dispose {
                dispose.apply(object, ())?;
            }
            Ok(())
        })
    }
}
impl Drop for RetainedObject {
    fn drop(&mut self) {
        if let Err(error) = self.dispose() {
            log::error!("OHOS component disposal: {error}");
        }
        if let Some(value) = self.value.take()
            && let Err(error) = value.unref(&self.env)
        {
            log::error!("OHOS component release: {error}");
        }
    }
}
enum InstanceKind {
    Host {
        target: NativeAttachment,
        retained: Option<RetainedObject>,
        registration: Registration,
    },
    GpuSurface(Rc<crate::interop::gpu_surface::GpuSurfaceInstance>),
}

pub(crate) struct Instance {
    #[cfg_attr(not(feature = "dev"), allow(dead_code))]
    name: Arc<str>,
    pub(crate) native: NativeNode,
    kind: InstanceKind,
    disposed: Cell<bool>,
    #[cfg(feature = "dev")]
    accessibility_label: RefCell<Option<String>>,
    #[cfg(feature = "dev")]
    disabled: Cell<bool>,
}
impl Instance {
    #[cfg(feature = "dev")]
    pub(crate) fn component_name(&self) -> &str {
        &self.name
    }
    #[cfg(feature = "dev")]
    pub(crate) fn is_disabled(&self) -> bool {
        self.disabled.get()
    }
    #[cfg(feature = "dev")]
    pub(crate) fn accessibility_label(&self) -> Option<String> {
        self.accessibility_label.borrow().clone()
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_menu_open(&self) -> bool {
        if self.disposed.get() {
            return false;
        }
        let InstanceKind::Host {
            retained: Some(retained),
            ..
        } = &self.kind
        else {
            return false;
        };
        retained
            .env
            .run_in_scope(|| {
                let object = retained.object()?;
                let is_open: Option<Function<'_, (), bool>> = object.get("testIsOpen")?;
                match is_open {
                    Some(fn_ref) => fn_ref.apply(object, ()),
                    None => Ok(false),
                }
            })
            .unwrap_or(false)
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_choose_menu_item(
        &self,
        path: &[String],
    ) -> Option<std::result::Result<(), String>> {
        if !self.test_menu_open() {
            return None;
        }
        let InstanceKind::Host {
            retained: Some(retained),
            ..
        } = &self.kind
        else {
            return None;
        };
        retained
            .env
            .run_in_scope(|| {
                let object = retained.object()?;
                let choose: Option<Function<'_, Vec<String>, Option<String>>> =
                    object.get("testChooseItem")?;
                match choose {
                    Some(fn_ref) => match fn_ref.apply(object, path.to_vec())? {
                        None => Ok(Some(Ok(()))),
                        Some(err) => Ok(Some(Err(err))),
                    },
                    None => Ok(None),
                }
            })
            .ok()
            .flatten()
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_close_menu(&self) -> bool {
        if !self.test_menu_open() {
            return false;
        }
        let InstanceKind::Host {
            retained: Some(retained),
            ..
        } = &self.kind
        else {
            return false;
        };
        retained
            .env
            .run_in_scope(|| {
                let object = retained.object()?;
                let close: Option<Function<'_, (), bool>> = object.get("testClose")?;
                match close {
                    Some(fn_ref) => fn_ref.apply(object, ()),
                    None => Ok(false),
                }
            })
            .unwrap_or(false)
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_menu_animating(&self) -> bool {
        if self.disposed.get() {
            return false;
        }
        let InstanceKind::Host {
            retained: Some(retained),
            ..
        } = &self.kind
        else {
            return false;
        };
        retained
            .env
            .run_in_scope(|| {
                let object = retained.object()?;
                let animating: Option<Function<'_, (), bool>> = object.get("testIsAnimating")?;
                match animating {
                    Some(fn_ref) => fn_ref.apply(object, ()),
                    None => Ok(false),
                }
            })
            .unwrap_or(false)
    }
    fn object(&self) -> napi_ohos::Result<Object<'_>> {
        match &self.kind {
            InstanceKind::Host { retained, .. } => retained
                .as_ref()
                .filter(|_| !self.disposed.get())
                .ok_or_else(|| napi_ohos::Error::from_reason("native component is disposed"))?
                .object(),
            InstanceKind::GpuSurface(_) => Err(napi_ohos::Error::from_reason(
                "native GPU surface has no JS object",
            )),
        }
    }
    pub(crate) fn set_frame(&self, width: f32, height: f32, scale: f32) -> Result<()> {
        match &self.kind {
            InstanceKind::GpuSurface(surface) => surface.set_frame(width, height, scale),
            InstanceKind::Host {
                target, retained, ..
            } => {
                let node = self.native.borrow();
                node.width(width)?;
                node.height(height)?;
                drop(node);
                let _ = target.with_child(|child| {
                    let _ = child.width(width);
                    let _ = child.height(height);
                });
                if !self.disposed.get()
                    && let Some(retained) = retained
                {
                    let _ = retained.env.run_in_scope(|| {
                        let object = retained.object()?;
                        let set_size: Option<Function<'_, FnArgs<(f64, f64)>, ()>> =
                            object.get("setSize")?;
                        if let Some(fn_ref) = set_size {
                            fn_ref.apply(object, (f64::from(width), f64::from(height)).into())?;
                        }
                        Ok(())
                    });
                }
                Ok(())
            }
        }
    }
    pub(crate) fn density_changed(&self, scale: f32) {
        if let InstanceKind::GpuSurface(surface) = &self.kind {
            surface.density_changed(scale);
        }
    }
    pub(crate) fn deactivate(&self) {
        match &self.kind {
            InstanceKind::Host { registration, .. } => registration.context.active.set(false),
            InstanceKind::GpuSurface(surface) => surface.deactivate(),
        }
    }
    pub(crate) fn props(&self, props: Vec<(Arc<str>, Option<JsonValue>)>) -> Result<()> {
        if let InstanceKind::GpuSurface(surface) = &self.kind {
            surface.props(props);
            return Ok(());
        }
        #[cfg(feature = "dev")]
        for (name, value) in &props {
            let key = name.strip_prefix('$').unwrap_or(name.as_ref());
            match key {
                "accessibilityLabel" => {
                    *self.accessibility_label.borrow_mut() = value
                        .as_ref()
                        .and_then(JsonValue::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned);
                }
                "disabled" => {
                    self.disabled
                        .set(value.as_ref().and_then(JsonValue::as_bool) == Some(true));
                }
                _ => {}
            }
        }
        let object = self.object()?;
        let update: Option<Function<'_, Vec<NshNativeProperty>, ()>> = object.get("updateProps")?;
        if let Some(update) = update {
            update.apply(
                object,
                props
                    .into_iter()
                    .map(|(name, value)| NshNativeProperty {
                        name: name.to_string(),
                        removed: value.is_none(),
                        value: value.unwrap_or(JsonValue::Null),
                    })
                    .collect(),
            )?;
        }
        Ok(())
    }
    pub(crate) fn command(&self, name: &str, args: &JsonValue) -> Result<()> {
        if let InstanceKind::GpuSurface(surface) = &self.kind {
            surface.command(name, args);
            return Ok(());
        }
        let object = self.object()?;
        let command: Option<Function<'_, FnArgs<(String, JsonValue)>, ()>> =
            object.get("command")?;
        if let Some(command) = command {
            command.apply(object, (name.to_owned(), args.clone()).into())?;
        }
        Ok(())
    }
    pub(crate) fn dispose(&self) -> Result<()> {
        self.deactivate();
        if self.disposed.get() {
            return Ok(());
        }
        match &self.kind {
            InstanceKind::Host {
                target, retained, ..
            } => {
                target.invalidate()?;
                if self.native.borrow().is_owned() {
                    self.native.borrow_mut().dispose()?;
                }
                // Detachment is committed before calling the host, which may throw.
                self.disposed.set(true);
                if let Some(retained) = retained {
                    retained.dispose()?;
                }
            }
            InstanceKind::GpuSurface(surface) => {
                self.disposed.set(true);
                surface.dispose()?;
            }
        }
        Ok(())
    }
}

impl Drop for Instance {
    fn drop(&mut self) {
        if let Err(error) = self.dispose() {
            if !self.disposed.get() {
                if let InstanceKind::Host { retained, .. } = &mut self.kind {
                    // The C container still borrows the ArkTS node. Keep both owners
                    // alive permanently when the final native detach retry fails.
                    std::mem::forget((retained.take(), self.native.clone()));
                }
                log::error!(
                    "OHOS native component detachment failed; retaining the native container \
                     and ArkTS owner until process exit: {error}"
                );
            } else {
                log::error!("OHOS native component disposal: {error}");
            }
        }
    }
}

pub(crate) fn check_name(name: &str) -> napi_ohos::Result<()> {
    if name.starts_with("Nsh") {
        return Err(napi_ohos::Error::from_reason(
            "Component names starting with 'Nsh' are reserved",
        ));
    }
    Ok(())
}
