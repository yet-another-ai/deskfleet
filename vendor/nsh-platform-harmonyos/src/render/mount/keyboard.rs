//! Keeps the focused input clear of the software keyboard, matching the iOS
//! backend (`avoid_keyboard` / `pan_for_keyboard`).
//!
//! Because `KeyboardAvoidMode.NONE` is active, ArkUI does not move the window:
//! - When a focused `Input` sits inside a vertical `Scroll` with room above
//!   the keyboard, we extend that `Scroll`'s bottom padding and scrollbar margin
//!   by the keyboard overlap and scroll the field clear (restoring and clamping
//!   when the keyboard hides).
//! - Otherwise, once the engine finishes handling `keyboardHeight` (so apps
//!   that lay out around `keyboardFrame()` are not double-shifted), we smoothly
//!   pan the enclosing `Screen`, `Modal`, or `Root` upward via
//!   `Node::keyboard_pan` along the keyboard's duration.

use std::{cell::Cell, rc::Rc, time::Duration};

use nsh_core::{NodeId, ViewKind};

use super::Mounter;
use crate::render::{
    keyboard_avoid::{
        self, DEFAULT_KEYBOARD_DURATION_MS, KEYBOARD_MARGIN_VP, KeyboardPanAnimation,
        PendingKeyboard,
    },
    node::{Node, Result},
};

/// Grace period before resetting avoidance after an input blurs while the
/// keyboard is still up, avoiding single-frame flicker when focus transfers
/// directly from one `Input` to another.
const BLUR_SETTLE_DELAY: Duration = Duration::from_millis(120);

pub(super) struct State {
    avoiding: Cell<Option<NodeId>>,
    panned: Cell<Option<(NodeId, f32)>>,
    pan_anim: Cell<Option<(NodeId, KeyboardPanAnimation)>>,
    pending: Cell<PendingKeyboard>,
    scroll_pending: Cell<bool>,
    scroll_reveal_after_frame: Cell<Option<NodeId>>,
    blur_generation: Cell<u64>,
    height: Cell<f32>,
    duration_ms: Cell<f32>,
}

impl State {
    pub(super) fn new(initial_height: f32, initial_duration_ms: f32) -> Self {
        Self {
            avoiding: Cell::new(None),
            panned: Cell::new(None),
            pan_anim: Cell::new(None),
            pending: Cell::new(PendingKeyboard::default()),
            scroll_pending: Cell::new(false),
            scroll_reveal_after_frame: Cell::new(None),
            blur_generation: Cell::new(0),
            height: Cell::new(initial_height),
            duration_ms: Cell::new(initial_duration_ms),
        }
    }
}

impl Mounter {
    pub(crate) fn pending_keyboard_generation(&self) -> Option<u64> {
        self.keyboard.pending.get().pending_generation()
    }

    fn is_keyboard_pending(&self) -> bool {
        self.keyboard.pending.get().is_pending()
    }

    pub(super) fn on_keyboard_environment(&self, height: f32, duration_ms: f32) -> Result<()> {
        let prev = self.keyboard.height.replace(height);
        self.keyboard.duration_ms.set(duration_ms);
        let changed = (prev - height).abs() > 0.5 || (height == 0.0 && prev > 0.0);
        if !changed {
            return Ok(());
        }
        self.bump_blur_generation();
        if height <= 0.0 {
            let mut pending = self.keyboard.pending.get();
            pending.cancel();
            self.keyboard.pending.set(pending);
            self.keyboard.scroll_pending.set(false);
            self.keyboard.scroll_reveal_after_frame.set(None);
            self.avoid_keyboard(true)?;
            self.pan_for_keyboard(None)?;
        } else {
            // Showing or resizing: wait for the engine to finish handling
            // `keyboardHeight` before measuring scroll insets or panning
            // containers so apps that lay out around `keyboard_height()` are
            // neither given stale bottom padding nor double-shifted.
            let mut pending = self.keyboard.pending.get();
            pending.begin_wait();
            self.keyboard.pending.set(pending);
            self.keyboard.scroll_pending.set(true);
            self.keyboard.scroll_reveal_after_frame.set(None);
        }
        Ok(())
    }

