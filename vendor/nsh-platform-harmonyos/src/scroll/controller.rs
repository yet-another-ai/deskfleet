//! ArkUI owns scrolling; core receives absolute offsets and correction counts
//! so its existing virtualized lists can keep their viewport and anchor.

use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};

use nsh_core::{EventKind, EventPayload, Point, Points, ScrollBehavior};
use ohos_arkui_binding::{
    common::attribute::ArkUINodeAttributeNumber as N,
    component::{
        attribute::{ArkUICommonAttribute, ArkUIEvent},
        built_in_component::{Custom, Scroll, Stack},
    },
    types::{
        advanced::{LengthMetricUnit, NodeDirtyFlag},
        attribute::ArkUINodeAttributeType as A,
        event::NodeEventType as E,
        scroll::{ScrollDirection, ScrollSource},
    },
};

use crate::{
    render::{
        geometry::Size,
        node::{NativeNode, Node, Result, callback},
    },
    scroll::motion::{
        ZoomFrame, ZoomMotion, focal_native_offset, native_max_offset, native_to_nsh_offset,
        nsh_to_native_offset, resisted_scale,
    },
};

const KEY_SCROLL_PAGE_OVERLAP_VP: f32 = 40.0;

fn apply_scrollbar_margin(
    node: &ohos_arkui_binding::common::node::ArkUINode,
    start: f32,
    end: f32,
) -> Result<()> {
    if start > 0.0 || end > 0.0 {
        node.set_number_attribute(A::ScrollBarMargin, vec![N::Float(start), N::Float(end)])?;
    } else {
        node.reset_attribute(A::ScrollBarMargin)?;
    }
    Ok(())
}

pub(crate) struct Scroller {
    pub(crate) native: NativeNode,
    pub(crate) wrapper: NativeNode,
    pub(crate) overlay: RefCell<Option<Rc<crate::scroll::overlay::Plane>>>,
    cross: RefCell<Option<NativeNode>>,
    zoom_offset: Cell<Option<(f32, f32, bool)>>,
    pub(crate) content: NativeNode,
    owner: Weak<Node>,
    size: Cell<Size>,
    has_explicit_size: Cell<bool>,
    measured_size: Cell<Size>,
    layout_pending: Cell<bool>,
    viewport_size: Cell<Size>,
    native_width: Cell<f32>,
    offset: Cell<(f32, f32)>,
    reported: super::motion::OffsetReport,
    owed: Cell<(f32, f32)>,
    corrections: Cell<u32>,
    applying_offset: Cell<bool>,
    report_pending: Cell<bool>,
    // The SDK's observed main/cross phases, published together when a command
    // replaces both axes. There is no separate public phase to leave behind.
    phases: Cell<[i32; 2]>,
    scroll_value: Cell<Option<u32>>,
    pull_value: Cell<Option<u32>>,
    pull: Cell<f32>,
    fade: RefCell<Option<super::fade::Fade>>,
    horizontal: Cell<bool>,
    indicator: Cell<bool>,
    mirrored: Cell<bool>,
    keyboard_dismiss: Cell<nsh_core::KeyboardDismissMode>,
    keyboard_bottom_inset: Cell<f32>,
    behavior: RefCell<ScrollBehavior>,
    sticky: RefCell<Vec<(nsh_core::StickyCell, Weak<Node>)>>,
    blocked: Cell<bool>,
    refresh_enabled: Cell<bool>,
    refreshing: Cell<bool>,
    refresh: RefCell<super::refresh::Refresh>,
    zoom: Cell<f32>,
    zoom_start: Cell<f32>,
    zoom_motion: Cell<Option<ZoomMotion>>,
    pinch_focal: Cell<(f32, f32)>,
    centering: Cell<(f32, f32)>,
    pinch_position: Cell<(f32, f32)>,
    snap_limit: Cell<Option<f32>>,
    pinch: RefCell<Option<ohos_arkui_binding::gesture::inner_gesture::Gesture>>,
    selection_progress: RefCell<crate::text::selection::scroll::Progress>,
    culled_nodes: RefCell<Vec<Weak<Node>>>,
}

impl Scroller {
    #[cfg(feature = "dev")]
    pub(crate) fn test_animating(&self) -> bool {
        self.phases.get() != [0; 2] || self.zoom_motion.get().is_some()
    }
    pub(crate) fn is_scrolling(&self) -> bool {
        self.phases.get() != [0; 2]
    }
    pub(crate) fn is_zoomable(&self) -> bool {
        let behavior = self.behavior.borrow();
        behavior.max_zoom > behavior.min_zoom
    }
    pub(crate) fn mounted(&self) -> NativeNode {
        self.overlay
            .borrow()
            .as_ref()
            .map_or_else(|| self.wrapper.clone(), |plane| plane.outer.clone())
    }
    pub(crate) fn prepare_scene(&self, owner: &Rc<Node>) -> Result<()> {
        if self.overlay.borrow().is_none() {
            let plane = crate::scroll::overlay::Plane::new(owner, &self.wrapper)?;
            let index = owner
                .native
                .borrow()
                .children()
                .iter()
                .position(|child| Rc::ptr_eq(child, &self.wrapper))
                .ok_or(crate::render::node::Error::InvalidNode(owner.id))?;
            owner.native.borrow_mut().remove_child(index)?;
            if let Err(error) = owner
                .native
                .borrow_mut()
                .insert_child(plane.outer.clone(), index)
            {
                owner
                    .native
                    .borrow_mut()
                    .insert_child(self.wrapper.clone(), index)?;
                return Err(error.into());
            }
            *self.overlay.borrow_mut() = Some(plane);
        }
        if let Some(plane) = self.overlay.borrow().as_ref() {
            plane.update(owner)?;
        }
        self.update_child_culling()?;
        Ok(())
    }
    pub(crate) fn restore_scene(&self, owner: &Node) -> Result<()> {
        let plane = self.overlay.borrow().clone();
        if let Some(plane) = plane {
            let index = owner
                .native
                .borrow()
                .children()
                .iter()
                .position(|child| Rc::ptr_eq(child, &plane.outer))
                .ok_or(crate::render::node::Error::InvalidNode(owner.id))?;
            plane.restore(owner)?;
            owner.native.borrow_mut().remove_child(index)?;
            owner
                .native
                .borrow_mut()
                .insert_child(self.wrapper.clone(), index)?;
            self.overlay.borrow_mut().take();
        }
        self.update_child_culling()?;
        Ok(())
    }
    pub(crate) fn new(owner: Weak<Node>) -> Result<Rc<Self>> {
        let native = Scroll::new()?.into_node();
        let content = Custom::new()?.into_node();
        let wrapper = Stack::new()?.into_node();
        wrapper
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        wrapper
            .borrow()
            .set_i32_attribute(A::StackAlignContent, 0)?;
        wrapper
            .borrow()
            .set_bool_attribute(A::FocusOnTouch, false)?;
        wrapper.borrow_mut().add_child(native.clone())?;
        native
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        native.borrow().set_i32_attribute(A::Alignment, 0)?;
        native.borrow().set_bool_attribute(A::FocusOnTouch, false)?;
        content
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        content
            .borrow()
            .set_attribute(A::TransformCenter, vec![0.0; 6].into())?;
        native.borrow_mut().add_child(content.clone())?;
        let scroll = Rc::new(Self {
            native,
            wrapper,
            overlay: RefCell::default(),
            cross: RefCell::default(),
            zoom_offset: Cell::new(None),
            content,
            owner,
            size: Cell::new(Size::default()),
            has_explicit_size: Cell::new(false),
            measured_size: Cell::new(Size::default()),
            layout_pending: Cell::new(false),
            viewport_size: Cell::new(Size::default()),
            native_width: Cell::new(f32::NAN),
            offset: Cell::new((0.0, 0.0)),
            reported: super::motion::OffsetReport::default(),
            owed: Cell::new((0.0, 0.0)),
            corrections: Cell::new(0),
            applying_offset: Cell::new(false),
            report_pending: Cell::new(false),
            phases: Cell::new([0; 2]),
            scroll_value: Cell::new(None),
            pull_value: Cell::new(None),
            pull: Cell::new(0.0),
            fade: RefCell::default(),
            horizontal: Cell::new(false),
            indicator: Cell::new(true),
            mirrored: Cell::new(false),
            keyboard_dismiss: Cell::new(nsh_core::KeyboardDismissMode::None),
            keyboard_bottom_inset: Cell::new(0.0),
            behavior: RefCell::default(),
            sticky: RefCell::default(),
            blocked: Cell::new(false),
            refresh_enabled: Cell::new(false),
            refreshing: Cell::new(false),
            refresh: RefCell::default(),
            zoom: Cell::new(1.0),
            zoom_start: Cell::new(1.0),
            zoom_motion: Cell::new(None),
            pinch_focal: Cell::new((0.0, 0.0)),
            centering: Cell::new((0.0, 0.0)),
            pinch_position: Cell::new((0.0, 0.0)),
            snap_limit: Cell::new(None),
            pinch: RefCell::default(),
            selection_progress: RefCell::default(),
            culled_nodes: RefCell::default(),
        });
        let weak = Rc::downgrade(&scroll);
        scroll.content.borrow_mut().on_custom_measure(move |event| {
            callback(|| {
                if let Some(scroll) = weak.upgrade()
                    && let Some(owner) = scroll.owner.upgrade()
                {
                    let size = scroll.size.get();
                    event.set_measured_size(
                        (size.width * owner.scale.get() * scroll.zoom.get()).round() as i32,
                        (size.height * owner.scale.get() * scroll.zoom.get()).round() as i32,
                    )?;
                    scroll.measured_size.set(size);
                    owner.measure_children(event)?;
                }
                Ok(())
            })
        });
        let weak = Rc::downgrade(&scroll);
        scroll.content.borrow_mut().on_custom_layout(move |event| {
            callback(|| {
                if let Some(scroll) = weak.upgrade()
                    && let Some(owner) = scroll.owner.upgrade()
                {
                    let position = event.position_in_layout();
                    event.set_layout_position(position.x, position.y)?;
                    owner.layout_children(event)?;
                    if (scroll.layout_pending.get()
                        || scroll.zoom_offset.get().is_some()
                        || scroll.owed.get() != (0.0, 0.0))
                        && let Some(route) = owner.dispatcher.upgrade()
                    {
                        route.send(crate::app::runtime::Message::FlushScrollLayout(owner.id));
                    }
                }
                Ok(())
            })
        });
        let weak = Rc::downgrade(&scroll);
        scroll.content.borrow_mut().on_axis(move |event| {
            callback(|| {
                if let Some(scroll) = weak.upgrade()
                    && let Some(owner) = scroll.owner.upgrade()
                    && let Some(input) = event.input_event()
                {
                    crate::input::events::handle_axis_event(&owner, &input)?;
                }
                Ok(())
            })
        });
        let weak = Rc::downgrade(&scroll);
        scroll
            .native
            .borrow_mut()
            .on_event(E::ScrollEventOnScrollStart, move |_| {
                if let Some(scroll) = weak.upgrade() {
                    scroll.command_started(0);
                }
            });
        let weak = Rc::downgrade(&scroll);
        scroll
            .native
            .borrow_mut()
            .on_event(E::ScrollEventOnWillScroll, move |event| {
                callback(|| {
                    if let Some(scroll) = weak.upgrade() {
                        let phase = event.component_i32(2).unwrap_or(0);
                        if phase == 1 {
                            scroll.snap_limit.set(None);
                            scroll.zoom_motion.set(None);
                            scroll.owed.set((0.0, 0.0));
                        }
                        let behavior = scroll.behavior.borrow();
                        let source = event.component_i32(3).unwrap_or(-1);
                        if phase == 2
                            && (source == i32::from(ScrollSource::Fling)
                                || source == i32::from(ScrollSource::ScrollBarFling))
                            && behavior.one_step
                            && behavior.snaps()
                        {
                            let horizontal = scroll.horizontal.get();
                            let (dx, dy) = (
                                event.component_f32(0).unwrap_or(0.0),
                                event.component_f32(1).unwrap_or(0.0),
                            );
                            let delta = if horizontal { dx } else { dy };
                            let inset = behavior.content_inset;
                            let lead = if horizontal {
                                inset.left.0
                            } else {
                                inset.top.0
                            };
                            let offset = if horizontal {
                                native_to_nsh_offset(scroll.offset.get().0, lead)
                            } else {
                                native_to_nsh_offset(scroll.offset.get().1, lead)
                            };
                            if scroll.snap_limit.get().is_none()
                                && let Some(owner) = scroll.owner.upgrade()
                            {
                                let frame = owner.frame.get();
                                let size = scroll.size.get();
                                scroll.snap_limit.set(
                                    behavior
                                        .snap_target(
                                            Points(offset),
                                            Points(offset),
                                            delta.signum(),
                                            Points(if horizontal {
                                                frame.width
                                            } else {
                                                frame.height
                                            }),
                                            Points(if horizontal {
                                                size.width
                                            } else {
                                                size.height
                                            }),
                                        )
                                        .map(|p| p.0 + lead),
                                );
                            }
                            if let Some(limit) = scroll.snap_limit.get() {
                                let native_pos = if horizontal {
                                    scroll.offset.get().0
                                } else {
                                    scroll.offset.get().1
                                };
                                let distance = if delta > 0.0 {
                                    delta.min((limit - native_pos).max(0.0))
                                } else {
                                    delta.max((limit - native_pos).min(0.0))
                                };
                                event.set_return_f32_pair(
                                    if horizontal { distance } else { dx },
                                    if horizontal { dy } else { distance },
                                );
                            }
                        }
                    }
                    Ok(())
                });
            });
        let weak = Rc::downgrade(&scroll);
        scroll
            .native
            .borrow_mut()
            .on_event(E::ScrollEventOnScroll, move |_| {
                // Programmatic jumps acknowledge their position synchronously, as on
                // UIKit/Android. Gestures use OnDidScroll once layout settles:
                // ArkUI OnScroll also exposes intermediate animation steps within
                // one frame, which must not race a synchronized peer's commands.
                callback(|| {
                    if let Some(scroll) = weak.upgrade()
                        && scroll.applying_offset.get()
                    {
                        scroll.report()?;
                    }
                    Ok(())
                })
            });
        let weak = Rc::downgrade(&scroll);
        scroll
            .native
            .borrow_mut()
            .on_event(E::ScrollEventOnDidScroll, move |event| {
                callback(|| {
                    if let Some(scroll) = weak.upgrade() {
                        scroll.did_scroll(0, event.component_i32(2).unwrap_or(0))?;
                    }
                    Ok(())
                })
            });
        let weak = Rc::downgrade(&scroll);
        scroll
            .native
            .borrow_mut()
            .on_event(E::ScrollEventOnScrollStop, move |_| {
                callback(|| {
                    if let Some(scroll) = weak.upgrade() {
                        scroll.did_scroll(0, 0)?;
                    }
                    Ok(())
                })
            });
        if let Some(owner) = scroll.owner.upgrade() {
            owner
                .native
                .borrow_mut()
                .add_child(scroll.wrapper.clone())?;
        }
        Ok(scroll)
    }

