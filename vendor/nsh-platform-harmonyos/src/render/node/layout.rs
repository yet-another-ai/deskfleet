//! Native measurement and placement of engine-resolved bounds.

use std::rc::Rc;

use nsh_core::ViewKind;
use ohos_arkui_binding::{
    api::node_custom_event::NodeCustomEvent,
    component::attribute::{ArkUICommonAttribute, ArkUIEvent},
    types::{
        advanced::{LengthMetricUnit, NodeDirtyFlag},
        attribute::ArkUINodeAttributeType as Attribute,
    },
};

use super::{Node, Result, callback};
use crate::render::geometry::{Rect, Size};

impl Node {
    /// LayoutRect gives leaf nodes their native size and placement. Custom
    /// layout is needed only for a node's children or platform-owned content.
    pub(crate) fn enable_layout(&self) {
        if self.layout_callbacks.replace(true) {
            return;
        }
        let weak = self.weak.clone();
        self.native.borrow_mut().on_custom_measure(move |event| {
            callback(|| {
                if let Some(node) = weak.upgrade() {
                    node.measure(event)?;
                }
                Ok(())
            })
        });
        let weak = self.weak.clone();
        self.native.borrow_mut().on_custom_layout(move |event| {
            callback(|| {
                if let Some(node) = weak.upgrade() {
                    node.layout(event)?;
                    node.shaders.invalidate_visibility();
                    if node.shaders.contains(node.id) || node.gpus.contains(node.id) {
                        node.animator.request_frame();
                    }
                    if node.scene_active()
                        || node.input.borrow().is_some()
                        || node.scroll.borrow().is_some()
                        || node.modal.borrow().is_some()
                        || node.screen.borrow().is_some()
                    {
                        node.invalidate_scene();
                    }
                }
                Ok(())
            })
        });
    }
    pub(crate) fn safe_area_overlap(&self) -> nsh_core::EdgeInsets {
        let frame = self.frame.get();
        let mut x = frame.x;
        let mut y = frame.y;
        let mut parent = self.parent_node.borrow().upgrade();
        while let Some(node) = parent {
            if node.kind == ViewKind::Modal {
                let modal_frame = node.frame.get();
                let safe = node
                    .modal
                    .borrow()
                    .as_ref()
                    .map_or_else(nsh_core::EdgeInsets::default, |modal| modal.safe_insets());
                let [top, right, bottom, left] = crate::render::geometry::rect_safe_insets(
                    Rect {
                        x,
                        y,
                        width: frame.width,
                        height: frame.height,
                    },
                    Size::new(modal_frame.width, modal_frame.height),
                    [safe.top.0, safe.right.0, safe.bottom.0, safe.left.0],
                );
                return nsh_core::EdgeInsets {
                    top: nsh_core::Points(top),
                    right: nsh_core::Points(right),
                    bottom: nsh_core::Points(bottom),
                    left: nsh_core::Points(left),
                };
            }
            if node.id == nsh_core::ROOT_ID {
                let root_frame = node.frame.get();
                let env = self.platform.get();
                let container = if root_frame.width > 0.0 || root_frame.height > 0.0 {
                    Size::new(root_frame.width, root_frame.height)
                } else {
                    Size::new(env.window.width.0, env.window.height.0)
                };
                let [top, right, bottom, left] = crate::render::geometry::rect_safe_insets(
                    Rect {
                        x,
                        y,
                        width: frame.width,
                        height: frame.height,
                    },
                    container,
                    [
                        env.safe_area.top.0,
                        env.safe_area.right.0,
                        env.safe_area.bottom.0,
                        env.safe_area.left.0,
                    ],
                );
                return nsh_core::EdgeInsets {
                    top: nsh_core::Points(top),
                    right: nsh_core::Points(right),
                    bottom: nsh_core::Points(bottom),
                    left: nsh_core::Points(left),
                };
            }
            let pf = node.frame.get();
            x += pf.x;
            y += pf.y;
            parent = node.parent_node.borrow().upgrade();
        }
        let env = self.platform.get();
        let [top, right, bottom, left] = crate::render::geometry::rect_safe_insets(
            Rect {
                x,
                y,
                width: frame.width,
                height: frame.height,
            },
            Size::new(env.window.width.0, env.window.height.0),
            [
                env.safe_area.top.0,
                env.safe_area.right.0,
                env.safe_area.bottom.0,
                env.safe_area.left.0,
            ],
        );
        nsh_core::EdgeInsets {
            top: nsh_core::Points(top),
            right: nsh_core::Points(right),
            bottom: nsh_core::Points(bottom),
            left: nsh_core::Points(left),
        }
    }
    pub(crate) fn top_overlap(&self) -> f32 {
        self.safe_area_overlap().top.0
    }
    pub(super) fn adjusted_frame(&self, mut frame: Rect) -> Rect {
        if let Some(modal) = self.modal.borrow().as_ref()
            && let Some(size) = modal.sync_metrics()
        {
            frame.width = size.width;
            frame.height = size.height;
        }
        if self.kind != ViewKind::HeaderItem
            && let Some(parent) = self.parent_node.borrow().upgrade()
            && let Some(screen) = parent.screen.borrow().as_ref()
        {
            let offset = screen.large_title_offset();
            if offset > 0.0 && frame.y < offset {
                let shift = offset - frame.y;
                frame.y += shift;
                frame.height = (frame.height - shift).max(0.0);
            }
        }
        frame
    }
    pub(crate) fn set_frame(&self, raw: Rect) -> Result<()> {
        self.raw_frame.set(raw);
        let frame = self.adjusted_frame(raw);
        let old_px = self.pixel_bounds();
        let old = self.frame.replace(frame);
        let new_px = self.pixel_bounds();
        let uninitialized = self.applied_layout_size.get().0 == 0;
        if old == frame && !uninitialized {
            return Ok(());
        }
        self.invalidate_composites();
        if self.scene_active()
            || self
                .parent_node
                .borrow()
                .upgrade()
                .is_some_and(|parent| parent.scene_active())
            || self.effects_plan().requires_scene
            || self
                .scene
                .borrow()
                .as_ref()
                .is_some_and(|scene| scene.has_inactive_requirements())
        {
            self.invalidate_scene();
        }
        self.update_layout_bounds()?;
        if old == frame {
            return Ok(());
        }
        if let Some(parent) = self.parent_node.borrow().upgrade()
            && let Some(scroll) = parent.scroll.borrow().as_ref()
        {
            scroll.sync_inferred_size()?;
        }
        if let Some(input) = self.input.borrow().as_ref() {
            input.frame_moved();
        }
        self.invalidate_ink(self.applied.get().ink_outset)?;
        let size_changed = old.width != frame.width || old.height != frame.height;
        let position_changed = old.x != frame.x || old.y != frame.y;
        if !size_changed && position_changed && self.parent_content_scale().is_some() {
            self.refresh_content_transform()?;
        }
        let px_size_changed = old_px.width != new_px.width || old_px.height != new_px.height;
        if !size_changed
            && position_changed
            && let Some(screen) = self.screen.borrow().as_ref()
            && screen.insets_initialized()
        {
            screen.sync_insets()?;
        }
        // Scrolling an editor can move only its keyboard sink while the
        // selection and its sink-relative rectangles stay unchanged.
        #[cfg(feature = "api-23")]
        if size_changed || (position_changed && self.kind == ViewKind::Input) {
            self.accessibility_provider.bounds(self)?;
        }
        if size_changed {
            if self.shaders.contains(self.id) || self.gpus.contains(self.id) {
                self.animator.request_frame();
            }
            if let Some(canvas) = self.canvas.borrow().as_ref() {
                canvas.invalidate()?;
            }
            self.update_wrapper()?;
            self.interaction.hit_region(self)?;
            if let Some(component) = self.component.borrow().as_ref() {
                component.set_frame(frame.width, frame.height, self.scale.get())?;
            }
            if let Some(image) = self.image.borrow().as_ref() {
                image.frame(Size::new(frame.width, frame.height))?;
            }
            if let Some(web) = self.web.borrow().as_ref() {
                web.frame(Size::new(frame.width, frame.height))?;
            }
            if let Some(video) = self.video.borrow().as_ref() {
                video.frame(Size::new(frame.width, frame.height))?;
            }
            if !self.style_deferred.get() {
                let style = self.style.borrow();
                self.apply_borders(&style)?;
                self.apply_clip()?;
                if self.parent_content_scale().is_some()
                    || !style.transform.is_identity()
                    || self.extra.get().1 != crate::render::transition::Extra::NONE
                {
                    self.transform(&style, |_| None)?;
                }
                drop(style);
                self.animator.apply_node(self)?;
            }
            if let Some(scroll) = self.scroll.borrow().as_ref() {
                scroll.viewport(Size::new(frame.width, frame.height))?;
                scroll.sync_inferred_size()?;
            }
            if let Some(screen) = self.screen.borrow().as_ref()
                && screen.insets_initialized()
            {
                screen.update(screen.has_back())?;
            }
            if self.text_drawing.borrow().is_some()
                || self.canvas.borrow().is_some()
                || self.style.borrow().effects.is_some()
                || self.foreground.borrow().is_some()
            {
                self.invalidate_paint()?;
            }
            if self.wrapper.borrow().is_some() {
                // The outer node owns LayoutRect. Its native child still needs
                // to resize when the content area changes.
                self.native
                    .borrow()
                    .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
            }
            if (old.width <= 0.0 || old.height <= 0.0) && frame.width > 0.0 && frame.height > 0.0 {
                // First transition from 0x0 to laid-out bounds (common for newly
                // presented sub-window modals whose children flush styles before
                // the engine computes bounds): ensure Rosen syncs layout & paint.
                let mounted = self.mounted();
                {
                    let borrowed = mounted.borrow();
                    let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedLayout);
                    let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedRender);
                }
                if !Rc::ptr_eq(&mounted, &self.native) {
                    let borrowed = self.native.borrow();
                    let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedLayout);
                    let _ = borrowed.mark_dirty(NodeDirtyFlag::NeedRender);
                }
            }
        } else if px_size_changed {
            if let Some(image) = self.image.borrow().as_ref() {
                image.frame(Size::new(frame.width, frame.height))?;
            }
            if self.has_custom_paint() {
                self.invalidate_paint()?;
            }
        }
        // Size changes request measure/layout through LayoutRect. Position is a
        // native render property, so moving a node does not measure its subtree.
        Ok(())
    }
    pub(crate) fn pixel_bounds(&self) -> crate::render::geometry::PixelRect {
        let frame = self.frame.get();
        // Header slots have core-measured sizes, but the native bar owns their
        // positions. Rewrapping for scene export must preserve that placement.
        let header_position = (self.kind == ViewKind::HeaderItem)
            .then(|| self.parent_node.borrow().upgrade())
            .flatten()
            .and_then(|parent| parent.screen.borrow().as_ref()?.item_position(self));
        let (x, y) = header_position.unwrap_or((frame.x, frame.y));
        crate::render::geometry::snap_rect(
            Rect {
                x,
                y,
                width: frame.width,
                height: frame.height,
            },
            self.scale.get(),
        )
    }
    pub(crate) fn invalidate_mounted_geometry(&self) {
        self.applied_layout_size.set((0, 0, 0));
        self.applied_position.set((0, 0, 0));
    }
    pub(crate) fn ensure_initial_layout_bounds(&self) -> Result<()> {
        if self.applied_layout_size.get().0 == 0 {
            self.update_layout_bounds()?;
        }
        Ok(())
    }
    pub(crate) fn update_layout_bounds(&self) -> Result<()> {
        if self.batch_created.get() && self.kind != ViewKind::Modal {
            self.bounds_deferred.set(true);
            return Ok(());
        }
        self.bounds_deferred.set(false);
        let bounds = self.pixel_bounds();
        self.place_bounds(bounds.x, bounds.y, bounds.width, bounds.height)
    }
    pub(crate) fn place_bounds(
        &self,
        x: i32,
        y: i32,
        mut width: i32,
        mut height: i32,
    ) -> Result<()> {
        let frame = self.frame.get();
        if !self.clips_native_subtree() && !self.children.borrow().is_empty() {
            width = width.max(1);
            height = height.max(1);
        }
        // The engine owns this geometry. Keep the measure boundary at a local
        // origin: changing LayoutRect's origin also requests measurement, and
        // ArkUI's SetLayoutRect marks NeedMeasure even when given the same box.
        // Native Position places it relative to the parent without reshaping
        // its children, like moving UIView/Android bounds at an unchanged size.
        let mounted = self.mounted();
        let ptr = Rc::as_ptr(&mounted) as usize;
        let native = mounted.borrow();
        if self.kind == ViewKind::Modal
            && !self
                .modal
                .borrow()
                .as_ref()
                .is_some_and(|modal| modal.is_main_window_host())
        {
            // Dialog lays out its content in a native Column. An absolute
            // Position removes that content from the Column's measured size,
            // leaving hit testing centered around a zero-sized parent.
            native.reset_attribute(Attribute::Position)?;
            native.width(frame.width)?;
            native.height(frame.height)?;
            return Ok(());
        }
        if self.applied_layout_size.get() != (ptr, width, height) {
            native.set_layout_rect([0, 0, width, height])?;
            self.applied_layout_size.set((ptr, width, height));
        }
        if self.applied_position.get() != (ptr, x, y) {
            if self.applied_position.get().0 == 0 && x == 0 && y == 0 {
                self.applied_position.set((ptr, 0, 0));
            } else {
                native.set_length_metric_unit(LengthMetricUnit::Px)?;
                let positioned = native.set_position([x as f32, y as f32]);
                let unit_restored = native.set_length_metric_unit(LengthMetricUnit::Vp);
                positioned?;
                unit_restored?;
                self.applied_position.set((ptr, x, y));
            }
        }
        Ok(())
    }
    pub(crate) fn place(&self, event: &NodeCustomEvent, x: i32, y: i32) -> Result<()> {
        let snapped = self.pixel_bounds();
        if x != snapped.x || y != snapped.y {
            self.place_bounds(x, y, snapped.width, snapped.height)?;
        }
        event.layout_child(&self.mounted().borrow(), x, y)?;
        Ok(())
    }
    pub(super) fn measure(&self, event: &NodeCustomEvent) -> Result<()> {
        let mut frame = self.frame.get();
        if self.wrapper.borrow().is_none()
            && let Some(modal) = self.modal.borrow().as_ref()
        {
            let size = modal.measure(event)?;
            frame.width = size.width;
            frame.height = size.height;
            if self.frame.get() != frame
                && let Some(canvas) = self.canvas.borrow().as_ref()
            {
                canvas.invalidate()?;
            }
            if self.frame.replace(frame) != frame {
                self.invalidate_composites();
            }
            self.raw_frame.set(frame);
        }
        // Rosen's `RSObjAbsGeometry::UpdateMatrix` returns early when both
        // width and height are `<= 0`, discarding the node's `(x, y)` layout
        // offset and transforms for all descendants, and `A::ResponseRegion`
        // percentages multiply by the measured size. Keep unclipped containers
        // at least 1px in each axis so their geometry and hit regions propagate.
        let bounds = self.pixel_bounds();
        let mut width = bounds.width;
        let mut height = bounds.height;
        if !self.clips_native_subtree() && !self.children.borrow().is_empty() {
            width = width.max(1);
            height = height.max(1);
        }
        event.set_measured_size(width, height)?;
        if let Some(input) = self.input.borrow().as_ref() {
            input.measure(event)?;
        } else if let Some(image) = self.image.borrow().as_ref() {
            image.measure(event)?;
        } else if let Some(scroll) = self.scroll.borrow().as_ref() {
            crate::render::layout::ChildMeasure::new(event).child(&scroll.mounted().borrow())?;
        } else {
            self.measure_children(event)?;
        }
        Ok(())
    }
    pub(crate) fn measure_children(&self, event: &NodeCustomEvent) -> Result<()> {
        let mut measure = crate::render::layout::ChildMeasure::new(event);
        if let Some(sink) = self.focus_sink.borrow().as_ref() {
            measure.child(&sink.borrow())?;
        }
        if let Some(web) = self
            .web
            .borrow()
            .as_ref()
            .filter(|web| web.native().borrow().is_owned())
        {
            measure.child(&web.native().borrow())?;
        }
        if let Some(video) = self
            .video
            .borrow()
            .as_ref()
            .filter(|video| !video.is_fullscreen() && video.native().borrow().is_owned())
        {
            measure.child(&video.native().borrow())?;
        }
        if let Some(screen) = self.screen.borrow().as_ref() {
            screen.measure(event)?;
        }
        if let Some(component) = self.component.borrow().as_ref() {
            measure.child(&component.native.borrow())?;
        }
        if let Some(surface) = self.shaders.native(self.id) {
            measure.child(&surface.borrow())?;
        }
        if let Some(surface) = self.gpus.native(self.id) {
            measure.child(&surface.borrow())?;
        }
        if self.id == nsh_core::ROOT_ID
            && let Some(owner) = self.fullscreen_video.borrow().upgrade()
            && let Some(video) = owner.video.borrow().as_ref()
        {
            let frame = self.frame.get();
            video.fullscreen_frame(Size::new(frame.width, frame.height))?;
            measure.child(&video.native().borrow())?;
        }
        // Engine children have independent LayoutRect boundaries and native
        // Position. Their own dirty layout tasks apply engine-resolved geometry;
        // walking them here repeats native measurement of unaffected subtrees.
        Ok(())
    }
    pub(super) fn layout(&self, event: &NodeCustomEvent) -> Result<()> {
        let position = event.position_in_layout();
        event.set_layout_position(position.x, position.y)?;
        if self.wrapper.borrow().is_none()
            && let Some(modal) = self.modal.borrow().as_ref()
        {
            modal.laid_out();
        }
        #[cfg(feature = "api-23")]
        self.accessibility_provider.bounds(self)?;
        if let Some(input) = self.input.borrow().as_ref() {
            input.layout(event, self.scale.get())?;
        } else if let Some(image) = self.image.borrow().as_ref() {
            image.layout(event, self.scale.get())?;
        } else if let Some(scroll) = self.scroll.borrow().as_ref() {
            event.layout_child(&scroll.mounted().borrow(), 0, 0)?;
        } else {
            self.layout_children(event)?;
        }
        Ok(())
    }
    pub(crate) fn layout_children(&self, event: &NodeCustomEvent) -> Result<()> {
        if let Some(sink) = self.focus_sink.borrow().as_ref() {
            event.layout_child(&sink.borrow(), 0, 0)?;
        }
        if let Some(web) = self
            .web
            .borrow()
            .as_ref()
            .filter(|web| web.native().borrow().is_owned())
        {
            event.layout_child(&web.native().borrow(), 0, 0)?;
        }
        if let Some(video) = self
            .video
            .borrow()
            .as_ref()
            .filter(|video| !video.is_fullscreen() && video.native().borrow().is_owned())
        {
            event.layout_child(&video.native().borrow(), 0, 0)?;
        }
        if let Some(component) = self.component.borrow().as_ref() {
            event.layout_child(&component.native.borrow(), 0, 0)?;
        }
        if let Some(surface) = self.shaders.native(self.id) {
            let overflow = (self.shaders.overflow(self.id) * self.scale.get()).round() as i32;
            event.layout_child(&surface.borrow(), -overflow, -overflow)?;
        }
        if let Some(surface) = self.gpus.native(self.id) {
            event.layout_child(&surface.borrow(), 0, 0)?;
        }
        // Engine children place themselves through native Position; only
        // platform-owned children participate in this parent's layout pass.
        if let Some(screen) = self.screen.borrow().as_ref() {
            screen.layout(event)?;
        }
        if self.id == nsh_core::ROOT_ID
            && let Some(owner) = self.fullscreen_video.borrow().upgrade()
            && let Some(video) = owner.video.borrow().as_ref()
        {
            event.layout_child(&video.native().borrow(), 0, 0)?;
        }
        Ok(())
    }
}