    pub(super) fn after_mount_batch_keyboard(&self) -> Result<()> {
        if self.keyboard.height.get() <= 0.0 || self.is_keyboard_pending() {
            return Ok(());
        }
        if self.keyboard.scroll_pending.get() || self.keyboard.avoiding.get().is_some() {
            self.avoid_keyboard(self.keyboard.scroll_pending.get())?;
        }
        if self.focused_input_id().is_some() {
            self.pan_for_keyboard(None)?;
        }
        Ok(())
    }

    pub(crate) fn keyboard_settled(&self, generation: u64) -> Result<()> {
        let mut pending = self.keyboard.pending.get();
        if !pending.settle(generation) {
            return Ok(());
        }
        self.keyboard.pending.set(pending);
        let reveal_scroll = self.keyboard.scroll_pending.get();
        self.avoid_keyboard(reveal_scroll)?;
        self.pan_for_keyboard(None)?;
        Ok(())
    }

    pub(crate) fn keyboard_focus_changed(&self) -> Result<()> {
        let generation = self.bump_blur_generation();
        if self.focused_input_id().is_some() {
            if self.is_keyboard_pending() {
                self.keyboard.scroll_pending.set(true);
            } else {
                self.avoid_keyboard(true)?;
                self.pan_for_keyboard(Some(DEFAULT_KEYBOARD_DURATION_MS))?;
            }
        } else if self.keyboard.height.get() <= 0.0 {
            self.keyboard.scroll_reveal_after_frame.set(None);
            self.avoid_keyboard(true)?;
            self.pan_for_keyboard(None)?;
        } else {
            // Delay clearing avoidance briefly while the keyboard is still open
            // so switching focus from Input A to Input B does not flicker back
            // to 0 in between A's blur and B's focus.
            let dispatcher = self.dispatcher.clone();
            let _ = crate::app::runtime::Dispatcher::after(
                &self.dispatcher,
                BLUR_SETTLE_DELAY,
                Box::new(move || {
                    if let Some(route) = dispatcher.upgrade() {
                        route.send(crate::app::runtime::Message::KeyboardBlurSettled(
                            generation,
                        ));
                    }
                }),
            );
        }
        Ok(())
    }

    pub(crate) fn keyboard_blur_settled(&self, generation: u64) -> Result<()> {
        if self.keyboard.blur_generation.get() == generation && self.focused_input_id().is_none() {
            self.keyboard.scroll_reveal_after_frame.set(None);
            self.avoid_keyboard(true)?;
            self.pan_for_keyboard(Some(DEFAULT_KEYBOARD_DURATION_MS))?;
        }
        Ok(())
    }

    pub(super) fn reconcile_keyboard_after_frame(&self, animations_finished: bool) -> Result<()> {
        if self.keyboard.height.get() <= 0.0 || self.is_keyboard_pending() {
            return Ok(());
        }
        if let Some(scroll_id) = self.keyboard.scroll_reveal_after_frame.get() {
            let still_animating = self
                .node(scroll_id)
                .ok()
                .is_some_and(|node| node.is_frame_animating());
            if !still_animating {
                self.keyboard.scroll_reveal_after_frame.set(None);
                self.avoid_keyboard(true)?;
                self.pan_for_keyboard(None)?;
                return Ok(());
            }
        }
        if animations_finished && self.focused_input_id().is_some() {
            self.avoid_keyboard(false)?;
            self.pan_for_keyboard(None)?;
        }
        Ok(())
    }

    pub(super) fn tick_keyboard_pan(&self, now_ms: f64) -> Result<bool> {
        let Some((id, mut anim)) = self.keyboard.pan_anim.get() else {
            return Ok(false);
        };
        let Ok(node) = self.node(id) else {
            self.keyboard.pan_anim.set(None);
            return Ok(false);
        };
        let (shift, running) = anim.sample(now_ms);
        node.set_keyboard_pan(shift)?;
        if running {
            self.keyboard.pan_anim.set(Some((id, anim)));
            Ok(true)
        } else {
            self.keyboard.pan_anim.set(None);
            Ok(false)
        }
    }