    pub(crate) fn viewport(&self, size: Size) -> Result<()> {
        let previous = self.viewport_size.get();
        if previous.width != size.width || previous.height != size.height {
            *self.selection_progress.borrow_mut() = Default::default();
            self.refresh.borrow().viewport(size)?;
        }
        if previous.width != size.width {
            self.wrapper.borrow().width(size.width)?;
            if let Some(cross) = self.cross.borrow().as_ref() {
                cross.borrow().width(size.width)?;
            }
        }
        if previous.height != size.height {
            self.wrapper.borrow().height(size.height)?;
            self.native.borrow().height(size.height)?;
            if let Some(cross) = self.cross.borrow().as_ref() {
                cross.borrow().height(size.height)?;
            }
        }
        let behavior = self.behavior.borrow();
        let inset = behavior.content_inset;
        let width = if behavior.zooms() {
            (self.size.get().width * self.zoom.get() + inset.left.0 + inset.right.0).max(size.width)
        } else {
            size.width
        };
        if self.native_width.get() != width {
            self.native.borrow().width(width)?;
            self.native_width.set(width);
        }
        self.viewport_size.set(size);
        let center = if behavior.center_content {
            (
                (size.width
                    - inset.left.0
                    - inset.right.0
                    - self.size.get().width * self.zoom.get())
                .max(0.0)
                    * 0.5,
                (size.height
                    - inset.top.0
                    - inset.bottom.0
                    - self.size.get().height * self.zoom.get())
                .max(0.0)
                    * 0.5,
            )
        } else {
            (0.0, 0.0)
        };
        drop(behavior);
        self.update_fade(None)?;
        if self.centering.replace(center) != center {
            self.content
                .borrow()
                .set_attribute(A::Translate, [center.0, center.1, 0.0].into())?;
        }
        if let Some(owner) = self.owner.upgrade()
            && !owner.flushing_batch.get()
        {
            self.update_child_culling()?;
        }
        Ok(())
    }
    pub(crate) fn size(&self, size: Size) -> Result<()> {
        let first_explicit = !self.has_explicit_size.replace(true);
        self.apply_size(size, first_explicit)
    }
    pub(crate) fn sync_inferred_size(&self) -> Result<()> {
        if self.has_explicit_size.get() {
            return Ok(());
        }
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        let frame = owner.frame.get();
        let viewport = Size::new(frame.width, frame.height);
        let children = owner.children.borrow();
        let inferred = super::motion::inferred_content_size(
            viewport,
            children
                .iter()
                .filter_map(Weak::upgrade)
                .filter(|child| !child.style.borrow().hidden)
                .map(|child| child.frame.get()),
        );
        drop(children);
        self.apply_size(inferred, false)
    }
    fn apply_size(&self, size: Size, force_dirty: bool) -> Result<()> {
        let previous = self.size.replace(size);
        let changed = previous.width != size.width || previous.height != size.height;
        if !changed && !force_dirty {
            return Ok(());
        }
        if changed {
            *self.selection_progress.borrow_mut() = Default::default();
            self.layout_pending.set(true);
        }
        if let Some(owner) = self.owner.upgrade() {
            let frame = owner.frame.get();
            self.viewport(Size::new(frame.width, frame.height))?;
        }
        self.content
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
        self.content
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedLayout)?;
        if let Some(owner) = self.owner.upgrade() {
            owner.scroll_watchers.resized(owner.id);
        }
        if changed {
            self.invalidate_composite_geometry()?;
        }
        Ok(())
    }
    /// 0-based scroll offset (matching `NshScrollHandle.scrollX/scrollY` on iOS).
    /// ArkUI `Scroll` with `Padding = content_inset` already starts at `(0, 0)` at rest.
    pub(crate) fn current_offset(&self) -> (f32, f32) {
        self.offset.get()
    }
    pub(crate) fn is_vertical_scrollable(&self) -> bool {
        let behavior = self.behavior.borrow();
        behavior.enabled && !self.blocked.get() && (!self.horizontal.get() || behavior.zooms())
    }
    pub(crate) fn content_inset(&self) -> nsh_core::EdgeInsets {
        self.behavior.borrow().content_inset
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_scroll_room(&self, horizontal: bool) -> Option<[f32; 2]> {
        let behavior = self.behavior.borrow();
        if !behavior.enabled
            || self.blocked.get()
            || (horizontal != self.horizontal.get() && !behavior.zooms())
        {
            return Some([0.0, 0.0]);
        }
        let (view, total) = self.axis_lengths(horizontal);
        let max = (total - view).max(0.);
        let raw = if horizontal {
            self.effective_native_offset().0
        } else {
            self.effective_native_offset().1
        };
        let current = raw.clamp(0.0, max);
        Some([current.max(0.0), (max - current).max(0.0)])
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_scroll_insets(&self, horizontal: bool) -> [f32; 2] {
        let inset = self.behavior.borrow().content_inset;
        if horizontal {
            [inset.left.0.max(0.0), inset.right.0.max(0.0)]
        } else {
            [inset.top.0.max(0.0), self.effective_bottom_inset().max(0.0)]
        }
    }
    fn effective_bottom_inset(&self) -> f32 {
        self.behavior.borrow().content_inset.bottom.0 + self.keyboard_bottom_inset.get()
    }
    pub(crate) fn effective_native_offset(&self) -> (f32, f32) {
        if let Some((x, y, _)) = self.zoom_offset.get() {
            return (x, y);
        }
        self.read_native_offset()
            .ok()
            .flatten()
            .unwrap_or_else(|| self.offset.get())
    }
    fn apply_padding_and_scrollbar(&self) -> Result<()> {
        let behavior = self.behavior.borrow();
        let extra = self.keyboard_bottom_inset.get();
        let native = self.native.borrow();
        native.set_attribute(
            A::Padding,
            vec![
                behavior.content_inset.top.0,
                behavior.content_inset.right.0,
                behavior.content_inset.bottom.0 + extra,
                behavior.content_inset.left.0,
            ]
            .into(),
        )?;
        let zooms = behavior.zooms();
        let (start, end) = if !zooms && self.horizontal.get() {
            (
                behavior.scrollbar_inset.left.0.max(0.0),
                behavior.scrollbar_inset.right.0.max(0.0),
            )
        } else {
            (
                behavior.scrollbar_inset.top.0.max(0.0),
                behavior.scrollbar_inset.bottom.0.max(0.0) + extra,
            )
        };
        apply_scrollbar_margin(&native, start, end)?;
        Ok(())
    }
    pub(crate) fn set_keyboard_bottom_inset(&self, inset: f32, animated: bool) -> Result<bool> {
        let inset = inset.max(0.0);
        let previous = self.keyboard_bottom_inset.get();
        if (previous - inset).abs() <= 0.5 && (inset > 0.0 || previous == 0.0) {
            return Ok(false);
        }
        self.keyboard_bottom_inset.set(inset);
        self.update_fade(None)?;
        self.apply_padding_and_scrollbar()?;
        self.layout_pending.set(true);
        self.native
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
        self.native.borrow().mark_dirty(NodeDirtyFlag::NeedLayout)?;
        self.content
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedLayout)?;
        if inset < previous {
            let current = self.effective_native_offset();
            let behavior = self.behavior.borrow();
            let top = behavior.content_inset.top.0;
            let bottom = behavior.content_inset.bottom.0 + inset;
            let left = behavior.content_inset.left.0;
            drop(behavior);
            let max_y = native_max_offset(
                self.size.get().height,
                self.zoom.get(),
                self.viewport_size.get().height,
                top,
                bottom,
            );
            if current.1 > max_y + 0.5 {
                self.command_to(
                    native_to_nsh_offset(current.0, left),
                    native_to_nsh_offset(max_y, top),
                    animated,
                )?;
            }
        }
        self.update_child_culling()?;
        Ok(true)
    }
    pub(crate) fn scroll_vertical_delta(&self, delta_y: f32, animated: bool) -> Result<()> {
        if delta_y.abs() <= 0.5 {
            return Ok(());
        }
        let current = self.effective_native_offset();
        let inset = self.behavior.borrow().content_inset;
        let nsh_x = native_to_nsh_offset(current.0, inset.left.0);
        let nsh_y = native_to_nsh_offset(current.1, inset.top.0);
        self.command_to(nsh_x, nsh_y + delta_y, animated)
    }
    /// NSH/UIKit-convention scroll offset (`-inset.lead` at rest).
    pub(crate) fn nsh_offset(&self) -> (f32, f32) {
        let (x, y) = self.offset.get();
        let inset = self.behavior.borrow().content_inset;
        (
            native_to_nsh_offset(x, inset.left.0),
            native_to_nsh_offset(y, inset.top.0),
        )
    }
    pub(crate) fn current_viewport(&self) -> (f32, f32) {
        let viewport = self.viewport_size.get();
        let inset = self.behavior.borrow().content_inset;
        (
            (viewport.width - inset.left.0 - inset.right.0).max(0.0),
            (viewport.height - inset.top.0 - inset.bottom.0).max(0.0),
        )
    }
    pub(crate) fn current_content_size(&self) -> (f32, f32) {
        let size = self.size.get();
        let zoom = self.zoom.get();
        let (vw, vh) = self.current_viewport();
        ((size.width * zoom).max(vw), (size.height * zoom).max(vh))
    }
    pub(crate) fn host_scroll_by(&self, dx: f32, dy: f32, animated: bool) -> Result<()> {
        let (x, y) = self.nsh_offset();
        self.command_to(x + dx, y + dy, animated)
    }
    pub(crate) fn can_key_scroll(&self, horizontal: bool) -> bool {
        if !self.behavior.borrow().enabled
            || self.blocked.get()
            || self.horizontal.get() != horizontal
        {
            return false;
        }
        let (vw, vh) = self.current_viewport();
        let (cw, ch) = self.current_content_size();
        if horizontal {
            cw > vw + 1.0
        } else {
            ch > vh + 1.0
        }
    }
    pub(crate) fn key_scroll(
        &self,
        key_move: nsh_core::scroll::KeyMove,
        horizontal: bool,
    ) -> Result<()> {
        use nsh_core::scroll::KeyMove;
        let (x, y) = self.nsh_offset();
        let viewport = self.viewport_size.get();
        let size = self.size.get();
        let inset = self.behavior.borrow().content_inset;
        let zoom = self.zoom.get();
        let (cur, vp, min, max) = if horizontal {
            (
                x,
                viewport.width,
                -inset.left.0,
                native_to_nsh_offset(
                    native_max_offset(
                        size.width,
                        zoom,
                        viewport.width,
                        inset.left.0,
                        inset.right.0,
                    ),
                    inset.left.0,
                ),
            )
        } else {
            let bottom = self.effective_bottom_inset();
            (
                y,
                viewport.height,
                -inset.top.0,
                native_to_nsh_offset(
                    native_max_offset(size.height, zoom, viewport.height, inset.top.0, bottom),
                    inset.top.0,
                ),
            )
        };
        let target = match key_move {
            KeyMove::Points(d) => (cur + d.0).clamp(min, max),
            KeyMove::Pages(n) => (cur
                + n * (vp - KEY_SCROLL_PAGE_OVERLAP_VP).max(KEY_SCROLL_PAGE_OVERLAP_VP))
            .clamp(min, max),
            KeyMove::Start => min,
            KeyMove::End => max,
        };
        if (target - cur).abs() > 0.5 {
            if horizontal {
                self.command_to(target, y, true)?;
            } else {
                self.command_to(x, target, true)?;
            }
        }
        if let Some(owner) = self.owner.upgrade() {
            owner.control.key_scrolled(owner.id, key_move);
        }
        Ok(())
    }
    pub(crate) fn host_stop_scrolling(&self) -> Result<()> {
        let stopped = (|| {
            let (x, y) = self
                .read_native_offset()?
                .unwrap_or_else(|| self.offset.get());
            self.to(x, y, false)?;
            self.report()
        })();
        // ArkUI can suppress OnScrollStop when an animation is aborted. Close
        // our observed phase even if stopping or reporting the native node fails.
        let settled = self.update_phases([0; 2]);
        stopped.and(settled)
    }
    pub(crate) fn suspend(&self) -> Result<()> {
        if self.phases.get() != [0; 2] {
            self.host_stop_scrolling()?;
        }
        // NSH zoom motion keeps its existing clock/lifecycle. This only stops
        // the independently running ArkUI scroll driver.
        Ok(())
    }
    pub(crate) fn mirrored(&self) -> bool {
        self.mirrored.get()
    }
    pub(crate) fn config(
        &self,
        horizontal: bool,
        indicator: bool,
        value: Option<u32>,
        pull_value: Option<u32>,
        keyboard_dismiss: nsh_core::KeyboardDismissMode,
        mirrored: bool,
    ) -> Result<()> {
        if self.horizontal.get() != horizontal {
            self.suspend()?;
        }
        self.scroll_value.set(value);
        self.pull_value.set(pull_value.filter(|_| !horizontal));
        self.horizontal.set(horizontal);
        self.indicator.set(indicator);
        self.keyboard_dismiss.set(keyboard_dismiss);
        let changed = self.mirrored.replace(horizontal && mirrored) != (horizontal && mirrored);
        self.native.borrow().set_attribute(
            A::Scale,
            [
                if horizontal && mirrored {
                    -1.0_f32
                } else {
                    1.0
                },
                1.0,
            ]
            .into(),
        )?;
        if changed && let Some(owner) = self.owner.upgrade() {
            for child in owner.children.borrow().iter().filter_map(Weak::upgrade) {
                child.restore_style()?;
            }
        }
        let native = self.native.borrow();
        native.set_i32_attribute(
            A::ScrollScrollDirection,
            i32::from(if horizontal {
                ScrollDirection::Horizontal
            } else {
                ScrollDirection::Vertical
            }),
        )?;
        native.set_i32_attribute(A::ScrollBarDisplayMode, if indicator { 1 } else { 0 })?;
        if let Some(cross) = self.cross.borrow().as_ref() {
            cross
                .borrow()
                .set_i32_attribute(A::ScrollBarDisplayMode, if indicator { 1 } else { 0 })?;
        }
        drop(native);
        self.apply_padding_and_scrollbar()?;
        self.update_fade(None)
    }
    pub(crate) fn behavior(self: &Rc<Self>, behavior: &ScrollBehavior) -> Result<()> {
        if !behavior.enabled || (self.behavior.borrow().zooms() && !behavior.zooms()) {
            // Stop both native axes while the old topology still describes
            // their offsets. Disabling the cross axis need not emit Stop.
            self.suspend()?;
        }
        let native = self.native.borrow();
        native.set_bool_attribute(
            A::ScrollEnableScrollInteraction,
            behavior.enabled && !self.blocked.get(),
        )?;
        native.set_bool_attribute(A::ScrollEnablePaging, behavior.paging && !behavior.snaps())?;
        if behavior.deceleration > 0.0 && behavior.deceleration < 1.0 {
            // ArkUI's fling projection is v/(4.2*friction); the shared rate
            // retains v*rate/(1-rate) milliseconds of travel.
            native.set_f32_attribute(
                A::ScrollFriction,
                (1000.0 * (1.0 - behavior.deceleration) / (4.2 * behavior.deceleration))
                    .clamp(0.01, 100.0),
            )?;
        } else {
            native.reset_attribute(A::ScrollFriction)?;
        }
        native.set_i32_attribute(
            A::ScrollEdgeEffect,
            if behavior.bounces && !self.refresh_enabled.get() {
                0
            } else {
                2
            },
        )?;
        native.set_attribute(
            A::Padding,
            vec![
                behavior.content_inset.top.0,
                behavior.content_inset.right.0,
                behavior.content_inset.bottom.0 + self.keyboard_bottom_inset.get(),
                behavior.content_inset.left.0,
            ]
            .into(),
        )?;
        if behavior.snaps() {
            let align = match behavior.snap_alignment {
                nsh_core::SnapAlignment::Start => 1,
                nsh_core::SnapAlignment::Center => 2,
                nsh_core::SnapAlignment::End => 3,
            };
            let mut snap = vec![N::Int(align), N::Int(1), N::Int(1)];
            if behavior.snap_interval.0 > 0.0 {
                snap.push(N::Float(behavior.snap_interval.0));
            } else {
                snap.extend(behavior.snap_offsets.iter().map(|p| N::Float(p.0)));
            }
            native.set_number_attribute(A::ScrollSnap, snap)?;
        } else {
            native.reset_attribute(A::ScrollSnap)?;
        }
        drop(native);
        *self.behavior.borrow_mut() = behavior.clone();
        self.snap_limit.set(None);
        self.configure_axes()?;
        self.configure_refresh()?;
        self.zoom_to(self.zoom.get(), None, false)?;
        self.configure_pinch()?;
        self.update_fade(None)
    }
    pub(crate) fn command_to(&self, x: f32, y: f32, animated: bool) -> Result<()> {
        self.corrections.set(self.corrections.get().wrapping_add(1));
        self.owed.set((0.0, 0.0));
        // Native ScrollOffset is 0-based (Padding shifts content by inset.lead)
        // and accepts overscroll positions. Convert NSH coords (`-lead` at rest)
        // to clamped native coords `[0, native_max]`.
        let size = self.size.get();
        let viewport = self.viewport_size.get();
        let inset = self.behavior.borrow().content_inset;
        let zoom = self.zoom.get();
        let x = nsh_to_native_offset(
            x,
            size.width,
            zoom,
            viewport.width,
            inset.left.0,
            inset.right.0,
        );
        let y = nsh_to_native_offset(
            y,
            size.height,
            zoom,
            viewport.height,
            inset.top.0,
            inset.bottom.0 + self.keyboard_bottom_inset.get(),
        );
        let animated = animated
            && self
                .owner
                .upgrade()
                .is_some_and(|owner| !owner.platform.get().reduce_motion);
        self.zoom_motion.set(None);
        let measured = self.measured_size.get();
        if self.layout_pending.get() || size.width > measured.width || size.height > measured.height
        {
            self.zoom_offset.set(Some((x, y, animated)));
        } else {
            self.zoom_offset.set(None);
        }
        // As ScrollView/UIScrollView do, let the native offset callback report
        // programmatic moves. Reporting here as well sends intermediate positions
        // back to synchronized peers before ArkUI finishes the current frame.
        self.to(x, y, animated && self.zoom_offset.get().is_none())?;

        Ok(())
    }
    pub(crate) fn flush_layout(&self) -> Result<()> {
        self.layout_pending.set(false);
        if let Some((x, y, animated)) = self.zoom_offset.take() {
            self.to(x, y, animated)?;
            self.report()?;
        }
        let (dx, dy) = self.owed.take();
        if dx != 0.0 || dy != 0.0 {
            self.pay_owed(dx, dy)?;
        }
        self.invalidate_composite_geometry()?;
        Ok(())
    }
    pub(crate) fn to(&self, x: f32, y: f32, animated: bool) -> Result<()> {
        let animated = animated
            && self
                .owner
                .upgrade()
                .is_some_and(|owner| !owner.platform.get().reduce_motion);
        let previous = self.phases.get();
        let was_applying = self.applying_offset.replace(true);
        let scale = self.owner.upgrade().map_or(1.0, |owner| owner.scale.get());
        let zooms = self.behavior.borrow().zooms();
        let apply = |native: &NativeNode, axis: usize, position: (f32, f32), horizontal: bool| {
            let component = usize::from(!horizontal);
            // Query this node's effective axis, not the merged offset: a cross
            // getter failure must not turn the main node's zero into a no-op.
            let current = if animated && self.phases.get()[axis] == 2 {
                native
                    .borrow()
                    .f32_attribute(A::ScrollOffset, component)
                    .ok()
            } else {
                None
            };
            native.borrow().set_number_slice_attribute(
                A::ScrollOffset,
                &[
                    N::Float(position.0),
                    N::Float(position.1),
                    N::Int(if animated { 250 } else { 0 }),
                ],
            )?;
            let mut phases = self.phases.get();
            phases[axis] = super::motion::command_phase(
                phases[axis],
                animated,
                current,
                if horizontal { position.0 } else { position.1 },
                scale,
            );
            self.phases.set(phases);
            Ok::<(), crate::render::node::Error>(())
        };
        let result = (|| -> Result<()> {
            if let Some(cross) = self.cross.borrow().as_ref()
                && zooms
            {
                apply(cross, 1, (x, 0.0), true)?;
            }
            apply(
                &self.native,
                0,
                (if zooms { 0.0 } else { x }, y),
                !zooms && self.horizontal.get(),
            )
        })();
        self.applying_offset.set(was_applying);
        // Native Start is synchronous. Publish after both commands, so handing
        // motion from one axis to the other cannot settle the shared value.
        // A failed second command still leaves the first command's effects.
        let phase = if was_applying {
            Ok(())
        } else {
            self.publish_phases(previous)
        };
        let visuals = self.flush_scroll_visuals();
        result.and(phase).and(visuals)
    }
    pub(crate) fn by(&self, dx: f32, dy: f32) -> Result<()> {
        self.corrections.set(self.corrections.get().wrapping_add(1));
        if let Some(mut motion) = self.zoom_motion.get() {
            motion.from.offset.0 += dx;
            motion.from.offset.1 += dy;
            motion.to.offset.0 += dx;
            motion.to.offset.1 += dy;
            self.zoom_motion.set(Some(motion));
            let current = self
                .zoom_offset
                .get()
                .map_or_else(|| self.offset.get(), |(x, y, _)| (x, y));
            return self.apply_zoom(ZoomFrame {
                scale: self.zoom.get(),
                offset: (current.0 + dx, current.1 + dy),
            });
        }
        if let Some((zx, zy, animated)) = self.zoom_offset.get() {
            self.zoom_offset.set(Some((zx + dx, zy + dy, animated)));
            self.to(zx + dx, zy + dy, false)?;
            return self.report();
        }
        let (ox, oy) = self.owed.take();
        self.pay_owed(dx + ox, dy + oy)
    }
    fn pay_owed(&self, dx: f32, dy: f32) -> Result<()> {
        let before = self.offset.get();
        let zooms = self.behavior.borrow().zooms();
        if zooms {
            if dx != 0.0
                && let Some(cross) = self.cross.borrow().as_ref()
            {
                cross
                    .borrow()
                    .set_attribute(A::ScrollBy, [dx, 0.0].into())?;
            }
            if dy != 0.0 {
                self.native
                    .borrow()
                    .set_attribute(A::ScrollBy, [0.0, dy].into())?;
            }
        } else {
            self.native
                .borrow()
                .set_attribute(A::ScrollBy, [dx, dy].into())?;
        }
        let size = self.size.get();
        let measured = self.measured_size.get();
        let mut read_after = None;
        if (self.layout_pending.get()
            || size.width > measured.width
            || size.height > measured.height)
            && let Some(after) = self.read_native_offset()?
        {
            read_after = Some(after);
            let rem_x = before.0 + dx - after.0;
            let rem_y = before.1 + dy - after.1;
            self.owed.set((
                if rem_x.abs() > 0.5 { rem_x } else { 0.0 },
                if rem_y.abs() > 0.5 { rem_y } else { 0.0 },
            ));
        }
        self.report()?;
        self.flush_scroll_visuals_with(read_after.or(Some(self.offset.get())))?;
        Ok(())
    }
    pub(crate) fn update_child_culling(&self) -> Result<()> {
        self.update_child_culling_with(None)
    }
    fn update_child_culling_with(&self, known_offset: Option<(f32, f32)>) -> Result<()> {
        let clear_all = |culled: &RefCell<Vec<Weak<Node>>>| -> Result<()> {
            let prev = std::mem::take(&mut *culled.borrow_mut());
            for node in prev.into_iter().filter_map(|w| w.upgrade()) {
                if node.active.get() {
                    node.set_culled_by_scroll(false)?;
                }
            }
            Ok(())
        };
        let Some(owner) = self.owner.upgrade() else {
            return clear_all(&self.culled_nodes);
        };
        let viewport = self.viewport_size.get();
        if viewport.width <= 0.0
            || viewport.height <= 0.0
            || self.mirrored.get()
            || !owner.active.get()
            || !owner.ancestors_allow_scroll_cull()
        {
            return clear_all(&self.culled_nodes);
        }
        let offset = match known_offset {
            Some(offset) => offset,
            None => self
                .read_native_offset()?
                .unwrap_or_else(|| self.offset.get()),
        };
        self.offset.set(offset);
        let center = self.centering.get();
        let zoom = self.zoom.get().max(0.01);
        let inset = self.behavior.borrow().content_inset;
        let margin = 256.0_f32;
        let vx0 = (offset.0 - center.0 - inset.left.0) / zoom - margin;
        let vy0 = (offset.1 - center.1 - inset.top.0) / zoom - margin;
        let vx1 = (offset.0 - center.0 + viewport.width + inset.right.0) / zoom + margin;
        let vy1 = (offset.1 - center.1
            + viewport.height
            + inset.bottom.0
            + self.keyboard_bottom_inset.get())
            / zoom
            + margin;

        // Single-pass bottom-up traversal: every node is visited at most once,
        // preserving exact equivalence with nested outside + can_cull_subtree walks.
        fn visit(
            node: &Rc<Node>,
            window: (f32, f32, f32, f32),
            depth: u8,
            emit: bool,
            need_subtree_cull: bool,
            out: &mut Vec<Rc<Node>>,
        ) -> bool {
            if !emit && !need_subtree_cull {
                return true;
            }
            if node.style.borrow().hidden {
                return !need_subtree_cull || node.can_cull_subtree_inner();
            }
            let (vx0, vy0, vx1, vy1) = window;
            let outside = if emit {
                let (x0, y0, x1, y1) = node.scroll_ink_bounds();
                x1 < vx0 || x0 > vx1 || y1 < vy0 || y0 > vy1
            } else {
                false
            };
            let self_subtree_ok = if need_subtree_cull || outside {
                node.self_allows_scroll_cull()
            } else {
                true
            };
            let self_can_try_cull =
                outside && self_subtree_ok && node.self_transform_allows_scroll_cull();
            let child_need_subtree = (need_subtree_cull && self_subtree_ok) || self_can_try_cull;
            let child_emit = emit && depth < 6 && node.allows_scroll_group_walk();
            if !child_emit && !child_need_subtree {
                return self_subtree_ok;
            }
            let out_start = out.len();
            let f = node.frame.get();
            let child_window = (vx0 - f.x, vy0 - f.y, vx1 - f.x, vy1 - f.y);
            let mut children_cullable = true;
            for child in node.children.borrow().iter().filter_map(Weak::upgrade) {
                if !child_emit && !children_cullable {
                    break;
                }
                let ok = visit(
                    &child,
                    child_window,
                    depth + 1,
                    child_emit,
                    child_need_subtree && children_cullable,
                    out,
                );
                children_cullable &= ok;
            }
            let subtree_cullable = self_subtree_ok && children_cullable;
            if self_can_try_cull && subtree_cullable {
                out.truncate(out_start);
                out.push(node.clone());
            }
            subtree_cullable
        }

        let mut next = Vec::new();
        for child in owner.children.borrow().iter().filter_map(Weak::upgrade) {
            visit(&child, (vx0, vy0, vx1, vy1), 0, true, false, &mut next);
        }
        let mut outside = rustc_hash::FxHashSet::default();
        for node in &next {
            outside.insert(Rc::as_ptr(node));
            node.set_culled_by_scroll(true)?;
        }
        let prev = std::mem::take(&mut *self.culled_nodes.borrow_mut());
        for old in prev.into_iter().filter_map(|w| w.upgrade()) {
            if old.active.get() && !outside.contains(&Rc::as_ptr(&old)) {
                old.set_culled_by_scroll(false)?;
            }
        }
        *self.culled_nodes.borrow_mut() = next.into_iter().map(|n| Rc::downgrade(&n)).collect();
        Ok(())
    }
    fn flush_scroll_visuals(&self) -> Result<()> {
        self.flush_scroll_visuals_with(None)
    }
    // Native scroll positions include the leading padding and start at zero.
    fn axis_lengths(&self, horizontal: bool) -> (f32, f32) {
        let inset = self.content_inset();
        let size = self.size.get();
        let viewport = self.viewport_size.get();
        let (length, view_len, lead, trail) = if horizontal {
            (size.width, viewport.width, inset.left.0, inset.right.0)
        } else {
            (
                size.height,
                viewport.height,
                inset.top.0,
                self.effective_bottom_inset(),
            )
        };
        (view_len, length * self.zoom.get() + lead + trail)
    }

    fn update_fade(&self, known_offset: Option<(f32, f32)>) -> Result<()> {
        let fade = self.behavior.borrow().fading_edge;
        if fade.is_none() && self.fade.borrow().is_none() {
            return Ok(());
        }
        let horizontal = self.horizontal.get();
        let (view, total) = self.axis_lengths(horizontal);
        let pos = known_offset.unwrap_or_else(|| self.effective_native_offset());
        let offset = if horizontal { pos.0 } else { pos.1 };
        let Some(edges) =
            super::motion::visible_fades(fade, view, total, offset, self.mirrored.get())
        else {
            if let Some(layer) = self.fade.borrow().as_ref() {
                layer.update(&self.wrapper, None)?;
            }
            return Ok(());
        };
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        let scale = owner.scale.get();
        let viewport = self.viewport_size.get();
        let mask = super::fade::Mask {
            size: [
                (viewport.width * scale).round() as i32,
                (viewport.height * scale).round() as i32,
            ],
            horizontal,
            edges,
            scale,
        };
        let mut layer = self.fade.borrow_mut();
        let layer = match layer.as_ref() {
            Some(layer) => layer,
            None => layer.insert(super::fade::Fade::new(&self.wrapper)?),
        };
        layer.update(&self.wrapper, Some(mask))
    }
    fn flush_scroll_visuals_with(&self, known_offset: Option<(f32, f32)>) -> Result<()> {
        self.update_fade(known_offset)?;
        self.update_child_culling_with(known_offset)?;
        if let Some(owner) = self.owner.upgrade() {
            // ArkUI exports the scrolled pixels; NativeImage's buffer listener
            // wakes their shader consumer. The clipped viewport's composite
            // settings do not change with its offset. Scene coordinates change
            // only when this Scroll itself participates in an active Scene root.
            owner.shaders.invalidate_visibility();
            if owner.scene_active() {
                owner.invalidate_scene();
            }
            // Keep layout's final coordinates and any scroll-bound animation
            // updates in this native turn, before ArkUI submits its frame.
            if !owner.flushing_batch.get() {
                owner.flush_arkui()?;
            }
        }
        Ok(())
    }
    fn invalidate_composite_geometry(&self) -> Result<()> {
        if let Some(owner) = self.owner.upgrade() {
            owner.invalidate_composites();
            if !owner.flushing_batch.get() {
                owner.flush_arkui()?;
            }
        }
        Ok(())
    }
    fn read_native_offset(&self) -> Result<Option<(f32, f32)>> {
        // Read without allocating; an offset ArkUI does not report is none.
        let Ok(mut offset) = self.native.borrow().f32_pair_attribute(A::ScrollOffset) else {
            return Ok(None);
        };
        if self.behavior.borrow().zooms()
            && let Some(cross) = self.cross.borrow().as_ref()
            && let Ok(x) = cross.borrow().f32_attribute(A::ScrollOffset, 0)
        {
            offset.0 = x;
        }
        Ok(Some(offset))
    }
    fn queue_report(&self) -> Result<()> {
        // Keep native bindings and phase payloads current; only the engine
        // notification waits until the current native UI update has finished.
        if let Some(offset) = self.read_native_offset()? {
            self.offset.set(offset);
            self.pin_sticky()?;
            let inset = self.behavior.borrow().content_inset;
            let nsh = (
                native_to_nsh_offset(offset.0, inset.left.0),
                native_to_nsh_offset(offset.1, inset.top.0),
            );
            if let Some(owner) = self.owner.upgrade() {
                owner.shaders.invalidate_visibility();
                if owner.scene_active() {
                    owner.invalidate_scene();
                }
                if let Some(value) = self.scroll_value.get() {
                    owner
                        .animator
                        .set(value, if self.horizontal.get() { nsh.0 } else { nsh.1 })?;
                }
                if !self.horizontal.get() && !self.refresh.borrow().is_mounted() {
                    self.pulled((-offset.1).max(0.0))?;
                }
            }
        }
        if !self.report_pending.replace(true)
            && let Some(owner) = self.owner.upgrade()
        {
            let mut pending = owner.scroll_reports.borrow_mut();
            let wake = pending.is_empty();
            pending.push(self.owner.clone());
            drop(pending);
            if !wake {
                return Ok(());
            }
            // OnDidScroll runs within the window's frame. Leave that native
            // update before reading offsets: it can advance several inertia
            // steps, and publishing each one feeds synchronized peers back into
            // one another. No second frame request is needed to settle the turn.
            if let Some(route) = owner.dispatcher.upgrade() {
                route.send(crate::app::runtime::Message::ScrollReports);
            }
        }
        Ok(())
    }
    pub(crate) fn flush_report(&self) -> Result<()> {
        if !self.report_pending.replace(false) {
            return Ok(());
        }
        self.report()
    }
    fn report(&self) -> Result<()> {
        self.report_pending.set(false);
        let Some(offset) = self.read_native_offset()? else {
            return Ok(());
        };
        self.offset.set(offset);
        let native_reported = if let Some((x, y, false)) = self.zoom_offset.get() {
            (x, y)
        } else {
            let (ox, oy) = self.owed.get();
            (offset.0 + ox, offset.1 + oy)
        };
        let inset = self.behavior.borrow().content_inset;
        let reported = (
            native_to_nsh_offset(native_reported.0, inset.left.0),
            native_to_nsh_offset(native_reported.1, inset.top.0),
        );
        self.pin_sticky()?;
        // UIKit/Android report a position change once. ArkUI also reports
        // programmatic moves later in OnDidScroll and again in OnScrollStop;
        // replaying those offsets makes synchronized scroll views feed back.
        if !self
            .reported
            .update(reported, self.zoom.get(), self.corrections.get())
        {
            return Ok(());
        }

        if let Some(owner) = self.owner.upgrade() {
            owner.shaders.invalidate_visibility();
            if owner.scene_active() {
                owner.invalidate_scene();
            }
            let selection = owner
                .selected_text
                .borrow()
                .as_ref()
                .and_then(Weak::upgrade);
            if let Some(selection) = selection {
                selection.selection_refresh()?;
            }
            if let Some(focused) = owner.key_focus.borrow().upgrade()
                && let Some(input) = focused.input.borrow().as_ref()
                && input.is_ime_cursor_sink()
            {
                let mut ancestor = focused.parent_node.borrow().upgrade();
                while let Some(node) = ancestor {
                    if node.id == owner.id {
                        input.frame_moved();
                        break;
                    }
                    ancestor = node.parent_node.borrow().upgrade();
                }
            }
            owner.control.scroll(
                owner.id,
                Point::new(Points(reported.0), Points(reported.1)),
                self.corrections.get(),
            );
            if let Some(value) = self.scroll_value.get() {
                owner.animator.set(
                    value,
                    if self.horizontal.get() {
                        reported.0
                    } else {
                        reported.1
                    },
                )?;
            }
            if !self.horizontal.get() && !self.refresh.borrow().is_mounted() {
                self.pulled((-native_reported.1).max(0.0))?;
            }
            owner.scroll_watchers.scrolled(owner.id);
        }
        Ok(())
    }
    fn pulled(&self, distance: f32) -> Result<()> {
        let pull = distance.max(0.0);
        if self.pull.replace(pull) != pull
            && let Some(value) = self.pull_value.get()
            && let Some(owner) = self.owner.upgrade()
        {
            owner.animator.set(value, pull)?;
        }
        Ok(())
    }
    pub(crate) fn dispose(&self) -> Result<()> {
        self.phases.set([0; 2]);
        self.zoom_motion.set(None);
        let _ = self.content.borrow_mut().off_event(E::OnAxis);
        use ohos_arkui_binding::component::attribute::ArkUIGesture;
        if let Some(gesture) = self.pinch.borrow_mut().take()
            && self.wrapper.borrow().is_owned()
        {
            self.wrapper.borrow().remove_gesture(&gesture)?;
        }
        self.dispose_refresh()
    }
    fn dispose_refresh(&self) -> Result<()> {
        self.refresh_enabled.set(false);
        self.refreshing.set(false);
        // A failed reparent can leave an optional owner outside the mounted
        // tree. Restore its body before the normal owner-tree disposal.
        let detached = self
            .cross
            .borrow()
            .as_ref()
            .map(|cross| -> Result<_> {
                Ok(cross.borrow().is_owned() && cross.borrow().parent()?.is_none())
            })
            .transpose()?
            .unwrap_or(false);
        if detached {
            let is_body = self
                .cross
                .borrow()
                .as_ref()
                .is_some_and(|cross| Rc::ptr_eq(&self.body(), cross));
            if is_body {
                let cross = self.cross.borrow();
                self.refresh.borrow().wrap(
                    &self.wrapper,
                    &self.native,
                    cross.as_ref().expect("cross-scroll owner"),
                )?;
            } else {
                let cross = self.cross.borrow_mut().take().expect("cross-scroll owner");
                let disposed = cross.borrow_mut().dispose();
                if let Err(error) = disposed {
                    *self.cross.borrow_mut() = Some(cross);
                    return Err(error.into());
                }
            }
        }
        self.refresh
            .borrow_mut()
            .close(&self.wrapper, &self.body())?;
        Ok(())
    }
    pub(crate) fn scale(&self) -> f32 {
        self.zoom.get()
    }
    pub(crate) fn selection_scroll(&self, point: (f32, f32), elapsed: f64) -> Result<bool> {
        let behavior = self.behavior.borrow();
        if !behavior.enabled {
            return Ok(false);
        }
        let size = self.size.get();
        let viewport = self.viewport_size.get();
        let old = self.offset.get();
        let zoom = self.zoom.get();
        let horizontal = behavior.zooms() || self.horizontal.get();
        let vertical = behavior.zooms() || !self.horizontal.get();
        let inset = behavior.content_inset;
        let maximum = (
            native_max_offset(
                size.width,
                zoom,
                viewport.width,
                inset.left.0,
                inset.right.0,
            ),
            native_max_offset(
                size.height,
                zoom,
                viewport.height,
                inset.top.0,
                inset.bottom.0,
            ),
        );
        let axis = |position, extent, current, maximum, enabled| {
            if enabled {
                crate::text::selection::scroll::offset(
                    current,
                    maximum,
                    crate::text::selection::scroll::velocity(position, extent),
                    elapsed,
                )
            } else {
                current
            }
        };
        let target = (
            axis(point.0, viewport.width, old.0, maximum.0, horizontal),
            axis(point.1, viewport.height, old.1, maximum.1, vertical),
        );
        drop(behavior);
        if target == old {
            *self.selection_progress.borrow_mut() = Default::default();
            return Ok(false);
        }
        if !self.selection_progress.borrow_mut().advance(old, target) {
            return Ok(false);
        }
        self.to(target.0, target.1, false)?;
        self.report()?;
        Ok(true)
    }
    pub(crate) fn centering(&self) -> (f32, f32) {
        self.centering.get()
    }
    pub(crate) fn keyboard_taps(&self) -> nsh_core::KeyboardTaps {
        self.behavior.borrow().keyboard_taps
    }
    pub(crate) fn refreshing(self: &Rc<Self>, value: bool) -> Result<()> {
        self.refreshing.set(value);
        self.configure_refresh()
    }
    pub(crate) fn refreshable(self: &Rc<Self>, enabled: bool) -> Result<()> {
        self.refresh_enabled.set(enabled);
        self.configure_refresh()
    }
    fn configure_refresh(self: &Rc<Self>) -> Result<()> {
        let enabled = self.refresh_enabled.get();
        if enabled {
            self.native
                .borrow()
                .set_attribute(A::ScrollNestedScroll, vec![1_i32, 1].into())?;
        } else {
            self.native
                .borrow()
                .reset_attribute(A::ScrollNestedScroll)?;
        }
        self.native.borrow().set_i32_attribute(
            A::ScrollEdgeEffect,
            if self.behavior.borrow().bounces && !enabled {
                0
            } else {
                2
            },
        )?;
        let body = self.body();
        let behavior = self.behavior.borrow();
        let own_indicator = behavior.refresh_indicator.map(|p| p.0);
        let threshold = behavior.refresh_threshold().0;
        drop(behavior);
        let weak = Rc::downgrade(self);
        let offset_weak = Rc::downgrade(self);
        self.refresh.borrow_mut().update(
            &self.wrapper,
            &body,
            super::refresh::Config {
                enabled,
                refreshing: self.refreshing.get(),
                viewport: self.viewport_size.get(),
                own_indicator,
                threshold,
            },
            move |_| {
                if let Some(scroll) = weak.upgrade()
                    && scroll.refresh_enabled.get()
                    && let Some(owner) = scroll.owner.upgrade()
                {
                    owner.emit(EventKind::Refresh, EventPayload::None);
                }
            },
            move |event| {
                callback(|| {
                    if let Some(scroll) = offset_weak.upgrade() {
                        let offset = event
                            .f32_value(0)
                            .or_else(|| event.component_f32(0))
                            .unwrap_or(0.0);
                        scroll.pulled(offset)?;
                    }
                    Ok(())
                });
            },
        )
    }
    fn body(&self) -> NativeNode {
        self.cross
            .borrow()
            .as_ref()
            .filter(|cross| {
                cross
                    .borrow()
                    .children()
                    .iter()
                    .any(|child| Rc::ptr_eq(child, &self.native))
            })
            .cloned()
            .unwrap_or_else(|| self.native.clone())
    }
    pub(crate) fn block(&self, blocked: bool) -> Result<()> {
        *self.selection_progress.borrow_mut() = Default::default();
        self.blocked.set(blocked);
        if let Some(cross) = self.cross.borrow().as_ref() {
            cross.borrow().set_bool_attribute(
                A::ScrollEnableScrollInteraction,
                !blocked && self.behavior.borrow().enabled,
            )?;
        }
        self.native.borrow().set_bool_attribute(
            A::ScrollEnableScrollInteraction,
            !blocked && self.behavior.borrow().enabled,
        )?;
        Ok(())
    }
    pub(crate) fn sticky(&self, cells: Vec<(nsh_core::StickyCell, Weak<Node>)>) -> Result<()> {
        for (_, node) in self.sticky.borrow().iter() {
            if let Some(node) = node.upgrade() {
                node.set_sticky_rank(None)?;
                node.pin(0.0, 0.0)?;
            }
        }
        for (index, (_, node)) in cells.iter().enumerate() {
            if let Some(node) = node.upgrade() {
                node.set_sticky_rank(Some(index))?;
            }
        }
        let animated = cells.iter().any(|(c, _)| c.offset.is_some());
        *self.sticky.borrow_mut() = cells;
        if let Some(owner) = self.owner.upgrade() {
            owner.animator.set_sticky(&owner, animated);
        }
        self.pin_sticky()
    }
    pub(crate) fn pin_sticky(&self) -> Result<()> {
        let horizontal = self.horizontal.get();
        let offset = self.nsh_offset();
        let owner = self.owner.upgrade();
        for (cell, node) in self.sticky.borrow().iter() {
            if let Some(node) = node.upgrade() {
                let extra = cell
                    .offset
                    .and_then(|id| owner.as_ref().map(|o| o.animator.value(id)))
                    .unwrap_or(0.0);
                let shift = cell.shift(
                    Point::new(Points(offset.0), Points(offset.1)),
                    horizontal,
                    Points(extra),
                );
                node.pin(shift.x.0, shift.y.0)?;
            }
        }
        Ok(())
    }
    pub(crate) fn zoom_to(
        &self,
        scale: f32,
        center: Option<(f32, f32)>,
        animated: bool,
    ) -> Result<()> {
        let behavior = self.behavior.borrow();
        let scale = scale.clamp(behavior.min_zoom, behavior.max_zoom.max(behavior.min_zoom));
        let inset = behavior.content_inset;
        let center_content = behavior.center_content;
        drop(behavior);
        let old = self.zoom.get();
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        let viewport = owner.frame.get();
        let offset = self.nsh_offset();
        let cur_centering = self.centering.get();
        let (x, y) = center.unwrap_or((
            (offset.0 + viewport.width * 0.5 - cur_centering.0) / old,
            (offset.1 + viewport.height * 0.5 - cur_centering.1) / old,
        ));
        let size = self.size.get();
        let next_centering = if center_content {
            (
                (viewport.width - inset.left.0 - inset.right.0 - size.width * scale).max(0.0) * 0.5,
                (viewport.height - inset.top.0 - inset.bottom.0 - size.height * scale).max(0.0)
                    * 0.5,
            )
        } else {
            (0.0, 0.0)
        };
        let to = ZoomFrame {
            scale,
            offset: (
                focal_native_offset(
                    x,
                    viewport.width * 0.5,
                    scale,
                    size.width,
                    viewport.width,
                    inset.left.0,
                    inset.right.0,
                    next_centering.0,
                ),
                focal_native_offset(
                    y,
                    viewport.height * 0.5,
                    scale,
                    size.height,
                    viewport.height,
                    inset.top.0,
                    inset.bottom.0 + self.keyboard_bottom_inset.get(),
                    next_centering.1,
                ),
            ),
        };
        self.animate_zoom(to, animated)
    }
    fn animate_zoom(&self, to: ZoomFrame, animated: bool) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        self.zoom_motion.set(None);
        let offset = self.offset.get();
        if to.scale == self.zoom.get()
            && (to.offset.0 - offset.0).abs() < 0.001
            && (to.offset.1 - offset.1).abs() < 0.001
        {
            return Ok(());
        }
        if animated && !owner.platform.get().reduce_motion {
            self.zoom_motion.set(Some(ZoomMotion {
                from: ZoomFrame {
                    scale: self.zoom.get(),
                    offset: self.offset.get(),
                },
                to,
                start: None,
            }));
            owner.animator.track_scroll(&owner);
            Ok(())
        } else {
            self.apply_zoom(to)
        }
    }
    pub(crate) fn tick(&self, now: f64) -> Result<bool> {
        if self.phases.get() != [0; 2]
            && self
                .owner
                .upgrade()
                .is_none_or(|owner| !owner.paint_visible())
        {
            self.suspend()?;
        }
        let Some(mut motion) = self.zoom_motion.get() else {
            return Ok(self.phases.get() != [0; 2]);
        };
        let (frame, running) = if self
            .owner
            .upgrade()
            .is_none_or(|owner| owner.platform.get().reduce_motion)
        {
            (motion.to, false)
        } else {
            motion.sample(now)
        };
        // Anchor and advance in the native frame clock's domain. Input can
        // arrive between VSync callbacks, whose timestamps include delivery lag.
        self.zoom_motion.set(running.then_some(motion));
        self.apply_zoom(frame)?;
        Ok(running || self.phases.get() != [0; 2])
    }
    fn apply_zoom(&self, frame: ZoomFrame) -> Result<()> {
        let Some(owner) = self.owner.upgrade() else {
            return Ok(());
        };
        let old = self.zoom.replace(frame.scale);
        if old == frame.scale {
            self.owed.set((0.0, 0.0));
            let size = self.size.get();
            let measured = self.measured_size.get();
            if self.layout_pending.get()
                || size.width > measured.width
                || size.height > measured.height
            {
                self.zoom_offset
                    .set(Some((frame.offset.0, frame.offset.1, false)));
            } else {
                self.zoom_offset.set(None);
            }
            self.to(frame.offset.0, frame.offset.1, false)?;
            self.report()?;
            return Ok(());
        }
        self.zoom_offset
            .set(Some((frame.offset.0, frame.offset.1, false)));
        // Native writes may report scrolling synchronously. Publish the scale
        // first, as didZoom does upstream, so every offset carries this scale.
        owner.control.zoom(owner.id, frame.scale);
        let content = self.content.borrow();
        content.set_attribute(A::Scale, vec![frame.scale, frame.scale].into())?;
        content.mark_dirty(NodeDirtyFlag::NeedMeasure)?;
        drop(content);
        let viewport = owner.frame.get();
        self.viewport(Size::new(viewport.width, viewport.height))?;
        // A scale-only final sample need not cause another native offset or
        // layout callback. Pair it with a report before the animation stops.
        self.report()
    }
    fn configure_axes(self: &Rc<Self>) -> Result<()> {
        use ohos_arkui_binding::component::attribute::ArkUIEvent;
        let zooms = self.behavior.borrow().zooms();
        if zooms && self.cross.borrow().is_none() {
            let cross = Scroll::new()?.into_node();
            let mounted = (|| -> Result<()> {
                cross
                    .borrow()
                    .set_length_metric_unit(LengthMetricUnit::Vp)?;
                cross.borrow().set_i32_attribute(A::Alignment, 0)?;
                cross.borrow().set_bool_attribute(A::FocusOnTouch, false)?;
                let size = self.viewport_size.get();
                cross.borrow().width(size.width)?;
                cross.borrow().height(size.height)?;
                let weak = Rc::downgrade(self);
                cross
                    .borrow_mut()
                    .on_event(E::ScrollEventOnScrollStart, move |_| {
                        if let Some(scroll) = weak.upgrade() {
                            scroll.command_started(1);
                        }
                    });
                let weak = Rc::downgrade(self);
                cross
                    .borrow_mut()
                    .on_event(E::ScrollEventOnDidScroll, move |event| {
                        callback(|| {
                            if let Some(scroll) = weak.upgrade()
                                && scroll.behavior.borrow().zooms()
                            {
                                scroll.did_scroll(1, event.component_i32(2).unwrap_or(0))?;
                            }
                            Ok(())
                        });
                    });
                let weak = Rc::downgrade(self);
                cross
                    .borrow_mut()
                    .on_event(E::ScrollEventOnScrollStop, move |_| {
                        callback(|| {
                            if let Some(scroll) = weak.upgrade()
                                && scroll.behavior.borrow().zooms()
                            {
                                scroll.did_scroll(1, 0)?;
                            }
                            Ok(())
                        });
                    });
                self.refresh
                    .borrow()
                    .wrap(&self.wrapper, &self.native, &cross)
            })();
            if let Err(error) = mounted {
                // Publish only a successful topology. If rollback or native
                // disposal also fails, retain the candidate for cleanup/retry;
                // body() still selects the node that actually contains Scroll.
                let has_body = !cross.borrow().children().is_empty();
                if has_body {
                    *self.cross.borrow_mut() = Some(cross);
                } else {
                    let cleanup = cross.borrow_mut().dispose();
                    if let Err(cleanup) = cleanup {
                        log::warn!("OHOS cross-scroll cleanup failed: {cleanup}");
                        *self.cross.borrow_mut() = Some(cross);
                    }
                }
                return Err(error);
            }
            *self.cross.borrow_mut() = Some(cross);
        }
        if let Some(cross) = self.cross.borrow().as_ref() {
            self.refresh
                .borrow()
                .wrap(&self.wrapper, &self.native, cross)?;
            cross.borrow().set_i32_attribute(
                A::ScrollBarDisplayMode,
                if self.indicator.get() { 1 } else { 0 },
            )?;
            cross.borrow().set_i32_attribute(
                A::ScrollScrollDirection,
                i32::from(if zooms {
                    ScrollDirection::Horizontal
                } else {
                    ScrollDirection::None
                }),
            )?;
            cross.borrow().set_bool_attribute(
                A::ScrollEnableScrollInteraction,
                !self.blocked.get() && self.behavior.borrow().enabled,
            )?;
            let inset = self.behavior.borrow().scrollbar_inset;
            apply_scrollbar_margin(
                &cross.borrow(),
                inset.left.0.max(0.0),
                inset.right.0.max(0.0),
            )?;
        }
        let behavior = self.behavior.borrow();
        let (start, end) = if !zooms && self.horizontal.get() {
            (
                behavior.scrollbar_inset.left.0.max(0.0),
                behavior.scrollbar_inset.right.0.max(0.0),
            )
        } else {
            (
                behavior.scrollbar_inset.top.0.max(0.0),
                behavior.scrollbar_inset.bottom.0.max(0.0) + self.keyboard_bottom_inset.get(),
            )
        };
        apply_scrollbar_margin(&self.native.borrow(), start, end)?;
        self.native.borrow().set_i32_attribute(
            A::ScrollScrollDirection,
            i32::from(if !zooms && self.horizontal.get() {
                ScrollDirection::Horizontal
            } else {
                ScrollDirection::Vertical
            }),
        )?;
        if let Some(owner) = self.owner.upgrade() {
            let frame = owner.frame.get();
            self.viewport(Size::new(frame.width, frame.height))?;
        }
        Ok(())
    }
    fn configure_pinch(self: &Rc<Self>) -> Result<()> {
        use ohos_arkui_binding::{
            component::attribute::ArkUIGesture,
            gesture::{gesture_data::GestureData, inner_gesture::Gesture},
            types::gesture_event::GestureEventAction as G,
        };
        let wants = self.behavior.borrow().pinch
            && self.behavior.borrow().enabled
            && self.behavior.borrow().zooms();
        if self.pinch.borrow().is_some() == wants {
            return Ok(());
        }
        if let Some(gesture) = self.pinch.borrow_mut().take() {
            self.wrapper.borrow().remove_gesture(&gesture)?;
        }
        if wants {
            // Pass 0.0 to use ArkUI's built-in system default pinch threshold.
            let gesture = Gesture::create_pinch_gesture(2, 0.0)?;
            let weak = Rc::downgrade(self);
            gesture.on_gesture(G::Accept | G::Update | G::End | G::Cancel, move |event| {
                callback(|| {
                    if let Some(scroll) = weak.upgrade()
                        && let GestureData::Pinch(pinch) = event.event_action_data
                    {
                        if scroll.blocked.get() {
                            return Ok(());
                        }
                        let Some(owner) = scroll.owner.upgrade() else {
                            return Ok(());
                        };
                        // Gesture centers remain physical pixels even when node input uses vp.
                        let (center_x, center_y) = (
                            pinch.center_x / owner.scale.get(),
                            pinch.center_y / owner.scale.get(),
                        );
                        if event.event_action_type == G::Accept {
                            scroll.zoom_motion.set(None);
                            scroll.zoom_start.set(scroll.zoom.get());
                            let offset = scroll.nsh_offset();
                            let center = scroll.centering.get();
                            scroll.pinch_focal.set((
                                (offset.0 + center_x - center.0) / scroll.zoom.get(),
                                (offset.1 + center_y - center.1) / scroll.zoom.get(),
                            ));
                        }
                        if matches!(event.event_action_type, G::End | G::Cancel) {
                            let behavior = scroll.behavior.borrow();
                            let scale = scroll
                                .zoom
                                .get()
                                .clamp(behavior.min_zoom, behavior.max_zoom.max(behavior.min_zoom));
                            let inset = behavior.content_inset;
                            let center_content = behavior.center_content;
                            drop(behavior);
                            if scale == scroll.zoom.get() {
                                return Ok(());
                            }
                            let focal = scroll.pinch_focal.get();
                            let position = scroll.pinch_position.get();
                            let viewport = owner.frame.get();
                            let size = scroll.size.get();
                            let next_centering = if center_content {
                                (
                                    (viewport.width
                                        - inset.left.0
                                        - inset.right.0
                                        - size.width * scale)
                                        .max(0.0)
                                        * 0.5,
                                    (viewport.height
                                        - inset.top.0
                                        - inset.bottom.0
                                        - size.height * scale)
                                        .max(0.0)
                                        * 0.5,
                                )
                            } else {
                                (0.0, 0.0)
                            };
                            scroll.animate_zoom(
                                ZoomFrame {
                                    scale,
                                    offset: (
                                        focal_native_offset(
                                            focal.0,
                                            position.0,
                                            scale,
                                            size.width,
                                            viewport.width,
                                            inset.left.0,
                                            inset.right.0,
                                            next_centering.0,
                                        ),
                                        focal_native_offset(
                                            focal.1,
                                            position.1,
                                            scale,
                                            size.height,
                                            viewport.height,
                                            inset.top.0,
                                            inset.bottom.0 + scroll.keyboard_bottom_inset.get(),
                                            next_centering.1,
                                        ),
                                    ),
                                },
                                true,
                            )?;
                        } else {
                            scroll.pinch_position.set((center_x, center_y));
                            let behavior = scroll.behavior.borrow();
                            let scale = resisted_scale(
                                scroll.zoom_start.get() * pinch.scale,
                                behavior.min_zoom,
                                behavior.max_zoom.max(behavior.min_zoom),
                                behavior.bounces_zoom,
                            );
                            let inset = behavior.content_inset;
                            let center_content = behavior.center_content;
                            drop(behavior);
                            let size = scroll.size.get();
                            let viewport = owner.frame.get();
                            let focal = scroll.pinch_focal.get();
                            let next_centering = if center_content {
                                (
                                    (viewport.width
                                        - inset.left.0
                                        - inset.right.0
                                        - size.width * scale)
                                        .max(0.0)
                                        * 0.5,
                                    (viewport.height
                                        - inset.top.0
                                        - inset.bottom.0
                                        - size.height * scale)
                                        .max(0.0)
                                        * 0.5,
                                )
                            } else {
                                (0.0, 0.0)
                            };
                            scroll.apply_zoom(ZoomFrame {
                                scale,
                                offset: (
                                    focal_native_offset(
                                        focal.0,
                                        center_x,
                                        scale,
                                        size.width,
                                        viewport.width,
                                        inset.left.0,
                                        inset.right.0,
                                        next_centering.0,
                                    ),
                                    focal_native_offset(
                                        focal.1,
                                        center_y,
                                        scale,
                                        size.height,
                                        viewport.height,
                                        inset.top.0,
                                        inset.bottom.0,
                                        next_centering.1,
                                    ),
                                ),
                            })?;
                        }
                    }
                    Ok(())
                });
            })?;
            self.wrapper
                .borrow()
                .add_gesture_ref(&gesture, None, None)?;
            *self.pinch.borrow_mut() = Some(gesture);
        }
        Ok(())
    }
    fn command_started(&self, axis: usize) {
        // The C event is synchronous with AnimateTo. Only that call identifies
        // Start as programmatic animation; ordinary Start may instead be a drag
        // and gets its phase from DidScroll. Never infer a start from success.
        if self.applying_offset.get() {
            let mut phases = self.phases.get();
            if phases[axis] == 0 {
                phases[axis] = 2;
                self.phases.set(phases);
            }
        }
    }
    fn did_scroll(&self, axis: usize, phase: i32) -> Result<()> {
        let applying = self.applying_offset.get();
        let report = if applying {
            self.report()
        } else {
            self.queue_report()
        };
        let visuals = self.flush_scroll_visuals_with(Some(self.offset.get()));
        let observed = if applying {
            // Stop from the replaced driver must not settle between the two
            // native commands. The caller publishes their combined result.
            Ok(())
        } else {
            let mut phases = self.phases.get();
            phases[axis] = phase;
            self.update_phases(phases)
        };
        // Reporting/painting errors cannot keep a stopped native driver alive.
        report.and(visuals).and(observed)
    }
    fn update_phases(&self, phases: [i32; 2]) -> Result<()> {
        let previous = self.phases.replace(phases);
        self.publish_phases(previous)
    }
    fn publish_phases(&self, previous: [i32; 2]) -> Result<()> {
        let previous = super::motion::combined_phase(previous);
        let phase = super::motion::combined_phase(self.phases.get());
        if previous == 0
            && phase != 0
            && let Some(owner) = self.owner.upgrade()
        {
            // Native drag and fling are real ongoing frame consumers, even
            // when a scroll report produces no NSH animation or next RAF.
            owner.animator.track_scroll(&owner);
        }
        if previous == phase {
            return Ok(());
        }
        // Flush any queued offset before emitting phase boundaries so the
        // engine sees the final scroll position before ScrollDragEnd /
        // MomentumEnd / ScrollEnd and no deferred report trails behind rest.
        let report = self.report();
        if let Some(owner) = self.owner.upgrade() {
            let (x, y) = self.nsh_offset();
            let payload = EventPayload::Scroll(Point::new(Points(x), Points(y)));
            if previous == 1 {
                owner.emit(EventKind::ScrollDragEnd, payload.clone());
            }
            if previous == 2 {
                owner.emit(EventKind::MomentumEnd, payload.clone());
            }
            if phase == 1 {
                if self.keyboard_dismiss.get() != nsh_core::KeyboardDismissMode::None {
                    callback(|| owner.dismiss_keyboard());
                }
                owner.emit(EventKind::ScrollDragStart, payload.clone());
            }
            if phase == 2 {
                owner.emit(EventKind::MomentumStart, payload.clone());
            }
            if phase == 0 {
                if let Some(value) = self.scroll_value.get() {
                    owner.animator.settle(value);
                }
                owner.emit(EventKind::ScrollEnd, payload);
            }
        }
        report
    }
}
