//! On-demand ArkTS wrappers retain visual and accessibility composition around C subtrees.
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

use nsh_core::{Checked, EventKind};
use ohos_arkui_binding::{
    component::{
        attribute::{ArkUICommonAttribute, ArkUIEvent},
        built_in_component::Custom,
    },
    types::advanced::{LengthMetricUnit, NodeDirtyFlag},
};

use crate::{
    accessibility::value::owns_semantics,
    interop::{
        attachment::NativeAttachment,
        sdk::{MenuItem, ViewOptions, ViewRoute},
    },
    render::{
        composition::worker::Composite,
        node::{NativeNode, Node, Result, callback},
        paint_node::PaintNode,
    },
};

// A stable layout host owns the native subtree and its optional GPU composition.
pub(crate) struct Wrapper {
    closed: Cell<bool>,
    pub(crate) outer: NativeNode,
    content: NativeNode,
    scene_paint: RefCell<Option<PaintNode>>,
    target: RefCell<Option<NativeAttachment>>,
    route: RefCell<Option<ViewRoute>>,
    context_live: Cell<bool>,
    owner: std::rc::Weak<Node>,
    settings: RefCell<Option<ViewOptions>>,
    pub(crate) composite: RefCell<Option<Composite>>,
    semantics: Cell<Option<(i32, bool)>>,
    measured: Cell<Option<(f32, f32)>>,
}
impl Wrapper {
    pub(crate) fn is_context_live(&self) -> bool {
        !self.closed.get() && self.context_live.get()
    }
    pub(crate) fn invalidate_context(&self) {
        self.context_live.set(false);
        self.settings.borrow_mut().take();
        self.route.borrow_mut().take();
    }
    fn replace_target(&self, owner: &Node) -> Result<u32> {
        let target = NativeAttachment::for_subtree(&self.content, &owner.native)?;
        let id = target.id();
        if let Some(old) = self.target.replace(Some(target)) {
            owner.view_remove(old);
        }
        // The native target is the unique, nonreused callback generation.
        let weak = self.owner.clone();
        *self.route.borrow_mut() = Some(ViewRoute::new(id, weak));
        Ok(id)
    }
    fn ensure_context(&self, owner: &Node) -> Result<()> {
        let target_retired = self
            .target
            .borrow()
            .as_ref()
            .is_none_or(NativeAttachment::is_retired);
        if !self.context_live.get() || target_retired {
            self.settings.borrow_mut().take();
            self.replace_target(owner)?;
            if !self.context_live.get() && self.composite.borrow_mut().take().is_some() {
                let composite = crate::render::composition::worker::Composite::new(
                    &self
                        .owner
                        .upgrade()
                        .ok_or(crate::render::node::Error::InvalidNode(owner.id))?,
                )?;
                *self.composite.borrow_mut() = Some(composite);
            }
            self.context_live.set(true);
        }
        Ok(())
    }
    fn with_child<T>(
        &self,
        f: impl FnOnce(&ohos_arkui_binding::common::node::ArkUINode) -> T,
    ) -> Result<Option<T>> {
        if self.closed.get()
            || !self.context_live.get()
            || !self
                .owner
                .upgrade()
                .is_some_and(|owner| owner.host.check().is_ok())
        {
            return Ok(None);
        }
        self.target
            .borrow()
            .as_ref()
            .map_or(Ok(None), |target| Ok(target.with_child(f)?))
    }
    fn abort(self) {
        let cleanup = || -> Result<()> {
            if let Some(target) = self.target.borrow().as_ref() {
                target.invalidate()?;
            }
            self.detach_content()?;
            self.outer.borrow().remove_from_parent()?;
            self.outer.borrow_mut().dispose()?;
            Ok(())
        };
        if let Err(error) = cleanup() {
            log::error!("Failed to release an unmounted OHOS wrapper: {error}");
            // A failed native cleanup must retain the complete owner, not just its target ID.
            std::mem::forget(self);
        }
    }
    fn new(owner: &Rc<Node>) -> Result<Self> {
        let outer = Custom::new()?.into_node();
        let content = Custom::new()?.into_node();
        outer
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        content
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        outer.borrow_mut().add_child(content.clone())?;
        let target = NativeAttachment::for_subtree(&content, &owner.native)?;
        let route = ViewRoute::new(target.id(), Rc::downgrade(owner));
        let weak = Rc::downgrade(owner);
        outer.borrow_mut().on_custom_measure(move |event| {
            callback(|| {
                let Some(owner) = weak.upgrade() else {
                    return Ok(());
                };
                if let Some(modal) = owner.modal.borrow().as_ref() {
                    let size = modal.measure(event)?;
                    let mut frame = owner.raw_frame.get();
                    frame.width = size.width;
                    frame.height = size.height;
                    owner.set_frame(frame)?;
                }
                let bounds = owner.pixel_bounds();
                event.set_measured_size(bounds.width.max(1), bounds.height.max(1))?;
                if let Some(wrapper) = owner.wrapper.borrow().as_ref() {
                    crate::render::layout::ChildMeasure::new(event)
                        .child(&wrapper.content.borrow())?;
                    if let Some(composite) = wrapper.composite.borrow().as_ref() {
                        composite.measure(event)?;
                    }
                }
                Ok(())
            });
        });
        let weak = Rc::downgrade(owner);
        content.borrow_mut().on_custom_measure(move |event| {
            callback(|| {
                let Some(owner) = weak.upgrade() else {
                    return Ok(());
                };
                if let Some(wrapper) = owner.wrapper.borrow().as_ref() {
                    let frame = owner.frame.get();
                    let insets = wrapper.insets();
                    event.set_measured_size(
                        ((frame.width as f64 + insets.left + insets.right)
                            * owner.scale.get() as f64)
                            .ceil()
                            .max(1.0) as i32,
                        ((frame.height as f64 + insets.top + insets.bottom)
                            * owner.scale.get() as f64)
                            .ceil()
                            .max(1.0) as i32,
                    )?;
                    if let Some(result) = wrapper.with_child(|node| {
                        crate::render::layout::ChildMeasure::new(event).child(node)
                    })? {
                        result?;
                    }
                }
                Ok(())
            });
        });
        let weak = Rc::downgrade(owner);
        outer.borrow_mut().on_custom_layout(move |event| {
            callback(|| {
                let position = event.position_in_layout();
                event.set_layout_position(position.x, position.y)?;
                if let Some(owner) = weak.upgrade()
                    && let Some(wrapper) = owner.wrapper.borrow().as_ref()
                {
                    let insets = wrapper.insets();
                    event.layout_child(
                        &wrapper.content.borrow(),
                        (-insets.left * owner.scale.get() as f64).round() as i32,
                        (-insets.top * owner.scale.get() as f64).round() as i32,
                    )?;
                    if let Some(composite) = wrapper.composite.borrow().as_ref() {
                        composite.layout(event)?;
                    }
                    if let Some(modal) = owner.modal.borrow().as_ref() {
                        modal.laid_out();
                    }
                }
                Ok(())
            });
        });
        let weak = Rc::downgrade(owner);
        content.borrow_mut().on_custom_layout(move |event| {
            callback(|| {
                let position = event.position_in_layout();
                event.set_layout_position(position.x, position.y)?;
                if let Some(owner) = weak.upgrade()
                    && let Some(wrapper) = owner.wrapper.borrow().as_ref()
                    && let Some(result) =
                        wrapper.with_child(|node| event.layout_child(node, 0, 0))?
                {
                    result?;
                }
                Ok(())
            });
        });
        Ok(Self {
            closed: Cell::new(false),
            outer,
            content,
            scene_paint: RefCell::default(),
            target: RefCell::new(Some(target)),
            route: RefCell::new(Some(route)),
            context_live: Cell::new(true),
            owner: Rc::downgrade(owner),
            settings: RefCell::default(),
            composite: RefCell::default(),
            semantics: Cell::new(None),
            measured: Cell::new(None),
        })
    }
    fn insets(&self) -> crate::interop::sdk::TextureInsets {
        self.composite
            .borrow()
            .as_ref()
            .map_or_else(Default::default, Composite::insets)
    }
    fn update(&self, owner: &Node) -> Result<bool> {
        if self.closed.get() || owner.host.check().is_err() {
            return Ok(false);
        }
        self.ensure_context(owner)?;
        let Some(_) = self.target.borrow().as_ref().map(NativeAttachment::id) else {
            return Ok(false);
        };
        let texture_surface = self
            .composite
            .borrow()
            .as_ref()
            .and_then(Composite::surface_id);
        if self
            .composite
            .borrow()
            .as_ref()
            .is_some_and(|composite| !composite.is_failed())
            && texture_surface.is_none()
        {
            return Ok(false);
        }
        let window_id = {
            let id = owner.key_window_id();
            (id != nsh_core::ROOT_ID).then_some(id)
        };
        if self
            .settings
            .borrow()
            .as_ref()
            .is_some_and(|s| s.texture_surface != texture_surface || s.window_id != window_id)
        {
            self.replace_target(owner)?;
            self.settings.borrow_mut().take();
        }
        let target_id = self.target.borrow().as_ref().unwrap().id();
        let spec = owner.accessibility_state.spec.borrow();
        let semantic = owns_semantics(&spec);
        let frame = owner.frame.get();
        let value = crate::accessibility::value::spoken_value_for_locale(
            &spec,
            owner.spoken_locale().as_str(),
        )
        .unwrap_or_default();
        let actions: Vec<MenuItem> = if cfg!(feature = "api-26") {
            spec.actions
                .iter()
                .take(16)
                .map(|action| MenuItem {
                    kind: "action".into(),
                    name: action.name.to_string(),
                    label: action.label.as_deref().unwrap_or(&action.name).to_owned(),
                })
                .collect()
        } else {
            Vec::new()
        };
        let (focus_command_gen, focus_command_focus) = owner.interaction.focus_command();
        let settings = ViewOptions {
            texture_surface,
            texture_insets: Some(self.insets()),
            target_id,
            window_id,
            test_id: owner.interaction.test_id(),
            width: frame.width as f64,
            height: frame.height as f64,
            semantic,
            clickable: owner.interaction.mask().contains(EventKind::Press)
                || spec
                    .actions
                    .iter()
                    .any(|action| action.name.as_ref() == "activate"),
            key_focusable: owner.interaction.wrapper_key_focusable(owner),
            focus_command_gen,
            focus_command_focus,
            disabled: spec.state.disabled,
            accessible: spec.accessible,
            hidden: spec.hidden,
            // Display-only wrappers have accessibilityLevel "no". The native
            // node owns its group and label; do not aggregate its subtree here.
            label: if semantic {
                owner.accessibility_state.label(owner)
            } else {
                String::new()
            },
            hint: spec.help_text(None).unwrap_or_default(),
            api23: cfg!(feature = "api-23"),
            api26: !actions.is_empty(),
            value,
            role: crate::accessibility::value::role_str(spec.role).to_owned(),
            checked: match spec.state.checked {
                Some(Checked::True) => Some(true),
                Some(Checked::False) => Some(false),
                Some(Checked::Mixed) | None => None,
            },
            selected: spec.state.selected,
            actions,
            menu: owner.selection_menu(),
        };
        drop(spec);
        let mut previous = self.settings.borrow_mut();
        let changed = previous.as_ref() != Some(&settings);
        if changed {
            *previous = Some(settings.clone());
            owner.view_update(settings);
        }
        let replaced = if owner.scene_active() {
            !owner.scene_root.get()
                || owner
                    .scene
                    .borrow()
                    .as_ref()
                    .is_some_and(|s| s.has_output_for(owner.id))
        } else {
            self.composite
                .borrow()
                .as_ref()
                .is_some_and(Composite::is_revealed)
        };
        self.content
            .borrow()
            .opacity(if replaced { 0.0 } else { 1.0 })?;
        Ok(changed)
    }
    pub(crate) fn close(&self, owner: &Node) -> Result<()> {
        if self.closed.replace(true) {
            return Ok(());
        }
        // Release the carrier's extra owner before outer disposes its children.
        self.scene_paint.borrow_mut().take();
        self.detach_content()?;
        self.route.borrow_mut().take();
        if let Some(old) = self.target.borrow_mut().take() {
            owner.view_remove(old);
        }
        self.composite.borrow_mut().take();
        Ok(())
    }
    fn detach_content(&self) -> Result<()> {
        let index = self
            .outer
            .borrow()
            .children()
            .iter()
            .position(|child| Rc::ptr_eq(child, &self.content));
        if let Some(index) = index {
            self.outer.borrow_mut().remove_child(index)?;
        }
        Ok(())
    }
}
impl Drop for Wrapper {
    fn drop(&mut self) {
        // An attached ArkTS view retains content until its detach acknowledgement.
        // Otherwise this wrapper is its final owner and releases it here.
        if self.content.borrow().is_owned() && Rc::strong_count(&self.content) == 1 {
            callback(|| {
                self.content.borrow().remove_from_parent()?;
                self.content.borrow_mut().dispose()?;
                Ok(())
            });
        }
    }
}
impl Node {
    // Keep the bitmap on a retained modifier. A one-shot custom draw recording
    // is lost when an ancestor switches between window and texture rendering.
    pub(crate) fn refresh_scene_paint(&self) -> Result<()> {
        let wrapper = self.wrapper.borrow();
        let Some(wrapper) = wrapper.as_ref().filter(|w| !w.closed.get()) else {
            return Ok(());
        };
        let mut slot = wrapper.scene_paint.borrow_mut();
        if self.scene_root.get() && slot.is_none() {
            let weak = wrapper.owner.clone();
            *slot = Some(PaintNode::new_attached(
                &wrapper.outer,
                -1,
                false,
                move |canvas| {
                    if let Some(owner) = weak.upgrade()
                        && owner.scene_root.get()
                        && let Some(scene) = owner.scene.borrow().as_ref()
                    {
                        scene.draw(owner.id, canvas, owner.scale.get());
                    }
                },
            )?);
        }
        if let Some(paint) = slot.as_ref() {
            let bounds = self.pixel_bounds();
            paint.bounds([0, 0, bounds.width, bounds.height])?;
            paint.invalidate()?;
        }
        Ok(())
    }
    pub(crate) fn wrapper_owns_semantics(&self) -> bool {
        self.wrapper.borrow().is_some() && owns_semantics(&self.accessibility_state.spec.borrow())
    }
    pub(crate) fn accessibility_custom_id(&self) -> Result<(i32, String)> {
        use ohos_arkui_binding::{
            component::attribute::ArkUICommonAttribute,
            types::attribute::ArkUINodeAttributeType as A,
        };
        if let Some(input) = self.input.borrow().as_ref()
            && let Some(target_id) = input.accessibility_target_id()
        {
            let numeric = input.accessibility_id()?.unwrap_or(0);
            return Ok((numeric, format!("nsh-editor-{target_id}")));
        }
        let spec = self.accessibility_state.spec.borrow();
        if owns_semantics(&spec)
            && let Some(wrapper) = self.wrapper.borrow().as_ref()
            && let Some(found) = wrapper.with_child(|node| -> Result<(i32, String)> {
                let fallback = format!("nsh-a11y-{}", self.id);
                let _ = node.id(&fallback);
                let numeric = node.i32_attribute(A::AccessibilityId, 0)?;
                Ok((numeric, fallback))
            })?
        {
            return found;
        }
        drop(spec);
        let custom_id = if let Some(test_id) = self.interaction.test_id() {
            test_id
        } else {
            let fallback = format!("nsh-a11y-{}", self.id);
            self.native.borrow().id(&fallback)?;
            fallback
        };
        let numeric = self.native.borrow().i32_attribute(A::AccessibilityId, 0)?;
        Ok((numeric, custom_id))
    }
    pub(crate) fn mounted(&self) -> NativeNode {
        self.wrapper
            .borrow()
            .as_ref()
            .map_or_else(|| self.native.clone(), |wrapper| wrapper.outer.clone())
    }
    pub(crate) fn keeps_modal_shader_input(&self) -> bool {
        self.kind == nsh_core::ViewKind::Modal
            && self.navigation_shader.borrow().is_some()
            && !self.platform.get().reduce_motion
            && self
                .modal
                .borrow()
                .as_ref()
                .is_some_and(|modal| modal.is_visible())
    }
    pub(crate) fn ensure_wrapper(self: &Rc<Self>) -> Result<()> {
        if self
            .wrapper
            .borrow()
            .as_ref()
            .is_some_and(|wrapper| wrapper.closed.get())
        {
            return Ok(());
        }
        let spec = self.accessibility_state.spec.borrow();
        if cfg!(feature = "api-26") && spec.actions.len() > 16 {
            log::warn!("OHOS accessibility: showing the first 16 custom actions");
        }
        let has_semantics = owns_semantics(&spec);
        drop(spec);
        // Keep both texture queues through reversals on the presenting screen.
        // Other screens can then render through ArkUI's ordinary window again.
        // A shader dialog keeps its foreground buffer until dismissal. Recreating
        // the output at close exposes the page for a frame before the iris draws.
        let keep_input = (self.id == nsh_core::ROOT_ID && self.shaders.holds_root_input()
            || self.keeps_modal_shader_input())
            && self
                .wrapper
                .borrow()
                .as_ref()
                .is_some_and(|wrapper| wrapper.composite.borrow().is_some());
        let requires_texture = keep_input || self.effects_plan().requires_texture;
        // Establish the root's layout host before it has scroll descendants.
        // Adding it around an already laid-out tree resets native scroll offsets.
        let needed = self.id == nsh_core::ROOT_ID
            // A retained screen keeps its presentation host in the RS tree.
            // Visibility belongs to its content; the host's opacity also hides
            // any old children retained by the texture-export renderer.
            || self.kind == nsh_core::ViewKind::Screen
            || self.kind == nsh_core::ViewKind::Modal
            || self.scene_root.get()
            || self.has_selection()
            || self.interaction.needs_focus_wrapper(self)
            || has_semantics
            || requires_texture;
        let mut created_wrapper = false;
        if needed && self.wrapper.borrow().is_none() {
            self.enable_layout();
            self.reset_visual_baseline(&self.native)?;
            let parent = self.mount_parent.borrow().upgrade();
            let index = parent
                .as_ref()
                .map(|parent| {
                    parent
                        .borrow()
                        .children()
                        .iter()
                        .position(|child| Rc::ptr_eq(child, &self.native))
                        .ok_or(crate::render::node::Error::InvalidNode(self.id))
                })
                .transpose()?;
            let wrapper = Wrapper::new(self)?;
            if let Some((parent, index)) = parent.zip(index) {
                let mut parent = parent.borrow_mut();
                if let Err(error) = parent.remove_child(index) {
                    wrapper.abort();
                    return Err(error.into());
                }
                if let Err(error) = parent.insert_child(wrapper.outer.clone(), index) {
                    let restored = parent.insert_child(self.native.clone(), index);
                    wrapper.abort();
                    restored?;
                    return Err(error.into());
                }
            }
            *self.wrapper.borrow_mut() = Some(wrapper);
            created_wrapper = true;
            self.accessibility_wrappers
                .set(self.accessibility_wrappers.get() + 1);
            self.invalidate_mounted_geometry();
            self.update_layout_bounds()?;
            // The wrapper owns this node's semantics; native descendants keep their own entries.
            #[cfg(feature = "api-23")]
            self.accessibility_provider.clear();
        }
        let mut created_composite = false;
        if let Some(wrapper) = self.wrapper.borrow().as_ref() {
            if requires_texture && wrapper.composite.borrow().is_none() {
                *wrapper.composite.borrow_mut() = Some(Composite::new(self)?);
                created_composite = true;
            } else if !requires_texture {
                wrapper.composite.borrow_mut().take();
            }
        }
        if let Some(wrapper) = self.wrapper.borrow().as_ref() {
            let spec = self.accessibility_state.spec.borrow();
            let semantic = owns_semantics(&spec);
            use ohos_arkui_binding::types::view::AccessibilityMode as Mode;
            let mode = if semantic && spec.accessible == Some(true) {
                // The ArkTS group is the single semantic entry for this subtree.
                Mode::DisabledForDescendants
            } else if semantic {
                Mode::Disabled
            } else if spec.hidden {
                Mode::DisabledForDescendants
            } else {
                match spec.accessible {
                    Some(true) => Mode::Enabled,
                    Some(false) => Mode::Disabled,
                    None => Mode::Auto,
                }
            };
            let next = (i32::from(mode), !semantic && spec.accessible == Some(true));
            // Style and text updates come here too: give the wrapped node
            // its semantics only when they change or its own props reset them.
            if wrapper.semantics.replace(Some(next)) != Some(next) {
                use ohos_arkui_binding::types::attribute::ArkUINodeAttributeType as A;
                let native = self.native.borrow();
                // The wrapper carries the test ID.
                native.reset_attribute(A::Id)?;
                native.set_i32_attribute(A::AccessibilityMode, next.0)?;
                native.set_bool_attribute(A::AccessibilityGroup, next.1)?;
            }
        }
        if created_wrapper || created_composite {
            self.apply_visual_style(&self.style.borrow())?;
        }
        self.update_wrapper()
    }
    pub(crate) fn update_wrapper(&self) -> Result<()> {
        if let Some(scroll) = self.scroll.borrow().as_ref()
            && let Some(plane) = scroll.overlay.borrow().as_ref()
        {
            plane.update(self)?;
        }
        if let Some(wrapper) = self
            .wrapper
            .borrow()
            .as_ref()
            .filter(|wrapper| !wrapper.closed.get())
        {
            let composite = if let Some(composite) = wrapper.composite.borrow().as_ref() {
                composite.update(self)?
            } else {
                false
            };
            let changed = wrapper.update(self)?;
            // The outer node measures at the frame's size (a modal at its
            // content's) and places the ArkTS view at the composite's origin:
            // measure again only when one of those, or what the view shows,
            // may have changed.
            let frame = self.frame.get();
            let size = Some((frame.width, frame.height));
            let resized = wrapper.measured.replace(size) != size;
            let modal = self.modal.borrow().as_ref().is_some_and(|m| {
                !m.is_desktop_window() && !m.is_sub_window_modal() && !m.is_main_window_host()
            });
            if changed || composite || modal || resized {
                wrapper
                    .outer
                    .borrow()
                    .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
            }
        }
        self.composite_dirty.set(false);
        Ok(())
    }
    pub(crate) fn on_subtree_attached(&self) -> Result<()> {
        self.invalidate_composites();
        if let Some(wrapper) = self
            .wrapper
            .borrow()
            .as_ref()
            .filter(|wrapper| !wrapper.closed.get())
        {
            // Force a fresh outer measure/layout/render pass now that the
            // ArkTS BuilderNode and inner native subtree are attached.
            wrapper.measured.set(None);
            let outer = wrapper.outer.borrow();
            outer.mark_dirty(NodeDirtyFlag::NeedMeasure)?;
            outer.mark_dirty(NodeDirtyFlag::NeedLayout)?;
            outer.mark_dirty(NodeDirtyFlag::NeedRender)?;
        }
        if let Some(parent) = self.mount_parent.borrow().upgrade() {
            let borrowed = parent.borrow();
            let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedMeasure);
            let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedLayout);
            let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedRender);
        }
        if self.kind == nsh_core::ViewKind::Modal {
            fn mark_modal_descendants_dirty(node: &Node) {
                let children: Vec<Rc<Node>> = node
                    .children
                    .borrow()
                    .iter()
                    .filter_map(std::rc::Weak::upgrade)
                    .collect();
                for child in children {
                    if child.kind == nsh_core::ViewKind::Modal {
                        continue;
                    }
                    let mounted = child.mounted();
                    {
                        let borrowed = mounted.borrow();
                        let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedMeasure);
                        let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedLayout);
                        let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedRender);
                    }
                    if !Rc::ptr_eq(&mounted, &child.native) {
                        let borrowed = child.native.borrow();
                        let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedMeasure);
                        let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedLayout);
                        let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedRender);
                    }
                    if child.has_custom_paint() {
                        let _ = child.invalidate_paint();
                    }
                    mark_modal_descendants_dirty(&child);
                }
            }
            mark_modal_descendants_dirty(self);
        }
        self.update_wrapper()?;
        if let Some(modal) = self.modal.borrow().as_ref() {
            modal.sync_sub_window_focus_after_attach();
        }
        Ok(())
    }
    pub(crate) fn wrapper_semantics_reset(&self) {
        if let Some(wrapper) = self.wrapper.borrow().as_ref() {
            wrapper.semantics.set(None);
        }
    }
    pub(crate) fn visual_node(&self) -> NativeNode {
        self.mounted()
    }
    pub(crate) fn composite_ready(&self, generation: u32) -> Result<()> {
        let mut scene_failure = None;
        if let Some(scroll) = self.scroll.borrow().as_ref()
            && let Some(plane) = scroll.overlay.borrow().as_ref()
            && let Some(error) = plane.ready(self, generation)?
        {
            scene_failure = Some(error);
        }
        if let Some(wrapper) = self.wrapper.borrow().as_ref()
            && let Some(composite) = wrapper
                .composite
                .borrow()
                .as_ref()
                .filter(|c| c.generation == generation)
        {
            let (_, _, init_error) = composite.ready(self);
            if let Some(error) = init_error {
                scene_failure = Some(error);
            }
            if let Some(modal) = self.modal.borrow().as_ref() {
                modal.refresh_presentation()?;
            }
            wrapper
                .outer
                .borrow()
                .mark_dirty(NodeDirtyFlag::NeedRender)?;
        }
        if let Some(error) = scene_failure
            && self.scene_active()
            && let Some(scene) = self.scene.borrow().as_ref()
        {
            scene.on_composite_failed(self, &error);
            return Ok(());
        }
        self.update_wrapper()?;
        // The frame is new input for enclosing effects, never for its own producer.
        if let Some(parent) = self.parent_node.borrow().upgrade() {
            parent.invalidate_composites();
        }
        if self.scene_active() {
            self.invalidate_scene();
        }
        Ok(())
    }
}