    #[cfg(feature = "dev")]
    pub(super) fn keyboard_pan_animating(&self) -> bool {
        self.keyboard.pan_anim.get().is_some()
    }

    fn bump_blur_generation(&self) -> u64 {
        let next = self.keyboard.blur_generation.get().wrapping_add(1);
        self.keyboard.blur_generation.set(next);
        next
    }

    fn resolve_pan_duration(&self, override_ms: Option<f64>) -> f64 {
        let reduced = self.platform.get().reduce_motion;
        if reduced {
            return 0.0;
        }
        match override_ms {
            Some(ms) => ms.max(0.0),
            None => {
                keyboard_avoid::resolve_keyboard_duration_ms(self.keyboard.duration_ms.get(), false)
            }
        }
    }

    fn animate_pan(&self, container: NodeId, target_shift: f32, duration_ms: f64) -> Result<()> {
        let Ok(node) = self.node(container) else {
            if self
                .keyboard
                .pan_anim
                .get()
                .is_some_and(|(id, _)| id == container)
            {
                self.keyboard.pan_anim.set(None);
            }
            return Ok(());
        };
        if let Some((anim_id, anim)) = self.keyboard.pan_anim.get()
            && anim_id == container
            && !keyboard_avoid::should_update_pan(anim.target(), target_shift)
        {
            return Ok(());
        }
        let current_shift = node.keyboard_pan_shift();
        if !keyboard_avoid::should_update_pan(current_shift, target_shift) {
            if self
                .keyboard
                .pan_anim
                .get()
                .is_some_and(|(id, _)| id == container)
            {
                self.keyboard.pan_anim.set(None);
            }
            if target_shift == 0.0 && current_shift != 0.0 {
                node.set_keyboard_pan(0.0)?;
            }
            return Ok(());
        }
        if duration_ms <= 0.0 {
            if self
                .keyboard
                .pan_anim
                .get()
                .is_some_and(|(id, _)| id == container)
            {
                self.keyboard.pan_anim.set(None);
            }
            node.set_keyboard_pan(target_shift)?;
        } else {
            self.keyboard.pan_anim.set(Some((
                container,
                KeyboardPanAnimation::new(current_shift, target_shift, duration_ms),
            )));
            self.animator.request_frame();
        }
        Ok(())
    }

    pub(super) fn focused_input_id(&self) -> Option<NodeId> {
        let id = self
            .dispatcher
            .upgrade()
            .and_then(|route| route.keyboard.lock().unwrap().input)?;
        let node = self.node(id).ok()?;
        (node.active.get() && !node.pending_delete.get() && node.input.borrow().is_some())
            .then_some(id)
    }

    fn keyboard_top(&self) -> Option<f32> {
        let keyboard = self.keyboard.height.get();
        if keyboard <= 0.0 {
            return None;
        }
        let root_height = self
            .node(nsh_core::ROOT_ID)
            .ok()
            .map(|root| root.laid_out_frame().height)
            .filter(|h| *h > 0.0)
            .unwrap_or_else(|| self.surface_size.get().height);
        (root_height > 0.0).then_some(root_height - keyboard)
    }

