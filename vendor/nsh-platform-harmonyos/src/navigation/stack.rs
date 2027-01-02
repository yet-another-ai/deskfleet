//! Retained stacks and native headers. Back decisions use mounted props;
//! dismissed screens stay hidden until the engine removes their routes.
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

use nsh_core::{
    EdgeInsets, EventKind, EventPayload, Points, ScreenAnimation, ScreenConfig, ViewKind,
};
use ohos_arkui_binding::{
    common::attribute::ArkUINodeAttributeNumber as Number,
    component::{
        attribute::{ArkUICommonAttribute, ArkUIEvent},
        built_in_component::{Custom, Stack, Text},
    },
    types::{
        advanced::{LengthMetricUnit, NodeDirtyFlag},
        attribute::ArkUINodeAttributeType as A,
        node_type::ArkUINodeType,
    },
};

use crate::{
    navigation::motion::Motion,
    render::node::{NativeNode, Node, Result},
    text::typography::argb,
};

type SettledCallback = Box<dyn FnOnce(bool)>;

pub(crate) struct Screen {
    owner: Weak<Node>,
    pub(crate) config: RefCell<ScreenConfig>,
    pub(crate) popped: Cell<bool>,
    header: NativeNode,
    title: NativeNode,
    back: NativeNode,
    back_paint: RefCell<Option<crate::render::paint_node::PaintNode>>,
    has_back: Cell<bool>,
    top: Cell<bool>,
    revealed: Cell<bool>,
    entered: Cell<bool>,
    progress: Cell<f32>,
    pub(crate) peer: RefCell<Weak<Node>>,
    motion: RefCell<Option<Motion>>,
    shader: RefCell<Option<Rc<crate::render::shader::navigation::Navigation>>>,
    transition_closing: Cell<Option<bool>>,
    immediate_removal: Cell<bool>,
    detached_for_pop: Cell<Option<usize>>,
    insets: Cell<Option<EdgeInsets>>,
    on_settled: RefCell<Vec<SettledCallback>>,
}
impl Screen {
    #[cfg(feature = "dev")]
    pub(crate) fn test_animating(&self) -> bool {
        self.motion.borrow().is_some()
    }
    pub(crate) fn header(&self) -> &NativeNode {
        &self.header
    }

    pub(crate) fn new(owner: Weak<Node>) -> Result<Rc<Self>> {
        let header = Stack::new()?.into_node();
        let title = Text::new()?.into_node();
        let back = Custom::new()?.into_node();
        for node in [&header, &title, &back] {
            node.borrow().set_length_metric_unit(LengthMetricUnit::Vp)?;
        }
        header.borrow().z_index(1)?;
        header.borrow().set_i32_attribute(
            A::HitTestBehavior,
            ohos_arkui_binding::types::view::HitTestMode::Transparent.into(),
        )?;
        title.borrow().set_i32_attribute(
            A::HitTestBehavior,
            ohos_arkui_binding::types::view::HitTestMode::None.into(),
        )?;
        header.borrow_mut().add_child(back.clone())?;
        header.borrow_mut().add_child(title.clone())?;
        back.borrow()
            .set_u32_attribute(A::AccessibilityRole, ArkUINodeType::Button.into())?;
        back.borrow().set_i32_attribute(
            A::AccessibilityMode,
            ohos_arkui_binding::types::view::AccessibilityMode::Enabled.into(),
        )?;
        let back_id = owner.upgrade().map_or_else(
            || "nsh-header-back".to_owned(),
            |n| format!("nsh-header-back-{}", n.id),
        );
        back.borrow().id(&back_id)?;
        back.borrow().width(44.0)?;
        back.borrow().height(44.0)?;
        title.borrow().set_f32_attribute(A::FontSize, 18.0)?;
        title.borrow().set_i32_attribute(A::TextAlign, 0)?;
        title.borrow().set_i32_attribute(A::TextMaxLines, 1)?;
        title.borrow().set_i32_attribute(A::TextOverflow, 2)?;
        title.borrow().height(44.0)?;
        let screen = Rc::new(Self {
            owner,
            config: RefCell::default(),
            popped: Cell::new(false),
            header,
            title,
            back,
            back_paint: RefCell::new(None),
            has_back: Cell::new(false),
            top: Cell::new(false),
            revealed: Cell::new(false),
            entered: Cell::new(false),
            progress: Cell::new(0.0),
            peer: RefCell::default(),
            motion: RefCell::default(),
            shader: RefCell::default(),
            transition_closing: Cell::new(None),
            immediate_removal: Cell::new(false),
            detached_for_pop: Cell::new(None),
            insets: Cell::new(None),
            on_settled: RefCell::default(),
        });
        let weak = Rc::downgrade(&screen);
        let paint = crate::render::paint_node::PaintNode::new_attached(
            &screen.back,
            -1,
            true,
            move |canvas| {
                crate::render::node::callback(|| {
                    let Some(screen) = weak.upgrade() else {
                        return Ok(());
                    };
                    let Some(owner) = screen.owner.upgrade() else {
                        return Ok(());
                    };
                    use ohos_drawing_binding::{LineCap, LineJoin, Path, Pen};
                    let scale = owner.scale.get();
                    let (x, y) = (22.0 * scale, 22.0 * scale);
                    let direction = if owner.platform.get().rtl { -1.0 } else { 1.0 };
                    let mut path = Path::new();
                    path.move_to(x + 4.0 * scale * direction, y - 8.0 * scale);
                    path.line_to(x - 4.0 * scale * direction, y);
                    path.line_to(x + 4.0 * scale * direction, y + 8.0 * scale);
                    let dark = owner
                        .appearance
                        .get()
                        .resolve(owner.platform.get().color_scheme)
                        == nsh_engine::ColorScheme::Dark;
                    let color = screen
                        .config
                        .borrow()
                        .tint_color
                        .map(argb)
                        .unwrap_or_else(|| owner.theme.borrow().color("foreground", dark));
                    let mut pen = Pen::new();
                    pen.set_anti_alias(true);
                    pen.set_color(color);
                    pen.set_width(2.0 * scale);
                    pen.set_cap(LineCap::RoundCap);
                    pen.set_join(LineJoin::RoundJoin);
                    canvas.attach_pen(&pen);
                    canvas.draw_path(&path);
                    canvas.detach_pen();
                    Ok(())
                });
            },
        )?;
        *screen.back_paint.borrow_mut() = Some(paint);
        let weak = Rc::downgrade(&screen);
        screen.back.borrow_mut().on_click(move || {
            if let Some(screen) = weak.upgrade() {
                crate::render::node::callback(|| screen.request_back());
            }
        });
        Ok(screen)
    }
    pub(crate) fn is_top(&self) -> bool {
        self.top.get() && !self.popped.get()
    }
    pub(crate) fn has_back(&self) -> bool {
        self.has_back.get()
    }
    pub(crate) fn insets_initialized(&self) -> bool {
        self.insets.get().is_some()
    }
    pub(crate) fn paint_visible(&self) -> bool {
        crate::render::shader::navigation::screen_paint_visible(
            self.shader.borrow().as_deref(),
            self.is_top(),
            self.revealed.get(),
            self.motion.borrow().is_some(),
        )
    }