    fn unpanned_surface_span(&self, node: &Rc<Node>) -> Option<(f32, f32)> {
        use nsh_core::{Matrix, TransformKind as K};
        let frame = node.laid_out_frame();
        if frame.width <= 0.0 && frame.height <= 0.0 {
            return None;
        }
        let root = self.node(nsh_core::ROOT_ID).ok()?;
        let mut matrix = Matrix::IDENTITY;
        let mut cur = node.clone();
        while cur.id != nsh_core::ROOT_ID && cur.kind != ViewKind::Modal {
            let cur_frame = cur.laid_out_frame();
            let mut local = cur.laid_out_transform(cur_frame);
            local = local
                .mul(&Matrix::of(K::TranslateX, cur_frame.x as f64))
                .mul(&Matrix::of(K::TranslateY, cur_frame.y as f64));
            let parent = cur.parent_node.borrow().upgrade()?;
            if let Some(scroll) = parent.scroll.borrow().as_ref() {
                let (ox, oy) = scroll.effective_native_offset();
                let inset = scroll.content_inset();
                let center = scroll.centering();
                let mut child_plane = Matrix::of(K::Scale, scroll.scale() as f64)
                    .mul(&Matrix::of(
                        K::TranslateX,
                        (inset.left.0 + center.0 - ox) as f64,
                    ))
                    .mul(&Matrix::of(
                        K::TranslateY,
                        (inset.top.0 + center.1 - oy) as f64,
                    ));
                if scroll.mirrored() {
                    child_plane = child_plane
                        .mul(&Matrix::of(K::ScaleX, -1.0))
                        .mul(&Matrix::of(
                            K::TranslateX,
                            parent.laid_out_frame().width as f64,
                        ));
                }
                local = local.mul(&child_plane);
            }
            matrix = matrix.mul(&local);
            cur = parent;
        }
        if cur.kind == ViewKind::Modal {
            if cur
                .modal
                .borrow()
                .as_ref()
                .is_some_and(|modal| modal.is_desktop_window())
            {
                return None;
            }
            let scale = self.scale.get().max(1.0) as f64;
            if let (Ok(position), Ok(origin)) = (
                cur.mounted().borrow().layout_position_in_screen(),
                root.mounted().borrow().layout_position_in_screen(),
            ) {
                matrix = matrix
                    .mul(&Matrix::of(
                        K::TranslateX,
                        (position.x - origin.x) as f64 / scale,
                    ))
                    .mul(&Matrix::of(
                        K::TranslateY,
                        (position.y - origin.y) as f64 / scale,
                    ));
            }
        }
        let [_, top, _, bottom] =
            crate::render::composition::geometry::Bounds([0.0, 0.0, frame.width, frame.height])
                .transformed(matrix)?
                .0;
        Some((top, bottom))
    }

    fn scroll_around(
        &self,
        id: NodeId,
        keyboard_top: Option<f32>,
    ) -> Option<(NodeId, Rc<Node>, Rc<crate::scroll::controller::Scroller>)> {
        let input_node = self.node(id).ok()?;
        let input_height = input_node.laid_out_frame().height;
        let mut cur = input_node.parent_node.borrow().upgrade();
        while let Some(node) = cur {
            if node.kind == ViewKind::Modal {
                break;
            }
            if let Some(scroller) = node.scroll.borrow().as_ref()
                && scroller.is_vertical_scrollable()
            {
                let reachable = keyboard_top.is_none_or(|kb_top| {
                    self.unpanned_surface_span(&node).is_none_or(|(top, _)| {
                        keyboard_avoid::scroll_can_clear_input(
                            top,
                            kb_top,
                            input_height,
                            KEYBOARD_MARGIN_VP,
                        )
                    })
                });
                if reachable {
                    return Some((node.id, node.clone(), scroller.clone()));
                }
            }
            cur = node.parent_node.borrow().upgrade();
        }
        None
    }

    fn pan_container(&self, id: NodeId) -> Option<NodeId> {
        let mut cur = self.node(id).ok()?.parent_node.borrow().upgrade();
        while let Some(node) = cur {
            if matches!(node.kind, ViewKind::Screen | ViewKind::Modal) {
                if node
                    .modal
                    .borrow()
                    .as_ref()
                    .is_some_and(|modal| modal.is_desktop_window())
                {
                    return None;
                }
                return Some(node.id);
            }
            if node.id == nsh_core::ROOT_ID {
                return Some(nsh_core::ROOT_ID);
            }
            cur = node.parent_node.borrow().upgrade();
        }
        Some(nsh_core::ROOT_ID)
    }