    pub(crate) fn on_shader_captured(
        &self,
        navigation: &crate::render::shader::navigation::Navigation,
    ) -> Result<()> {
        let matches = self
            .shader
            .borrow()
            .as_ref()
            .is_some_and(|current| current.key == navigation.key);
        if !matches {
            return Ok(());
        }
        if navigation.backwards && self.popped.get() {
            // The GPU owns the outgoing image. ArkUI's texture export can keep
            // drawing a retained hidden child until the native child list changes.
            if let Some(owner) = self.owner.upgrade()
                && let Some(parent) = owner.mount_parent.borrow().upgrade()
            {
                let mounted = owner.mounted();
                let index = parent
                    .borrow()
                    .children()
                    .iter()
                    .position(|c| Rc::ptr_eq(c, &mounted));
                if let Some(index) = index {
                    parent.borrow_mut().remove_child(index)?;
                    self.detached_for_pop.set(Some(index));
                    parent.borrow().mark_dirty(NodeDirtyFlag::NeedRender)?;
                }
            }
        } else if !navigation.backwards {
            self.progress.set(0.0);
        }
        self.show()?;
        self.paint()
    }
    pub(crate) fn large_title_offset(&self) -> f32 {
        if self
            .owner
            .upgrade()
            .is_some_and(|owner| owner.platform.get().os.is_desktop())
        {
            return 0.0;
        }
        let c = self.config.borrow();
        if c.header_visible && !c.header_transparent && c.large_title {
            52.0 + self
                .owner
                .upgrade()
                .map_or(0.0, |owner| owner.top_overlap())
        } else {
            0.0
        }
    }
    pub(crate) fn configure(&self, config: ScreenConfig) -> Result<()> {
        let backdrop_changed = self.config.borrow().content_background != config.content_background;
        *self.config.borrow_mut() = config;
        if backdrop_changed && let Some(owner) = self.owner.upgrade() {
            owner.restore_style()?;
        }
        if self.insets.get().is_some() {
            self.update(self.has_back.get())?;
        }
        Ok(())
    }
    pub(crate) fn update_environment(&self) -> Result<()> {
        if let Some(owner) = self.owner.upgrade() {
            owner.restore_style()?;
        }
        self.update(self.has_back.get())
    }
    /// Refreshes safe-area insets and header positioning when this screen's
    /// ancestors move or resize without changing the screen's own size.
    pub(crate) fn sync_insets(&self) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        if owner.parent.get().is_none() {
            return Ok(());
        }
        let c = self.config.borrow();
        let desktop = owner.platform.get().os.is_desktop();
        let show_native_header = c.header_visible && !desktop;
        let screen_safe = owner.safe_area_overlap();
        let height = if show_native_header {
            52.0 + screen_safe.top.0
        } else {
            0.0
        };
        let next = EdgeInsets {
            top: if show_native_header {
                if c.header_transparent {
                    Points(height)
                } else {
                    Points::ZERO
                }
            } else {
                screen_safe.top
            },
            right: screen_safe.right,
            bottom: screen_safe.bottom,
            left: screen_safe.left,
        };
        let header_changed = !desktop
            && !c.large_title
            && !c.header_transparent
            && (c.header_height.0 - height).abs() > 0.01;
        drop(c);
        if self.insets.get() != Some(next) || header_changed {
            self.update(self.has_back.get())?;
        }
        Ok(())
    }
    pub(crate) fn update(&self, has_back: bool) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        self.has_back.set(has_back);
        let c = self.config.borrow();
        let dark = owner
            .appearance
            .get()
            .resolve(owner.platform.get().color_scheme)
            == nsh_engine::ColorScheme::Dark;
        let fg = owner.theme.borrow().color("foreground", dark);
        let desktop = owner.platform.get().os.is_desktop();
        let show_native_header = c.header_visible && !desktop;
        let screen_safe = owner.safe_area_overlap();
        let overlap = screen_safe.top.0;
        let height = if show_native_header {
            52.0 + overlap
        } else {
            0.0
        };
        if owner.parent.get().is_some() {
            if !desktop
                && !c.large_title
                && !c.header_transparent
                && (c.header_height.0 - height).abs() > 0.01
            {
                owner
                    .control
                    .set_screen_header(owner.id, Some(Points(height)));
            }
            let insets = EdgeInsets {
                top: if show_native_header {
                    if c.header_transparent {
                        Points(height)
                    } else {
                        Points::ZERO
                    }
                } else {
                    screen_safe.top
                },
                right: screen_safe.right,
                bottom: screen_safe.bottom,
                left: screen_safe.left,
            };
            if self.insets.replace(Some(insets)) != Some(insets) {
                owner.emit(
                    EventKind::Insets,
                    nsh_core::navigation::insets_payload(insets),
                );
            }
        }
        let h = self.header.borrow();
        h.width(owner.frame.get().width)?;
        h.height(height)?;
        h.set_i32_attribute(A::Visibility, i32::from(!show_native_header))?;
        h.background_color(if c.header_transparent {
            0
        } else {
            c.background_color
                .map(argb)
                .unwrap_or_else(|| owner.theme.borrow().color("card", dark))
        })?;
        if show_native_header && !c.header_transparent && c.header_shadow_visible {
            let hairline = owner.theme.borrow().color("border", dark);
            h.set_number_slice_attribute(
                A::BorderWidth,
                &[
                    Number::Float(0.0),
                    Number::Float(0.0),
                    Number::Float(0.5),
                    Number::Float(0.0),
                ],
            )?;
            h.set_number_slice_attribute(A::BorderColor, &[Number::Uint(hairline); 4])?;
        } else {
            h.reset_attribute(A::BorderWidth)?;
            h.reset_attribute(A::BorderColor)?;
        }
        self.title
            .borrow()
            .set_string_attribute(A::TextContent, c.title.as_deref().unwrap_or(""))?;
        self.title
            .borrow()
            .set_u32_attribute(A::FontColor, c.title_color.map(argb).unwrap_or(fg))?;
        self.title.borrow().set_i32_attribute(
            A::TextAlign,
            match c.title_align {
                nsh_core::HeaderTitleAlign::Center => 1,
                _ => 0,
            },
        )?;
        self.layout_title(&owner, &c)?;
        self.title
            .borrow()
            .set_i32_attribute(A::Visibility, i32::from(c.title_view.is_some()))?;
        self.back.borrow().set_position(vec![
            if owner.platform.get().rtl {
                (owner.frame.get().width - 48.0).max(0.0)
            } else {
                4.0
            },
            4.0 + overlap,
        ])?;
        self.invalidate_back()?;
        let label = self.previous().and_then(|previous| {
            let screen = previous.screen.borrow();
            let config = screen.as_ref()?.config.borrow();
            config.back_title.clone().or_else(|| config.title.clone())
        });
        self.back
            .borrow()
            .set_string_attribute(A::AccessibilityText, label.as_deref().unwrap_or(""))?;
        self.back
            .borrow()
            .set_i32_attribute(A::Visibility, i32::from(!has_back || !c.back_visible))?;
        drop(c);
        for child in owner.children.borrow().iter().filter_map(Weak::upgrade) {
            if child.kind == ViewKind::HeaderItem {
                child.restore_style()?;
                child.update_layout_bounds()?;
            } else {
                child.set_frame(child.raw_frame.get())?;
            }
        }
        owner
            .native
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
        owner
            .native
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedLayout)?;
        Ok(())
    }
    fn title_bounds(&self, owner: &Node, config: &ScreenConfig) -> (f32, f32) {
        let mut left = 0.0;
        let mut right = 0.0;
        for child in owner.children.borrow().iter().filter_map(Weak::upgrade) {
            if child.kind != ViewKind::HeaderItem || !child.header_item_visible() {
                continue;
            }
            if config.left == Some(child.id) {
                left = child.frame.get().width;
            }
            if config.right == Some(child.id) {
                right = child.frame.get().width;
            }
        }
        super::motion::title_bounds_aligned(
            owner.frame.get().width,
            self.has_back.get() && config.back_visible,
            left,
            right,
            owner.platform.get().rtl,
            config.title_align == nsh_core::HeaderTitleAlign::Center,
        )
    }
    fn layout_title(&self, owner: &Node, config: &ScreenConfig) -> Result<()> {
        let (x, width) = self.title_bounds(owner, config);
        self.title.borrow().width(width)?;
        self.title
            .borrow()
            .set_position(vec![x, 4.0 + owner.top_overlap()])?;
        Ok(())
    }
    fn invalidate_back(&self) -> Result<()> {
        if let Some(paint) = self.back_paint.borrow().as_ref()
            && let Some(owner) = self.owner.upgrade()
        {
            let side = (44.0 * owner.scale.get()).round() as i32;
            paint.bounds([0, 0, side, side])?;
            paint.invalidate()?;
        }
        Ok(())
    }
    pub(crate) fn request_back(&self) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        if self.popped.get() {
            return Ok(());
        }
        if owner.interaction.mask().contains(EventKind::BackRequest) {
            owner.emit(EventKind::BackRequest, EventPayload::None);
        }
        if self.has_back.get() && !self.config.borrow().prevent_back {
            self.popped.set(true);
            self.pop()?;
            if let Some(dispatcher) = owner.dispatcher.upgrade() {
                dispatcher.send(crate::app::runtime::Message::ReconcileNavigation);
            }
            owner.emit(EventKind::Dismiss, EventPayload::None);
        }
        Ok(())
    }
    pub(crate) fn owner(&self) -> Option<Rc<Node>> {
        self.owner.upgrade()
    }
    pub(crate) fn previous(&self) -> Option<Rc<Node>> {
        let owner = self.owner.upgrade()?;
        let parent = owner.parent_node.borrow().upgrade()?;
        let mut previous = None;
        for child in parent.children.borrow().iter().filter_map(Weak::upgrade) {
            if child.id == owner.id {
                return previous;
            }
            if child.kind == ViewKind::Screen
                && !child.is_leaving()
                && child
                    .screen
                    .borrow()
                    .as_ref()
                    .is_some_and(|screen| !screen.popped.get())
            {
                previous = Some(child);
            }
        }
        None
    }
    pub(crate) fn is_unanimated(&self) -> bool {
        self.motion.borrow().is_none() && self.shader.borrow().is_none()
    }
    #[cfg(feature = "webview")]
    pub(crate) fn is_entering(&self) -> bool {
        !self.popped.get()
            && (self
                .motion
                .borrow()
                .as_ref()
                .is_some_and(|motion| motion.to == 0.0)
                || self
                    .shader
                    .borrow()
                    .as_ref()
                    .is_some_and(|nav| !nav.backwards && nav.running()))
    }
    #[cfg(feature = "webview")]
    pub(crate) fn when_settled(&self, callback: impl FnOnce(bool) + 'static) {
        if self.is_entering() {
            self.on_settled.borrow_mut().push(Box::new(callback));
        } else {
            callback(!self.popped.get());
        }
    }
    fn notify_settled(&self, entered: bool) {
        let callbacks = std::mem::take(&mut *self.on_settled.borrow_mut());
        for callback in callbacks {
            callback(entered);
        }
    }
    fn show(&self) -> Result<()> {
        if let Some(owner) = self.owner.upgrade() {
            owner.restore_style()?;
        }
        Ok(())
    }
    fn reveal(&self) -> Result<bool> {
        let Some(previous) = self.previous() else {
            return Ok(false);
        };
        if let Some(screen) = previous.screen.borrow().as_ref() {
            // A new push can interrupt the preceding push at its settled position.
            if screen.motion.borrow().is_some() || screen.shader.borrow().is_some() {
                screen.settle()?;
            }
            screen.revealed.set(true);
            screen.show()?;
        }
        *self.peer.borrow_mut() = Rc::downgrade(&previous);
        Ok(true)
    }
    fn resolved_motion(&self, owner: &Node) -> Option<(std::time::Duration, bool)> {
        crate::navigation::motion::screen_motion(
            self.config.borrow().animation,
            owner.platform.get().os.is_desktop(),
            owner.platform.get().reduce_motion,
        )
    }
    fn paint(&self) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        if let Some(nav) = self.shader.borrow().as_ref() {
            // The worker already owns the departing picture. Keep the outgoing
            // screen outside the exported viewport while ArkUI draws the peer.
            if nav.backwards && !nav.capturing() {
                let sign = if owner.platform.get().rtl { -1.0 } else { 1.0 };
                owner.navigation_presentation(0.0, sign * owner.frame.get().width)?;
            } else {
                owner.navigation_presentation(1.0, 0.0)?;
            }
            if let Some(peer) = self.peer.borrow().upgrade() {
                peer.navigation_presentation(1.0, 0.0)?;
            }
            return Ok(());
        }
        let p = self.progress.get();
        let fade = matches!(
            self.config.borrow().animation,
            ScreenAnimation::Fade | ScreenAnimation::Shared
        ) || owner.platform.get().reduce_motion;
        let sign = if owner.platform.get().rtl { -1.0 } else { 1.0 };
        let (enter_x, _) =
            nsh_core::navigation::push_offsets(nsh_core::Points(owner.frame.get().width), 1.0 - p);
        let alpha = if fade { 1.0 - p } else { 1.0 };
        let dx = if fade { 0.0 } else { enter_x.0 * sign };
        owner.navigation_presentation(alpha, dx)?;
        if let Some(peer) = self.peer.borrow().upgrade() {
            let (_, below_x) = nsh_core::navigation::push_offsets(
                nsh_core::Points(peer.frame.get().width),
                1.0 - p,
            );
            peer.navigation_presentation(1.0, if fade { 0.0 } else { below_x.0 * sign })?;
        }
        Ok(())
    }
    fn start_motion(&self, owner: &Rc<Node>, to: f32) -> Result<()> {
        let motion = self.resolved_motion(owner);
        *self.motion.borrow_mut() = Some(Motion::new(
            None,
            self.progress.get(),
            to,
            motion.map(|motion| motion.0),
        ));
        self.show()?;
        self.paint()?;
        owner.animator.track(owner);
        Ok(())
    }
    fn animate(&self, to: f32) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        let start_shader =
            (to == 1.0 && self.progress.get() == 0.0) || (to == 0.0 && self.progress.get() == 1.0);
        if start_shader
            && let Some(navigation) =
                owner
                    .shaders
                    .begin_navigation(&owner, self.peer.borrow().upgrade(), to == 1.0)?
        {
            self.motion.borrow_mut().take();
            *self.shader.borrow_mut() = Some(navigation);
            self.show()?;
            self.paint()?;
            owner.animator.track(&owner);
            return Ok(());
        }
        if self.shader.borrow_mut().take().is_some() {
            owner.shaders.end_navigation(owner.id)?;
        }
        self.start_motion(&owner, to)
    }

    fn transition_event(&self, kind: EventKind, closing: bool) {
        if let Some(owner) = self.owner.upgrade()
            && owner.interaction.mask().contains(kind)
        {
            // The outgoing screen can already be marked as leaving, which
            // filters ordinary input events in Node::emit.
            owner.control.dispatch_event(
                owner.id,
                kind,
                nsh_core::navigation::transition_payload(closing),
            );
        }
    }

    fn begin_transition(&self, closing: bool) {
        if self.transition_closing.get() != Some(closing) {
            self.end_transition(EventKind::TransitionEnd);
            self.transition_closing.set(Some(closing));
            self.transition_event(EventKind::TransitionStart, closing);
        }
    }

    fn end_transition(&self, kind: EventKind) {
        if let Some(closing) = self.transition_closing.take() {
            self.transition_event(kind, closing);
        }
    }

    fn push(&self) -> Result<()> {
        self.begin_transition(false);
        let animated = self.owner.upgrade().is_some_and(|owner| {
            owner.navigation_shader.borrow().is_some() || self.resolved_motion(&owner).is_some()
        });
        if animated && self.reveal()? {
            self.progress.set(1.0);
            self.animate(0.0)?;
        } else {
            self.end_transition(EventKind::TransitionEnd);
        }
        Ok(())
    }
    fn pop(&self) -> Result<bool> {
        self.notify_settled(false);
        let Some(owner) = self.owner.upgrade() else {
            return Ok(false);
        };

        if self.immediate_removal.get() {
            return Ok(false);
        }
        if self
            .motion
            .borrow()
            .as_ref()
            .is_some_and(|motion| motion.to == 1.0)
            || self.shader.borrow().as_ref().is_some_and(|n| n.backwards)
        {
            return Ok(true);
        }
        self.begin_transition(true);
        if (self.resolved_motion(&owner).is_none() && owner.navigation_shader.borrow().is_none())
            || !self.reveal()?
        {
            self.progress.set(1.0);
            let sign = if owner.platform.get().rtl { -1.0 } else { 1.0 };
            owner.navigation_presentation(0.0, owner.frame.get().width * sign)?;
            self.show()?;
            self.end_transition(EventKind::TransitionEnd);
            return Ok(false);
        }
        owner.set_leaving(true);
        self.animate(1.0)?;
        Ok(true)
    }
    pub(crate) fn remove(&self) -> Result<bool> {
        if self.immediate_removal.get() {
            return Ok(false);
        }
        if !self.is_top() {
            return Ok(false);
        }
        self.popped.set(true);
        self.pop()
    }
    pub(crate) fn prepare_removal(&self, animated: bool) -> Result<()> {
        self.immediate_removal.set(!animated);
        if !animated {
            self.settle()?;
            if let Some(owner) = self.owner.upgrade() {
                owner.set_leaving(false);
            }
        }
        Ok(())
    }
    fn settle(&self) -> Result<()> {
        self.detached_for_pop.take();
        let popped = self.popped.get();
        let shader = self.shader.borrow_mut().take();
        self.motion.borrow_mut().take();
        self.progress.set(if popped { 1.0 } else { 0.0 });
        if let Some(peer) = self.peer.replace(Weak::new()).upgrade() {
            let shared = self
                .owner
                .upgrade()
                .and_then(|owner| owner.parent_node.borrow().upgrade())
                .is_some_and(|stack| {
                    stack
                        .children
                        .borrow()
                        .iter()
                        .filter_map(Weak::upgrade)
                        .filter(|child| {
                            !self.owner.upgrade().is_some_and(|o| Rc::ptr_eq(&o, child))
                        })
                        .filter_map(|child| child.screen.borrow().clone())
                        .any(|screen| {
                            screen
                                .peer
                                .borrow()
                                .upgrade()
                                .is_some_and(|p| Rc::ptr_eq(&p, &peer))
                        })
                });
            if !shared {
                if let Some(screen) = peer.screen.borrow().as_ref() {
                    screen.revealed.set(false);
                    screen.show()?;
                }
                peer.navigation_presentation(1.0, 0.0)?;
                peer.invalidate_scene();
            }
        }

        if let Some(owner) = self.owner.upgrade() {
            if popped {
                let sign = if owner.platform.get().rtl { -1.0 } else { 1.0 };
                owner.navigation_presentation(0.0, owner.frame.get().width * sign)?;
            } else {
                owner.navigation_presentation(1.0, 0.0)?;
            }
        }
        self.show()?;

        if shader.is_some()
            && let Some(owner) = self.owner.upgrade()
        {
            owner.shaders.end_navigation(owner.id)?;
        }
        self.end_transition(EventKind::TransitionEnd);
        self.notify_settled(!popped);
        Ok(())
    }
    pub(crate) fn frame(&self, now: f64) -> Result<(bool, bool)> {
        let shader = self
            .shader
            .borrow()
            .as_ref()
            .map(|n| (n.running(), n.take_fallback(), n.backwards));
        if let Some((running, fallback, backwards)) = shader {
            if running {
                return Ok((true, false));
            }
            if fallback {
                self.shader.borrow_mut().take();
                if let Some(owner) = self.owner.upgrade() {
                    if let Some(index) = self.detached_for_pop.take()
                        && let Some(parent) = owner.mount_parent.borrow().upgrade()
                    {
                        let mounted = owner.mounted();
                        let mut parent = parent.borrow_mut();
                        if !parent.children().iter().any(|c| Rc::ptr_eq(c, &mounted)) {
                            let at = index.min(parent.children().len());
                            parent.insert_child(mounted, at)?;
                        }
                    }
                    owner.shaders.end_navigation(owner.id)?;
                    if !backwards && self.progress.get() == 0.0 {
                        self.progress.set(1.0);
                    }
                    self.start_motion(&owner, if backwards { 1.0 } else { 0.0 })?;
                } else {
                    self.settle()?;
                    return Ok((false, backwards));
                }
            } else {
                self.settle()?;
                return Ok((false, backwards));
            }
        }
        let state = self.motion.borrow().as_ref().map(|motion| motion.step(now));
        let Some((progress, done, to)) = state else {
            return Ok((false, false));
        };
        self.progress.set(progress);
        self.paint()?;
        if done {
            self.settle()?;
        }
        Ok((!done, done && to == 1.0))
    }
    pub(crate) fn can_swipe(&self, x: f32) -> bool {
        let Some(owner) = self.owner.upgrade() else {
            return false;
        };
        if owner.platform.get().os.is_desktop() {
            return false;
        }
        let c = self.config.borrow();
        self.is_top()
            && self.has_back.get()
            && c.gesture_enabled
            && self.motion.borrow().is_none()
            && self.shader.borrow().is_none()
            && !owner.platform.get().screen_reader
            && if owner.platform.get().rtl {
                x >= owner.frame.get().width - 24.0
            } else {
                x <= 24.0
            }
    }
    pub(crate) fn swipe(&self, dx: f32) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        if self.peer.borrow().upgrade().is_none() {
            self.reveal()?;
        }
        self.begin_transition(true);
        let raw = (dx / owner.frame.get().width.max(1.0)).clamp(0.0, 1.0);
        let progress = if self.config.borrow().prevent_back {
            raw * 0.25
        } else {
            raw
        };
        self.progress.set(progress);
        self.paint()
    }
    pub(crate) fn finish_swipe(&self, complete: bool) -> Result<()> {
        if complete && self.is_top() && self.config.borrow().gesture_enabled {
            if self.config.borrow().prevent_back {
                self.end_transition(EventKind::GestureCancel);
                self.animate(0.0)?;
            }
            self.request_back()
        } else {
            self.end_transition(EventKind::GestureCancel);
            self.animate(0.0)
        }
    }
    pub(crate) fn measure(
        &self,
        event: &ohos_arkui_binding::api::node_custom_event::NodeCustomEvent,
    ) -> Result<()> {
        let mut measure = crate::render::layout::ChildMeasure::new(event);
        if let Some(owner) = self.owner.upgrade() {
            self.layout_title(&owner, &self.config.borrow())?;
            // These slots are explicitly laid out below. A newly attached
            // content wrapper needs measurement in the same parent pass, even
            // when its engine-resolved size has not changed.
            for child in owner
                .children
                .borrow()
                .iter()
                .filter_map(Weak::upgrade)
                .filter(|node| node.kind == ViewKind::HeaderItem)
            {
                measure.child(&child.mounted().borrow())?;
            }
        }
        measure.child(&self.header.borrow())?;
        Ok(())
    }
    pub(crate) fn item_position(&self, child: &Node) -> Option<(f32, f32)> {
        let owner = self.owner.upgrade()?;
        let c = self.config.borrow();
        if owner.platform.get().os.is_desktop() {
            return (c.header_view == Some(child.id)).then(|| {
                let frame = child.frame.get();
                (frame.x, frame.y)
            });
        }
        if !c.header_visible {
            return None;
        }
        let width = owner.frame.get().width;
        let frame = child.frame.get();
        let x = if c.left == Some(child.id) {
            if self.has_back.get() && c.back_visible {
                56.0
            } else {
                12.0
            }
        } else if c.right == Some(child.id) {
            width - frame.width - 12.0
        } else if c.title_view == Some(child.id) {
            let (start, available) = self.title_bounds(&owner, &c);
            start + (available - frame.width).max(0.0) * 0.5
        } else {
            return None;
        };
        let x = if owner.platform.get().rtl && c.title_view != Some(child.id) {
            width - x - frame.width
        } else {
            x
        };
        let y = owner.top_overlap() + (52.0 - frame.height).max(0.0) * 0.5;
        Some((x, y))
    }
    pub(crate) fn layout(
        &self,
        event: &ohos_arkui_binding::api::node_custom_event::NodeCustomEvent,
    ) -> Result<()> {
        event.layout_child(&self.header.borrow(), 0, 0)?;
        if let Some(owner) = self.owner.upgrade() {
            for child in owner
                .children
                .borrow()
                .iter()
                .filter_map(Weak::upgrade)
                .filter(|n| n.kind == ViewKind::HeaderItem)
            {
                if let Some((x, y)) = self.item_position(&child) {
                    child.place(
                        event,
                        (x * owner.scale.get()).round() as i32,
                        (y * owner.scale.get()).round() as i32,
                    )?;
                }
            }
        }
        Ok(())
    }
    pub(crate) fn install(&self, owner: &Node) -> Result<()> {
        owner.native.borrow_mut().add_child(self.header.clone())?;
        Ok(())
    }
}
pub(crate) fn reconcile<'a>(stacks: impl Iterator<Item = &'a Rc<Node>>) -> Result<()> {
    for stack in stacks {
        let screens: Vec<_> = stack
            .children
            .borrow()
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|node| {
                node.screen
                    .borrow()
                    .as_ref()
                    .is_some_and(|s| !s.popped.get())
            })
            .collect();
        let previous_top = stack
            .children
            .borrow()
            .iter()
            .filter_map(Weak::upgrade)
            .find(|node| node.screen.borrow().as_ref().is_some_and(|s| s.top.get()))
            .map(|node| node.id);
        for (index, screen) in screens.iter().enumerate() {
            if let Some(state) = screen.screen.borrow().as_ref() {
                let top = index + 1 == screens.len();
                let top_changed = state.top.replace(top) != top;
                let entering = state.insets.get().is_none();
                // A content/scroll batch does not change the native header.
                // Updating it would measure and lay out the entire screen again.
                if entering || state.has_back.get() != (index > 0) {
                    state.update(index > 0)?;
                }
                if top
                    && !state.entered.replace(true)
                    && index > 0
                    && previous_top.is_some_and(|id| id != screen.id)
                {
                    state.push()?;
                }
                if entering || top_changed {
                    state.show()?;
                }
            }
        }
    }
    Ok(())
}