    fn avoid_keyboard(&self, reveal: bool) -> Result<()> {
        let keyboard_top = self.keyboard_top();
        let focused_id = self.focused_input_id();
        let scroll = focused_id.and_then(|id| self.scroll_around(id, keyboard_top));
        if let Some(previous) = self.keyboard.avoiding.get()
            && (Some(previous) != scroll.as_ref().map(|(id, _, _)| *id)
                || self.keyboard.height.get() <= 0.0)
        {
            self.keyboard.avoiding.set(None);
            if let Ok(prev_node) = self.node(previous)
                && let Some(prev_scroll) = prev_node.scroll.borrow().as_ref()
            {
                prev_scroll.set_keyboard_bottom_inset(0.0, true)?;
            }
        }
        let (Some(focused_id), Some((scroll_id, scroll_node, scroller)), Some(keyboard_top)) =
            (focused_id, scroll, keyboard_top)
        else {
            self.keyboard.scroll_pending.set(false);
            return Ok(());
        };
        let Ok(input_node) = self.node(focused_id) else {
            self.keyboard.scroll_pending.set(false);
            return Ok(());
        };
        let (Some((scroll_top, scroll_bottom)), Some((input_top, input_bottom))) = (
            self.unpanned_surface_span(&scroll_node),
            self.unpanned_surface_span(input_node),
        ) else {
            if reveal {
                self.keyboard.scroll_pending.set(true);
            }
            return Ok(());
        };
        let covered = keyboard_avoid::scroll_keyboard_inset(scroll_bottom, keyboard_top);
        scroller.set_keyboard_bottom_inset(covered, true)?;
        self.keyboard.avoiding.set(Some(scroll_id));
        if reveal {
            let visible_bottom = scroll_bottom.min(keyboard_top);
            let delta = keyboard_avoid::scroll_reveal_delta(
                scroll_top,
                visible_bottom,
                input_top,
                input_bottom,
                KEYBOARD_MARGIN_VP,
            );
            scroller.scroll_vertical_delta(delta, true)?;
            if delta.abs() > 0.5 && scroll_node.is_frame_animating() {
                // While the scroll viewport is shrinking under a layout
                // animation, `command_to` clamps against the pre-shrink
                // viewport height. Re-reveal once the frame transition lands.
                self.keyboard.scroll_reveal_after_frame.set(Some(scroll_id));
            } else {
                self.keyboard.scroll_reveal_after_frame.set(None);
            }
            self.keyboard.scroll_pending.set(false);
        }
        Ok(())
    }

    fn pan_for_keyboard(&self, duration_override_ms: Option<f64>) -> Result<()> {
        let keyboard = self.keyboard.height.get();
        let keyboard_top = self.keyboard_top();
        let duration_ms = self.resolve_pan_duration(duration_override_ms);
        let target = self
            .focused_input_id()
            .filter(|_| keyboard > 0.0)
            .and_then(|id| {
                if self.scroll_around(id, keyboard_top).is_some() {
                    return None;
                }
                let container = self.pan_container(id)?;
                let input = self.node(id).ok()?;
                let (_, unpanned_bottom) = self.unpanned_surface_span(input)?;
                let shift = keyboard_avoid::pan_shift(
                    unpanned_bottom,
                    keyboard_top?,
                    keyboard,
                    KEYBOARD_MARGIN_VP,
                );
                Some((container, shift))
            });
        if let Some((previous, _)) = self.keyboard.panned.get()
            && target.is_none_or(|(id, _)| id != previous)
        {
            self.keyboard.panned.set(None);
            let reset_duration = if target.is_none() { duration_ms } else { 0.0 };
            self.animate_pan(previous, 0.0, reset_duration)?;
        }
        let Some((container, shift)) = target else {
            return Ok(());
        };
        self.animate_pan(container, shift, duration_ms)?;
        self.keyboard
            .panned
            .set((shift > 0.0).then_some((container, shift)));
        Ok(())
    }
}
