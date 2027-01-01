//! Surface-local touch paths and native pan activation. No callback waits for JS.
use std::{
    cell::RefCell,
    rc::{Rc, Weak},
};

use nsh_core::{
    EventKind, EventPayload, PointerEvents, PointerType, TouchEvent, TouchPhase, TouchPoint,
};
use ohos_arkui_binding::arkui_input_binding::{
    ArkUIInputEvent, UIInputAction, UIInputSourceType, UIInputToolType,
};

use crate::render::node::{Node, Result};

struct Finger {
    point: TouchPoint,
    node: Weak<Node>,
    pans: Vec<(Weak<Node>, bool)>,
}
struct KeyboardTap {
    finger: u32,
    start: (f32, f32),
    started_at: f64,
    input: Weak<Node>,
    consumes: bool,
    suppressed: Vec<nsh_core::NodeId>,
}
const KEYBOARD_TAP_HOLD_MS: f64 = 400.0;
struct LastTap {
    time_ms: f64,
    window: (f32, f32),
    clicks: u32,
    event_time_ns: i64,
}
struct BackSwipe {
    screen: Weak<crate::navigation::stack::Screen>,
    target: Weak<Node>,
    finger: u32,
    start: (f32, f32),
    local_x: f32,
    sign: f32,
    width: f32,
    active: bool,
    last: (f32, f64),
    velocity: f32,
}
struct SelectionDrag {
    owner: Weak<Node>,
    root_id: nsh_core::NodeId,
    finger: u32,
    start: (f32, f32),
    moved: bool,
    desktop: bool,
    mouse_driven: bool,
    pointer: Option<(f32, f32)>,
    frame_time: f64,
    blocked: Vec<Weak<crate::scroll::controller::Scroller>>,
}
enum WindowResizeTarget {
    SubWindow(Weak<crate::navigation::modal::Modal>),
    MainWindow,
}
struct WindowResize {
    target: WindowResizeTarget,
    edge: nsh_core::desktop::ResizeEdge,
    start_display: (f32, f32),
    start_origin: (f32, f32),
    start_size: (f32, f32),
    last: (f32, f32),
}
struct PendingWindowDrag {
    start_window: (f32, f32),
    modal: Option<Weak<crate::navigation::modal::Modal>>,
    is_main: bool,
}
impl SelectionDrag {
    fn unblock(&self) -> Result<()> {
        let mut failure = None;
        for scroll in self.blocked.iter().filter_map(Weak::upgrade) {
            if let Err(error) = scroll.block(false) {
                failure.get_or_insert(error);
            }
        }
        failure.map_or(Ok(()), Err)
    }
}
const MOUSE_MULTI_CLICK_MS: f64 = 400.0;
const MOUSE_MULTI_CLICK_DISTANCE_VP: f32 = 12.0;
const TOUCH_MULTI_TAP_MS: f64 = 350.0;
const TOUCH_MULTI_TAP_DISTANCE_VP: f32 = 24.0;
const WINDOW_DRAG_THRESHOLD_VP: f32 = 3.0;

fn advance_clicks(
    slot: &mut Option<LastTap>,
    event_time_ns: i64,
    window: (f32, f32),
    max_interval_ms: f64,
    max_distance: f32,
) -> u32 {
    if let Some(last) = slot.as_ref()
        && last.event_time_ns == event_time_ns
        && event_time_ns != 0
    {
        return last.clicks;
    }
    let time_ms = event_time_ns as f64 / 1_000_000.0;
    let clicks = match slot.as_ref() {
        Some(last)
            if event_time_ns >= last.event_time_ns
                && time_ms - last.time_ms <= max_interval_ms
                && (window.0 - last.window.0).hypot(window.1 - last.window.1) <= max_distance =>
        {
            (last.clicks % 3) + 1
        }
        _ => 1,
    };
    *slot = Some(LastTap {
        time_ms,
        window,
        clicks,
        event_time_ns,
    });
    clicks
}

#[derive(Default)]
pub(crate) struct Touches {
    fingers: Vec<Finger>,
    activated: Option<Weak<Node>>,
    timestamp: f64,
    modifiers: nsh_core::keymap::Modifiers,
    keyboard_tap: Option<KeyboardTap>,
    suppressed_presses: Vec<nsh_core::NodeId>,
    suppressed_keyboard_presses: Vec<nsh_core::NodeId>,
    back: Option<BackSwipe>,
    primary: Option<u32>,
    selection: Option<SelectionDrag>,
    window_resize: Option<WindowResize>,
    pending_window_drag: Option<PendingWindowDrag>,
    pub(super) aux_clicks: nsh_core::input::AuxClickTracker<super::mouse::Target>,
    mouse_up_targets: Vec<Weak<Node>>,
    last_pointer: rustc_hash::FxHashMap<nsh_core::NodeId, (f32, f32)>,
    last_tap: Option<LastTap>,
    last_mouse_press: Option<LastTap>,
    last_mouse_selection_time_ns: Option<i64>,
    handled_context_menu: Option<(i64, i32, i32)>,
    down_recorded: bool,
    last_down_time_ns: Option<i64>,
    touch_dedup: crate::input::intercept::TouchBubbleDedup,
    pan_tracker: crate::input::pan::PanTracker,
}
impl Touches {
    pub(crate) fn pan_decision(
        &self,
        id: nsh_core::NodeId,
    ) -> Option<(crate::input::pan::PanDecision, (f32, f32))> {
        self.pan_tracker.decision(id)
    }
    pub(crate) fn latest_pan_start(&self) -> Option<(f32, f32)> {
        self.pan_tracker.latest_start()
    }
    pub(crate) fn record_pointer_for(&mut self, window_id: nsh_core::NodeId, point: (f32, f32)) {
        if point.0.is_finite() && point.1.is_finite() {
            self.last_pointer.insert(window_id, point);
        }
    }
    pub(crate) fn last_pointer_for(&self, window_id: nsh_core::NodeId) -> Option<(f32, f32)> {
        self.last_pointer.get(&window_id).copied()
    }
    pub(crate) fn claim_context_menu(&mut self, event_time_ns: i64, wx: f32, wy: f32) -> bool {
        let key = (event_time_ns, wx.round() as i32, wy.round() as i32);
        if self.handled_context_menu == Some(key) {
            return false;
        }
        self.handled_context_menu = Some(key);
        true
    }
    pub(crate) fn record_mouse_press(&mut self, event_time_ns: i64, window: (f32, f32)) -> u32 {
        advance_clicks(
            &mut self.last_mouse_press,
            event_time_ns,
            window,
            MOUSE_MULTI_CLICK_MS,
            MOUSE_MULTI_CLICK_DISTANCE_VP,
        )
    }
    pub(crate) fn record_down(&mut self, window_id: nsh_core::NodeId, input: &ArkUIInputEvent) {
        if matches!(input.action, UIInputAction::Up | UIInputAction::Cancel) {
            self.down_recorded = false;
            return;
        }
        if input.action != UIInputAction::Down || input.pointer_count() != 1 {
            return;
        }
        let event_time_ns = input.event_time();
        let window = (
            input.pointer_window_x_by_index(0),
            input.pointer_window_y_by_index(0),
        );
        self.record_pointer_for(window_id, window);
        // Deduplicate a single Down event bubbling across child -> root, while
        // still advancing if an earlier Up/Cancel was consumed by a native child.
        if self.down_recorded
            && (event_time_ns == 0 || self.last_down_time_ns == Some(event_time_ns))
        {
            return;
        }
        self.down_recorded = true;
        self.last_down_time_ns = Some(event_time_ns);
        let _ = advance_clicks(
            &mut self.last_tap,
            event_time_ns,
            window,
            TOUCH_MULTI_TAP_MS,
            TOUCH_MULTI_TAP_DISTANCE_VP,
        );
    }
    pub(crate) fn clicks(&self) -> u32 {
        match (self.last_tap.as_ref(), self.last_mouse_press.as_ref()) {
            (Some(tap), Some(mouse)) if mouse.event_time_ns >= tap.event_time_ns => mouse.clicks,
            (Some(tap), _) => tap.clicks,
            (None, Some(mouse)) => mouse.clicks,
            (None, None) => 1,
        }
    }
    #[cfg(feature = "dev")]
    pub(crate) fn test_adjust_click_time(&mut self, delta_ms: f64) {
        if !(delta_ms.is_finite() && delta_ms > 0.0) {
            return;
        }
        if let Some(last) = self.last_tap.as_mut() {
            last.time_ms += delta_ms;
        }
        if let Some(last) = self.last_mouse_press.as_mut() {
            last.time_ms += delta_ms;
        }
    }
    pub(crate) fn cancel(&mut self, root: &Node) -> Result<()> {
        self.primary = None;
        self.last_tap = None;
        self.last_mouse_press = None;
        self.last_mouse_selection_time_ns = None;
        self.handled_context_menu = None;
        self.down_recorded = false;
        self.last_down_time_ns = None;
        self.touch_dedup.clear();
        self.window_resize = None;
        self.pending_window_drag = None;
        self.mouse_up_targets.clear();
        self.aux_clicks.cancel_all();
        self.pan_tracker.clear();
        root.clear_axis_router(root.self_ref().map_or(root.id, |n| n.key_surface_root().id));
        if let Some(drag) = self.selection.take() {
            drag.unblock()?;
            if let Some(owner) = drag.owner.upgrade() {
                owner.selection_set_dragging(false)?;
                owner.selection_menu_show(false)?;
            }
        }
        if !root.platform.get().os.is_desktop() {
            root.clear_text_selection()?;
        }
        if let Some(back) = self.back.take()
            && back.active
            && let Some(screen) = back.screen.upgrade()
        {
            screen.finish_swipe(false)?;
            if let Some(owner) = screen.owner() {
                block(&owner, false)?;
            }
        }
        self.keyboard_tap = None;
        self.suppressed_presses.clear();
        self.suppressed_keyboard_presses.clear();
        self.cancel_active_fingers(root)?;
        Ok(())
    }

    fn cancel_active_fingers(&mut self, root: &Node) -> Result<()> {
        if !self.fingers.is_empty() {
            let points = self
                .fingers
                .iter_mut()
                .map(|f| {
                    f.point.changed = true;
                    f.point.pressure = 0.0;
                    f.point.clone()
                })
                .collect();
            root.control.dispatch_event(
                nsh_core::ROOT_ID,
                EventKind::Touch,
                EventPayload::Touch(Box::new(TouchEvent {
                    phase: TouchPhase::Cancel,
                    timestamp: self.timestamp,
                    modifiers: self.modifiers,
                    points,
                    activated: None,
                })),
            );
            self.fingers.clear();
        }
        if let Some(node) = self.activated.take().and_then(|n| n.upgrade()) {
            block(&node, false)?;
        }
        Ok(())
    }

    pub(crate) fn input(&mut self, root: &Rc<Node>, input: &ArkUIInputEvent) -> Result<()> {
        let event_time_ns = input.event_time();
        let phase = match input.action {
            UIInputAction::Down => TouchPhase::Start,
            UIInputAction::Move => TouchPhase::Move,
            UIInputAction::Up => TouchPhase::End,
            UIInputAction::Cancel => TouchPhase::Cancel,
        };
        let count = input.pointer_count().min(32);
        let changed = if matches!(phase, TouchPhase::Start | TouchPhase::End) {
            input.get_changed_pointer_id().ok()
        } else {
            None
        };
        let phase = if matches!(phase, TouchPhase::Start | TouchPhase::End) && changed.is_none() {
            TouchPhase::Cancel
        } else {
            phase
        };
        if self
            .touch_dedup
            .is_duplicate_bubble(event_time_ns, phase, changed, count, root.id)
        {
            return Ok(());
        }
        self.record_down(root.key_window_id(), input);
        self.timestamp = event_time_ns as f64 / 1_000_000.0;
        if phase == TouchPhase::Start {
            if let Some(route) = root.dispatcher.upgrade()
                && crate::input::keyboard::is_surface_custom_ime_active(root, &route)
            {
                let surface_id = crate::app::session::dispatcher_surface_id(&route);
                root.host.claim_custom_ime_surface(surface_id, &route);
                if let Some(focused) = root.key_focus.borrow().upgrade()
                    && !root.host.is_custom_ime_attached(surface_id, focused.id)
                    && route.keyboard.lock().unwrap().custom_ime_attach_failed != Some(focused.id)
                {
                    root.sync_custom_ime();
                }
            }
            self.modifiers = root.host.modifiers();
            self.keyboard_tap = None;
            if count == 1 {
                self.suppressed_presses.clear();
                self.suppressed_keyboard_presses.clear();
            }
        }
        let mut surface = root.clone();
        loop {
            if surface.kind == nsh_core::ViewKind::Modal {
                break;
            }
            let parent = surface.parent_node.borrow().upgrade();
            let Some(parent) = parent else { break };
            surface = parent;
        }
        let origin = surface.native.borrow().layout_position_in_window()?;
        if phase == TouchPhase::Start {
            root.clear_axis_router(surface.id);
        }
        if phase == TouchPhase::Start && count == 1 {
            self.primary = changed;
            // Clear any orphaned pointer left behind if a previous native gesture
            // or child consumed its terminal Up/Cancel before reaching root.
            self.pan_tracker.clear();
            self.cancel_active_fingers(root)?;
        }
        if self.window_resize.is_some() {
            if matches!(phase, TouchPhase::End | TouchPhase::Cancel) {
                self.primary = None;
            }
            return Ok(());
        }
        if self.selection_input(root, input, phase, changed, count)? {
            self.cancel_active_fingers(root)?;
            return Ok(());
        }
        if matches!(phase, TouchPhase::End | TouchPhase::Cancel) {
            self.primary = None;
        }
        if self.back_input(root, input, phase, changed, count)? {
            return Ok(());
        }
        // ArkUI returns coordinates in the target node's configured metric unit.
        // NSH nodes use vp; native layout-position helpers return physical pixels.
        for i in 0..count {
            let id = input.pointer_id(i) as u32;
            let local = (input.pointer_x_by_index(i), input.pointer_y_by_index(i));
            let window = (
                input.pointer_window_x_by_index(i),
                input.pointer_window_y_by_index(i),
            );
            let scale = root.effective_scale();
            let page = (
                window.0 - origin.x as f32 / scale,
                window.1 - origin.y as f32 / scale,
            );
            if phase == TouchPhase::Start && changed == Some(id) {
                let Some(node) = hit(root, local, &nsh_core::Matrix::IDENTITY)? else {
                    continue;
                };
                if count == 1 {
                    self.start_keyboard_tap(&surface, &node, id, page);
                }
                let mut parent = Some(node.clone());
                let mut path = Vec::new();
                let mut pans = Vec::new();
                let mut tracker_candidates = Vec::new();
                let sf = surface.frame.get();
                while let Some(node) = parent {
                    if let Some(tap) = self.keyboard_tap.as_mut()
                        && tap.consumes
                    {
                        tap.suppressed.push(node.id);
                    }
                    if node.interaction.mask().contains(EventKind::Touch) {
                        path.push(node.id);
                    }
                    if let Some(activation) = node.interaction.gate_pan_activation() {
                        tracker_candidates.push((node.id, activation));
                        if activation.starts_at(
                            nsh_core::Point::new(
                                nsh_core::Points(page.0),
                                nsh_core::Points(page.1),
                            ),
                            nsh_core::Size::new(
                                nsh_core::Points(sf.width),
                                nsh_core::Points(sf.height),
                            ),
                        ) {
                            pans.push((Rc::downgrade(&node), false));
                        }
                    }
                    parent = node.parent_node.borrow().upgrade();
                }
                self.pan_tracker
                    .down(id, page, (sf.width, sf.height), tracker_candidates);
                if !path.is_empty() {
                    self.fingers.retain(|f| f.point.id != id);
                    self.fingers.push(Finger {
                        point: TouchPoint {
                            id,
                            target: node.id,
                            path,
                            page: nsh_core::Point::new(
                                nsh_core::Points(page.0),
                                nsh_core::Points(page.1),
                            ),
                            location: nsh_core::Point::default(),
                            changed: true,
                            pressure: 0.5,
                            tilt_x: 0.0,
                            tilt_y: 0.0,
                            pointer_type: pointer_type_for(input.source_type, input.tool_type),
                            coalesced: Vec::new(),
                            // HarmonyOS ArkUI C-API does not yet expose stylus eraser tool type
                            // or barrel button state on touch pointer events.
                            eraser: false,
                            barrel: false,
                        },
                        node: Rc::downgrade(&node),
                        pans,
                    });
                }
            }
            if phase == TouchPhase::Move {
                let _ = self.pan_tracker.move_pointer(id, page);
            }
            if self.keyboard_tap.as_ref().is_some_and(|tap| {
                tap.finger == id
                    && ((page.0 - tap.start.0).abs() > 10.0 || (page.1 - tap.start.1).abs() > 10.0)
            }) {
                self.keyboard_tap = None;
            }
            if let Some(finger) = self.fingers.iter_mut().find(|f| f.point.id == id) {
                finger.point.coalesced.clear();
                let down_pressure = TouchPoint::default_pressure(
                    phase,
                    changed == Some(id) || phase == TouchPhase::Cancel,
                );
                let measured = input.pointer_pressure(i);
                finger.point.pressure =
                    if down_pressure > 0.0 && measured.is_finite() && measured > 0.0 {
                        measured.min(1.0)
                    } else {
                        down_pressure
                    };
                if finger.point.pointer_type == PointerType::Pen {
                    finger.point.tilt_x = input.pointer_tilt_x(i).clamp(-90.0, 90.0);
                    finger.point.tilt_y = input.pointer_tilt_y(i).clamp(-90.0, 90.0);
                }
                finger.point.page =
                    nsh_core::Point::new(nsh_core::Points(page.0), nsh_core::Points(page.1));
                if let Some(node) = finger.node.upgrade()
                    && let Some(matrix) = node.input_in_root(root)?
                    && let Some((x, y)) = crate::render::geometry::local_point(&matrix.0, local)
                {
                    finger.point.location =
                        nsh_core::Point::new(nsh_core::Points(x), nsh_core::Points(y));
                }
                if phase == TouchPhase::Move {
                    let history_size = input.pointer_history_size().min(128);
                    for h in 0..history_size {
                        let h_count = input.pointer_history_pointer_count(h).min(32);
                        let h_idx = if i < h_count
                            && input.pointer_history_pointer_id(i, h) as u32 == id
                        {
                            Some(i)
                        } else {
                            (0..h_count)
                                .find(|&idx| input.pointer_history_pointer_id(idx, h) as u32 == id)
                        };
                        let Some(h_idx) = h_idx else {
                            continue;
                        };
                        let h_page = nsh_core::Point::new(
                            nsh_core::Points(
                                input.pointer_history_window_x(h_idx, h) - origin.x as f32 / scale,
                            ),
                            nsh_core::Points(
                                input.pointer_history_window_y(h_idx, h) - origin.y as f32 / scale,
                            ),
                        );
                        let h_measured = input.pointer_history_pressure(h_idx, h);
                        let h_pressure = if h_measured.is_finite() && h_measured > 0.0 {
                            h_measured.min(1.0)
                        } else {
                            0.5
                        };
                        let (h_tilt_x, h_tilt_y) = if finger.point.pointer_type == PointerType::Pen
                        {
                            (
                                input.pointer_history_tilt_x(h_idx, h).clamp(-90.0, 90.0),
                                input.pointer_history_tilt_y(h_idx, h).clamp(-90.0, 90.0),
                            )
                        } else {
                            (0.0, 0.0)
                        };
                        let h_time = input.pointer_history_event_time(h) as f64 / 1_000_000.0;
                        finger
                            .point
                            .push_coalesced(h_page, h_pressure, h_tilt_x, h_tilt_y, h_time);
                    }
                }
            }
        }
        if phase == TouchPhase::Cancel {
            self.keyboard_tap = None;
        }
        let mut keyboard_dismissed_tap = false;
        if phase == TouchPhase::End
            && self
                .keyboard_tap
                .as_ref()
                .is_some_and(|tap| Some(tap.finger) == changed)
            && let Some(tap) = self.keyboard_tap.take()
        {
            let elapsed = self.timestamp - tap.started_at;
            if elapsed < KEYBOARD_TAP_HOLD_MS {
                if let Some(node) = tap.input.upgrade()
                    && let Some(input) = node.input.borrow().as_ref()
                {
                    input.focus(false)?;
                }
                if tap.consumes {
                    self.suppressed_keyboard_presses = tap.suppressed;
                    keyboard_dismissed_tap = true;
                }
            }
        }
        let mut activated = None;
        for finger in &mut self.fingers {
            finger.point.changed = matches!(phase, TouchPhase::Move | TouchPhase::Cancel)
                || changed == Some(finger.point.id);
            if phase == TouchPhase::Move && self.activated.is_none() {
                for (node, failed) in &mut finger.pans {
                    if *failed {
                        continue;
                    }
                    let Some(node) = node.upgrade() else {
                        *failed = true;
                        continue;
                    };
                    let decision = self.pan_tracker.decision(node.id).map(|(state, _)| state);
                    match decision {
                        Some(crate::input::pan::PanDecision::Failed) => *failed = true,
                        Some(crate::input::pan::PanDecision::Activated) => {
                            block(&node, true)?;
                            let mut ancestor = Some(node.clone());
                            while let Some(current) = ancestor {
                                self.suppressed_presses.push(current.id);
                                ancestor = current.parent_node.borrow().upgrade();
                            }
                            self.activated = Some(Rc::downgrade(&node));
                            activated = Some(node.id);
                            break;
                        }
                        Some(crate::input::pan::PanDecision::Waiting) | None => {}
                    }
                }
            }
        }
        if !self.fingers.is_empty() {
            let dispatch_phase = if keyboard_dismissed_tap {
                TouchPhase::Cancel
            } else {
                phase
            };
            root.control.dispatch_event(
                nsh_core::ROOT_ID,
                EventKind::Touch,
                EventPayload::Touch(Box::new(TouchEvent {
                    phase: dispatch_phase,
                    timestamp: self.timestamp,
                    modifiers: self.modifiers,
                    points: self.fingers.iter().map(|f| f.point.clone()).collect(),
                    activated,
                })),
            );
        }
        if phase == TouchPhase::End {
            if let Some(id) = changed {
                self.pan_tracker.up_or_cancel(id);
            }
            self.fingers.retain(|f| !f.point.changed);
        }
        if phase == TouchPhase::Cancel {
            self.pan_tracker.clear();
            self.fingers.clear()
        }
        if self.fingers.is_empty()
            && let Some(node) = self.activated.take().and_then(|n| n.upgrade())
        {
            block(&node, false)?;
        }
        Ok(())
    }
    pub(crate) fn press_allowed(&self, id: nsh_core::NodeId) -> bool {
        !self.suppressed_presses.contains(&id)
            && !self.suppressed_keyboard_presses.contains(&id)
            && !self
                .keyboard_tap
                .as_ref()
                .is_some_and(|tap| tap.consumes && tap.suppressed.contains(&id))
    }
    pub(crate) fn long_press_allowed(&self, id: nsh_core::NodeId) -> bool {
        !self.suppressed_presses.contains(&id)
    }
    pub(crate) fn cancel_keyboard_tap(&mut self) {
        self.keyboard_tap = None;
        self.suppressed_keyboard_presses.clear();
    }
    pub(crate) fn start_window_resize(
        &mut self,
        modal: &Rc<crate::navigation::modal::Modal>,
        edge: nsh_core::desktop::ResizeEdge,
        display_point: (f32, f32),
    ) {
        let Some((start_origin, start_size)) = modal.desktop_resize_anchor() else {
            return;
        };
        self.pending_window_drag = None;
        self.window_resize = Some(WindowResize {
            target: WindowResizeTarget::SubWindow(Rc::downgrade(modal)),
            edge,
            start_display: display_point,
            start_origin,
            start_size,
            last: display_point,
        });
    }
    pub(crate) fn start_main_window_resize(
        &mut self,
        edge: nsh_core::desktop::ResizeEdge,
        display_point: (f32, f32),
        start_origin: (f32, f32),
        start_size: (f32, f32),
    ) {
        self.pending_window_drag = None;
        self.window_resize = Some(WindowResize {
            target: WindowResizeTarget::MainWindow,
            edge,
            start_display: display_point,
            start_origin,
            start_size,
            last: display_point,
        });
    }
    pub(crate) fn window_resizing(&self) -> bool {
        self.window_resize.is_some()
    }
    pub(crate) fn move_window_resize(
        &mut self,
        owner: &Rc<Node>,
        display_point: (f32, f32),
    ) -> Result<bool> {
        let Some(mut resize) = self.window_resize.take() else {
            return Ok(false);
        };
        let step_dx = display_point.0 - resize.last.0;
        let step_dy = display_point.1 - resize.last.1;
        resize.last = display_point;
        match &resize.target {
            WindowResizeTarget::SubWindow(weak) => {
                let Some(modal) = weak.upgrade() else {
                    return Ok(false);
                };
                if step_dx.abs() > 0.01 || step_dy.abs() > 0.01 {
                    let total_dx = display_point.0 - resize.start_display.0;
                    let total_dy = display_point.1 - resize.start_display.1;
                    modal.desktop_resize_from(
                        resize.edge,
                        resize.start_origin,
                        resize.start_size,
                        total_dx,
                        total_dy,
                    )?;
                }
            }
            WindowResizeTarget::MainWindow => {
                if step_dx.abs() > 0.01 || step_dy.abs() > 0.01 {
                    let total_dx = display_point.0 - resize.start_display.0;
                    let total_dy = display_point.1 - resize.start_display.1;
                    let main = owner.main_window.borrow();
                    let min_w = main.min_size.map_or(1.0, |s| s.width.0.max(1.0));
                    let min_h = main.min_size.map_or(1.0, |s| s.height.0.max(1.0));
                    let max_w = main.max_size.map(|s| s.width.0);
                    let max_h = main.max_size.map(|s| s.height.0);
                    let aspect_ratio = main.aspect_ratio;
                    drop(main);
                    let (next_origin, next_size) = crate::services::desktop::apply_resize_delta(
                        resize.edge,
                        resize.start_origin,
                        resize.start_size,
                        total_dx,
                        total_dy,
                        (min_w, min_h),
                        (max_w, max_h),
                        aspect_ratio,
                    );
                    let frame = nsh_core::desktop::WindowFrame {
                        x: Some(nsh_core::Points(next_origin.0)),
                        y: Some(nsh_core::Points(next_origin.1)),
                        width: Some(nsh_core::Points(next_size.0)),
                        height: Some(nsh_core::Points(next_size.1)),
                        ..Default::default()
                    };
                    owner
                        .host
                        .desktop_command(&crate::services::desktop::wire_request_for(
                            None,
                            &nsh_core::desktop::WindowRequest::SetBounds(frame),
                        ))?;
                }
            }
        }
        self.window_resize = Some(resize);
        Ok(true)
    }
    pub(crate) fn end_window_resize(&mut self) {
        self.window_resize = None;
    }
    pub(crate) fn start_pending_window_drag(
        &mut self,
        start_window: (f32, f32),
        modal: Option<&Rc<crate::navigation::modal::Modal>>,
        is_main: bool,
    ) {
        self.pending_window_drag = Some(PendingWindowDrag {
            start_window,
            modal: modal.map(Rc::downgrade),
            is_main,
        });
    }
    pub(crate) fn move_pending_window_drag(
        &mut self,
        owner: &Rc<Node>,
        window_point: (f32, f32),
    ) -> Result<bool> {
        let Some(pending) = self.pending_window_drag.as_ref() else {
            return Ok(false);
        };
        if (window_point.0 - pending.start_window.0).hypot(window_point.1 - pending.start_window.1)
            < WINDOW_DRAG_THRESHOLD_VP
        {
            return Ok(false);
        }
        let pending = self.pending_window_drag.take().unwrap();
        if let Some(modal) = pending.modal.and_then(|m| m.upgrade()) {
            modal.desktop_start_moving()?;
            return Ok(true);
        }
        if pending.is_main {
            owner
                .host
                .desktop_command(&crate::services::desktop::WireCommand::StartMoving {
                    window_id: None,
                })?;
            return Ok(true);
        }
        Ok(false)
    }
    pub(crate) fn clear_pending_window_drag(&mut self) {
        self.pending_window_drag = None;
    }
    pub(crate) fn has_pending_window_drag(&self) -> bool {
        self.pending_window_drag.is_some()
    }
    pub(crate) fn capture_mouse_up(&mut self, targets: Vec<Weak<Node>>) {
        self.mouse_up_targets = targets;
    }
    pub(crate) fn take_mouse_up_targets(&mut self) -> Vec<Weak<Node>> {
        std::mem::take(&mut self.mouse_up_targets)
    }
    pub(crate) fn has_selection_gesture_for(&self, owner_id: nsh_core::NodeId) -> bool {
        self.selection.as_ref().is_some_and(|drag| {
            drag.owner
                .upgrade()
                .is_some_and(|owner| owner.id == owner_id)
        })
    }
    pub(crate) fn retarget_selection_owner(
        &mut self,
        from_id: nsh_core::NodeId,
        to_owner: &Rc<Node>,
    ) {
        let Some(drag) = self.selection.as_mut() else {
            return;
        };
        if !drag
            .owner
            .upgrade()
            .is_some_and(|owner| owner.id == from_id)
        {
            return;
        }
        drag.owner = Rc::downgrade(to_owner);
        if let Some(local) = drag.pointer
            && let Some(root) = to_owner.node_by_id(drag.root_id)
            && let Ok(Some(matrix)) = to_owner.input_in_root(&root)
            && let Some(point) = crate::render::geometry::local_point(&matrix.0, local)
        {
            drag.start = point;
        } else if !drag.moved {
            drag.moved = true;
        }
    }
    pub(crate) fn selection_started(&mut self, owner: &Rc<Node>, point: (f32, f32)) -> Result<()> {
        let Some(finger) = self.primary else {
            return Ok(());
        };
        let blocked = self.claim_selection(owner)?;
        self.selection = Some(SelectionDrag {
            owner: Rc::downgrade(owner),
            root_id: owner.key_surface_root().id,
            finger,
            start: point,
            moved: false,
            desktop: false,
            mouse_driven: false,
            pointer: None,
            frame_time: owner.animator.now(),
            blocked,
        });
        Ok(())
    }
    pub(crate) fn selection_dragging(&self, id: nsh_core::NodeId) -> bool {
        self.selection.as_ref().is_some_and(|drag| {
            drag.moved && drag.owner.upgrade().is_some_and(|owner| owner.id == id)
        })
    }
    pub(crate) fn selection_held(&self) -> bool {
        self.selection.is_some()
    }
    fn claim_selection(
        &mut self,
        owner: &Rc<Node>,
    ) -> Result<Vec<Weak<crate::scroll::controller::Scroller>>> {
        self.keyboard_tap = None;
        self.back = None;
        if !self.fingers.is_empty() {
            owner.control.dispatch_event(
                nsh_core::ROOT_ID,
                EventKind::Touch,
                EventPayload::Touch(Box::new(TouchEvent {
                    phase: TouchPhase::Cancel,
                    timestamp: self.timestamp,
                    modifiers: self.modifiers,
                    activated: None,
                    points: self
                        .fingers
                        .drain(..)
                        .map(|mut f| {
                            f.point.changed = true;
                            f.point.pressure = 0.0;
                            f.point.coalesced.clear();
                            f.point
                        })
                        .collect(),
                })),
            );
        }
        if let Some(old) = self.activated.take().and_then(|n| n.upgrade()) {
            block(&old, false)?;
        }
        let mut node = Some(owner.clone());
        let mut blocked = Vec::new();
        while let Some(current) = node {
            self.suppressed_presses.push(current.id);
            if let Some(scroll) = current.scroll.borrow().as_ref() {
                blocked.push(Rc::downgrade(scroll));
            }
            node = current.parent_node.borrow().upgrade();
        }
        if let Err(error) = block(owner, true) {
            for scroll in blocked.iter().filter_map(Weak::upgrade) {
                let _ = scroll.block(false);
            }
            return Err(error);
        }
        Ok(blocked)
    }
    fn keeps_selection_target(target: &Rc<Node>, root: &Rc<Node>) -> bool {
        let mut chain = Vec::new();
        let mut current = Some(target.clone());
        while let Some(node) = current {
            chain.push((
                node.kind,
                node.interaction.mask(),
                node.interaction.focusable_prop(),
            ));
            if node.id == root.id {
                break;
            }
            current = node.parent_node.borrow().upgrade();
        }
        nsh_core::input::keeps_selection(chain)
    }

    fn start_desktop_selection(
        &mut self,
        root: &Rc<Node>,
        local: (f32, f32),
        clicks: u32,
        finger: u32,
        mouse_driven: bool,
    ) -> Result<bool> {
        if let Some(old) = self.selection.take() {
            old.unblock()?;
        }
        let target = hit(root, local, &nsh_core::Matrix::IDENTITY)?;
        if let Some(target) = target.as_ref()
            && target.selectable()
            && let Some(point) = target
                .input_in_root(root)?
                .and_then(|m| crate::render::geometry::local_point(&m.0, local))
        {
            let extend = self.modifiers.shift;
            if target.selection_press(point.0, point.1, clicks, extend)? {
                let owner = target
                    .selected_text
                    .borrow()
                    .as_ref()
                    .and_then(Weak::upgrade);
                let owner = owner.unwrap_or_else(|| target.clone());
                let immediate = clicks >= 2 || extend;
                let blocked = if immediate {
                    self.claim_selection(&owner)?
                } else {
                    Vec::new()
                };
                self.selection = Some(SelectionDrag {
                    owner: Rc::downgrade(&owner),
                    root_id: root.id,
                    finger,
                    start: point,
                    moved: immediate,
                    desktop: true,
                    mouse_driven,
                    pointer: Some(local),
                    frame_time: owner.animator.now(),
                    blocked,
                });
                if immediate {
                    owner.selection_set_dragging(true)?;
                    owner.animator.track_selection(root);
                    return Ok(true);
                }
                // Plain single click passes through so links/buttons still fire onPress;
                // moving past the drag threshold claims the gesture below.
                return Ok(false);
            }
        }
        if !target
            .as_ref()
            .is_some_and(|node| Self::keeps_selection_target(node, root))
        {
            target
                .as_deref()
                .unwrap_or(root)
                .clear_visible_text_selection()?;
        }
        Ok(false)
    }
    fn finish_selection_drag(&mut self, drag: SelectionDrag, cancelled: bool) -> Result<bool> {
        let consumed = !drag.desktop || drag.moved;
        self.primary = None;
        drag.unblock()?;
        if let Some(owner) = drag.owner.upgrade() {
            if cancelled {
                owner.selection_clear()?;
            } else if drag.desktop {
                if owner.selection_area.borrow().is_some() {
                    owner.selection_set_dragging(false)?;
                }
            } else {
                owner.selection_set_dragging(false)?;
                owner.selection_menu_show(true)?;
            }
        }
        Ok(consumed)
    }
    pub(crate) fn selection_mouse_press(
        &mut self,
        root: &Rc<Node>,
        local: (f32, f32),
        clicks: u32,
        event_time_ns: i64,
    ) -> Result<bool> {
        self.modifiers = root.host.modifiers();
        if self
            .last_mouse_selection_time_ns
            .is_some_and(|t| crate::input::intercept::same_mouse_press_time(t, event_time_ns))
        {
            if let Some(drag) = self.selection.as_mut()
                && drag.desktop
                && drag.root_id == root.id
            {
                drag.mouse_driven = true;
                return Ok(drag.moved);
            }
            return Ok(false);
        }
        self.last_mouse_selection_time_ns = (event_time_ns != 0).then_some(event_time_ns);
        self.start_desktop_selection(root, local, clicks, 0, true)
    }
    pub(crate) fn selection_mouse_move(
        &mut self,
        root: &Rc<Node>,
        local: (f32, f32),
    ) -> Result<bool> {
        if self
            .selection
            .as_ref()
            .is_none_or(|d| !d.desktop || d.root_id != root.id)
        {
            return Ok(false);
        }
        let mut drag = self.selection.take().unwrap();
        let Some(owner) = drag.owner.upgrade() else {
            drag.unblock()?;
            return Ok(false);
        };
        if !owner.visible_in_tree() {
            return self.finish_selection_drag(drag, true);
        }
        drag.mouse_driven = true;
        drag.pointer = Some(local);
        if let Some(point) = owner
            .input_in_root(root)?
            .and_then(|m| crate::render::geometry::local_point(&m.0, local))
        {
            if !drag.moved && (point.0 - drag.start.0).hypot(point.1 - drag.start.1) > 4.0 {
                drag.moved = true;
                if drag.blocked.is_empty() {
                    drag.blocked = self.claim_selection(&owner)?;
                }
                owner.selection_mark_dragging(true);
                owner.selection_menu_show(false)?;
            }
            if drag.moved {
                owner.selection_extend(point)?;
                owner.animator.track_selection(root);
            }
        }
        let moved = drag.moved;
        self.selection = Some(drag);
        Ok(moved)
    }
    pub(crate) fn selection_mouse_release(&mut self, root: &Rc<Node>) -> Result<bool> {
        if self
            .selection
            .as_ref()
            .is_none_or(|d| !d.desktop || d.root_id != root.id)
        {
            return Ok(false);
        }
        let drag = self.selection.take().unwrap();
        self.finish_selection_drag(drag, false)
    }
    fn selection_input(
        &mut self,
        root: &Rc<Node>,
        input: &ArkUIInputEvent,
        phase: TouchPhase,
        _changed: Option<u32>,
        count: u32,
    ) -> Result<bool> {
        let is_mouse = is_mouse_pointer(input);
        if phase == TouchPhase::Start && count == 1 {
            let local = (input.pointer_x_by_index(0), input.pointer_y_by_index(0));
            let finger = input.pointer_id(0) as u32;
            if is_mouse {
                let event_time_ns = input.event_time();
                if self.last_mouse_selection_time_ns.is_some_and(|t| {
                    crate::input::intercept::same_mouse_press_time(t, event_time_ns)
                }) || self.selection.as_ref().is_some_and(|d| d.mouse_driven)
                {
                    if let Some(drag) = self.selection.as_mut()
                        && drag.root_id == root.id
                    {
                        drag.finger = finger;
                        return Ok(drag.moved);
                    }
                    return Ok(false);
                }
                self.last_mouse_selection_time_ns = (event_time_ns != 0).then_some(event_time_ns);
                return self.start_desktop_selection(root, local, self.clicks(), finger, false);
            }
            // A popup can consume the preceding contact's release.
            if let Some(old) = self.selection.take() {
                old.unblock()?;
            }
            let selected = root.selected_text.borrow().as_ref().and_then(Weak::upgrade);
            if let Some(owner) = selected {
                let point = owner
                    .input_in_root(root)?
                    .and_then(|m| crate::render::geometry::local_point(&m.0, local));
                if owner.visible_in_tree()
                    && let Some(point) = point
                    && owner.selection_handle(point)?
                {
                    let blocked = self.claim_selection(&owner)?;
                    owner.selection_set_dragging(true)?;
                    owner.selection_menu_show(false)?;
                    self.selection = Some(SelectionDrag {
                        owner: Rc::downgrade(&owner),
                        root_id: root.id,
                        finger,
                        start: point,
                        moved: true,
                        desktop: false,
                        mouse_driven: false,
                        pointer: Some(local),
                        frame_time: owner.animator.now(),
                        blocked,
                    });
                    owner.animator.track_selection(root);
                    return Ok(true);
                }
                let target = hit(root, local, &nsh_core::Matrix::IDENTITY)?;
                if owner.visible_in_tree()
                    && point.is_some()
                    && let Some(hit) = target.as_ref()
                    && hit.selection.range.get().is_some()
                {
                    self.suppressed_presses.push(hit.id);
                    owner.selection_menu_show(!owner.selection.menu.get())?;
                    return Ok(true);
                }
                if !target
                    .as_ref()
                    .is_some_and(|node| Self::keeps_selection_target(node, root))
                {
                    target
                        .as_deref()
                        .unwrap_or(root)
                        .clear_visible_text_selection()?;
                }
            }
        }
        let Some(mut drag) = self.selection.take() else {
            return Ok(false);
        };
        if drag.mouse_driven {
            if phase == TouchPhase::End && drag.root_id == root.id {
                return self.finish_selection_drag(drag, false);
            }
            let moved = drag.moved;
            self.selection = Some(drag);
            return Ok(moved);
        }
        let Some(owner) = drag.owner.upgrade() else {
            drag.unblock()?;
            return Ok(false);
        };
        let index = (0..count).find(|&i| input.pointer_id(i) as u32 == drag.finger);
        let cancelled = phase == TouchPhase::Cancel || count > 1 || !owner.visible_in_tree();
        if !cancelled && let Some(index) = index {
            let local = (
                input.pointer_x_by_index(index),
                input.pointer_y_by_index(index),
            );
            drag.pointer = Some(local);
            if let Some(point) = owner
                .input_in_root(root)?
                .and_then(|m| crate::render::geometry::local_point(&m.0, local))
            {
                let threshold = if drag.desktop { 4.0 } else { 8.0 };
                if !drag.moved
                    && phase == TouchPhase::Move
                    && (point.0 - drag.start.0).hypot(point.1 - drag.start.1) > threshold
                {
                    drag.moved = true;
                    if drag.desktop && drag.blocked.is_empty() {
                        drag.blocked = self.claim_selection(&owner)?;
                    }
                    owner.selection_mark_dragging(true);
                    owner.selection_menu_show(false)?;
                }
                if drag.moved && phase == TouchPhase::Move {
                    owner.selection_extend(point)?;
                    owner.animator.track_selection(root);
                }
            }
        }
        let consumed = !drag.desktop || drag.moved;
        if cancelled || phase == TouchPhase::End || index.is_none() {
            return self.finish_selection_drag(drag, cancelled);
        } else {
            self.selection = Some(drag);
        }
        Ok(consumed)
    }
    pub(crate) fn selection_tick(&mut self, root: &Rc<Node>, now: f64) -> Result<bool> {
        let Some(drag) = self.selection.as_mut().filter(|drag| drag.moved) else {
            return Ok(false);
        };
        let Some(owner) = drag.owner.upgrade() else {
            drag.unblock()?;
            self.selection = None;
            return Ok(false);
        };
        if !owner.visible_in_tree() || owner.selection_area.borrow().is_none() {
            let _ = owner.selection_set_dragging(false);
            drag.unblock()?;
            self.selection = None;
            return Ok(false);
        }
        let elapsed = now - drag.frame_time;
        drag.frame_time = now;
        let Some(pointer) = drag.pointer else {
            return Ok(false);
        };
        let mut parent = owner
            .selection_focus_node()?
            .or_else(|| owner.parent_node.borrow().upgrade());
        let mut scrolling = false;
        while let Some(node) = parent {
            if let Some(scroll) = node.scroll.borrow().as_ref()
                && let Some(point) = node
                    .input_in_root(root)?
                    .and_then(|matrix| crate::render::geometry::local_point(&matrix.0, pointer))
                && scroll.selection_scroll(point, elapsed)?
            {
                scrolling = true;
                break;
            }
            if node.id == root.id {
                break;
            }
            parent = node.parent_node.borrow().upgrade();
        }
        if let Some(point) = owner
            .input_in_root(root)?
            .and_then(|matrix| crate::render::geometry::local_point(&matrix.0, pointer))
        {
            owner.selection_extend(point)?;
        }
        Ok(scrolling)
    }
    fn back_input(
        &mut self,
        root: &Rc<Node>,
        input: &ArkUIInputEvent,
        phase: TouchPhase,
        changed: Option<u32>,
        count: u32,
    ) -> Result<bool> {
        if root.platform.get().os.is_desktop() || is_mouse_pointer(input) {
            return Ok(false);
        }
        if phase == TouchPhase::Start
            && count == 1
            && !root.interaction.mask().contains(EventKind::BackPress)
        {
            self.suppressed_presses.clear();
            let local = (input.pointer_x_by_index(0), input.pointer_y_by_index(0));
            let target = hit(root, local, &nsh_core::Matrix::IDENTITY)?;
            let mut parent = target.clone();
            while let Some(node) = parent {
                if let Some(screen) = node.screen.borrow().as_ref()
                    && let Some(matrix) = node.input_in_root(root)?
                    && let Some((x, _)) = crate::render::geometry::local_point(&matrix.0, local)
                    && screen.can_swipe(x)
                {
                    self.back = Some(BackSwipe {
                        screen: Rc::downgrade(screen),
                        target: target.as_ref().map_or_else(Weak::new, Rc::downgrade),
                        finger: input.pointer_id(0) as u32,
                        start: (
                            input.pointer_window_x_by_index(0),
                            input.pointer_window_y_by_index(0),
                        ),
                        local_x: x,
                        sign: if node.platform.get().rtl { -1.0 } else { 1.0 },
                        width: node.frame.get().width.max(1.0),
                        active: false,
                        last: (0.0, self.timestamp),
                        velocity: 0.0,
                    });
                    break;
                }
                parent = node.parent_node.borrow().upgrade();
            }
        }
        let Some(mut back) = self.back.take() else {
            return Ok(false);
        };
        let Some(screen) = back.screen.upgrade() else {
            return Ok(false);
        };
        let index = (0..count).find(|&index| input.pointer_id(index) as u32 == back.finger);
        let cancelled = phase == TouchPhase::Cancel
            || count != 1
            || index.is_none()
            || !screen.can_swipe(back.local_x);
        if cancelled {
            if back.active {
                screen.finish_swipe(false)?;
                if let Some(owner) = screen.owner() {
                    block(&owner, false)?;
                }
            }
            return Ok(back.active);
        }
        let index = index.unwrap();
        let dx = (input.pointer_window_x_by_index(index) - back.start.0) * back.sign;
        let dy = input.pointer_window_y_by_index(index) - back.start.1;
        if !back.active && phase == TouchPhase::Move {
            if dy.abs() > 8.0 && dy.abs() >= dx.abs() || dx < -8.0 {
                return Ok(false);
            }
            if dx > 8.0 && dx > dy.abs() {
                back.active = true;
                self.keyboard_tap = None;
                // Cancel the JS responder before claiming the native edge gesture.
                if !self.fingers.is_empty() {
                    root.control.dispatch_event(
                        nsh_core::ROOT_ID,
                        EventKind::Touch,
                        EventPayload::Touch(Box::new(TouchEvent {
                            phase: TouchPhase::Cancel,
                            timestamp: self.timestamp,
                            modifiers: self.modifiers,
                            activated: None,
                            points: self
                                .fingers
                                .iter()
                                .map(|finger| {
                                    let mut point = finger.point.clone();
                                    point.changed = true;
                                    point.pressure = 0.0;
                                    point.coalesced.clear();
                                    point
                                })
                                .collect(),
                        })),
                    );
                    self.fingers.clear();
                }
                let mut target = back.target.upgrade();
                while let Some(node) = target {
                    self.suppressed_presses.push(node.id);
                    target = node.parent_node.borrow().upgrade();
                }
                if let Some(owner) = screen.owner() {
                    block(&owner, true)?;
                }
            }
        }
        if back.active {
            let elapsed = self.timestamp - back.last.1;
            if elapsed > 0.0 && dx != back.last.0 {
                back.velocity = (dx - back.last.0) * 1000.0 / elapsed as f32;
                back.last = (dx, self.timestamp);
            }
            screen.swipe(dx)?;
            if phase == TouchPhase::End && changed == Some(back.finger) {
                let recent_velocity = if self.timestamp - back.last.1 <= 100.0 {
                    back.velocity
                } else {
                    0.0
                };
                screen.finish_swipe(crate::navigation::motion::complete_swipe(
                    dx,
                    back.width,
                    recent_velocity,
                ))?;
                if let Some(owner) = screen.owner() {
                    block(&owner, false)?;
                }
                return Ok(true);
            }
        }
        let consumed = back.active;
        if phase != TouchPhase::End {
            self.back = Some(back);
        }
        Ok(consumed)
    }
    fn start_keyboard_tap(
        &mut self,
        root: &Rc<Node>,
        target: &Rc<Node>,
        finger: u32,
        start: (f32, f32),
    ) -> bool {
        use nsh_core::KeyboardTaps;
        let mut parent = Some(target.clone());
        let mut handled = false;
        let mut policy = None;
        while let Some(node) = parent {
            if node.kind == nsh_core::ViewKind::Input {
                return false;
            }
            handled |= [EventKind::Press, EventKind::LongPress, EventKind::Touch]
                .into_iter()
                .any(|event| node.interaction.mask().contains(event) || node.text_listens(event));
            if let Some(scroll) = node.scroll.borrow().as_ref() {
                policy = Some(scroll.keyboard_taps());
                break;
            }
            parent = node.parent_node.borrow().upgrade();
        }
        let dismiss = match policy {
            Some(KeyboardTaps::Never) => true,
            Some(KeyboardTaps::Handled) => !handled,
            _ => false,
        };
        if !dismiss {
            return false;
        }
        let focused = root
            .dispatcher
            .upgrade()
            .and_then(|route| route.keyboard.lock().unwrap().input);
        let Some(input) = focused
            .and_then(|id| find(root, id))
            .filter(|node| node.input.borrow().is_some())
        else {
            return false;
        };
        let consumes =
            policy == Some(KeyboardTaps::Never) && root.platform.get().keyboard_height.0 > 0.0;
        self.keyboard_tap = Some(KeyboardTap {
            finger,
            start,
            started_at: self.timestamp,
            input: Rc::downgrade(&input),
            consumes,
            suppressed: Vec::new(),
        });
        consumes
    }
}
fn pointer_type_for(source: UIInputSourceType, tool: UIInputToolType) -> PointerType {
    let tool = match tool {
        UIInputToolType::Mouse => crate::input::intercept::InputTool::Mouse,
        UIInputToolType::Touchpad => crate::input::intercept::InputTool::Touchpad,
        UIInputToolType::Pen => crate::input::intercept::InputTool::Pen,
        _ => crate::input::intercept::InputTool::Other,
    };
    crate::input::intercept::resolve_pointer_type(source == UIInputSourceType::Mouse, tool)
}

fn is_mouse_pointer(input: &ArkUIInputEvent) -> bool {
    pointer_type_for(input.source_type, input.tool_type) == PointerType::Mouse
}

fn find(root: &Rc<Node>, id: nsh_core::NodeId) -> Option<Rc<Node>> {
    if root.id == id {
        return Some(root.clone());
    }
    root.children
        .borrow()
        .iter()
        .filter_map(Weak::upgrade)
        .find_map(|child| find(&child, id))
}
fn block(node: &Rc<Node>, blocked: bool) -> Result<()> {
    let mut node = Some(node.clone());
    while let Some(current) = node {
        if let Some(scroll) = current.scroll.borrow().as_ref() {
            scroll.block(blocked)?;
        }
        node = current.parent_node.borrow().upgrade();
    }
    Ok(())
}
fn window_root_pointer_events(node: &Node) -> Option<nsh_core::desktop::WindowPointerEvents> {
    if node.id == nsh_core::ROOT_ID {
        return Some(node.main_window.borrow().pointer_events);
    }
    let modal = node.modal.borrow();
    let modal = modal.as_ref()?;
    if modal.is_main_window_host() {
        Some(node.main_window.borrow().pointer_events)
    } else if modal.is_desktop_window() {
        Some(modal.desktop_pointer_events())
    } else {
        None
    }
}

/// Rectangles in `root`'s vp coordinates that receive pointer input for a
/// `"box-none"` desktop window (matching Linux `input::pointer_rects`).
pub(crate) fn pointer_rects(root: &Rc<Node>) -> Result<Vec<crate::services::desktop::WireBounds>> {
    use crate::render::geometry::{Rect, page_point};

    fn intersect(a: Rect, b: Option<Rect>) -> Option<Rect> {
        let Some(b) = b else {
            return (a.width > 0.0 && a.height > 0.0).then_some(a);
        };
        let x = a.x.max(b.x);
        let y = a.y.max(b.y);
        let r = (a.x + a.width).min(b.x + b.width);
        let bot = (a.y + a.height).min(b.y + b.height);
        (r > x && bot > y).then_some(Rect {
            x,
            y,
            width: r - x,
            height: bot - y,
        })
    }

    fn union(a: Rect, b: Rect) -> Rect {
        let x = a.x.min(b.x);
        let y = a.y.min(b.y);
        let r = (a.x + a.width).max(b.x + b.width);
        let bot = (a.y + a.height).max(b.y + b.height);
        Rect {
            x,
            y,
            width: (r - x).max(0.0),
            height: (bot - y).max(0.0),
        }
    }

    fn mapped_rect(matrix: &nsh_core::Matrix, r: Rect) -> Option<Rect> {
        let corners = [
            page_point(&matrix.0, (r.x, r.y))?,
            page_point(&matrix.0, (r.x + r.width, r.y))?,
            page_point(&matrix.0, (r.x, r.y + r.height))?,
            page_point(&matrix.0, (r.x + r.width, r.y + r.height))?,
        ];
        let min_x = corners.iter().map(|p| p.0).fold(f32::INFINITY, f32::min);
        let min_y = corners.iter().map(|p| p.1).fold(f32::INFINITY, f32::min);
        let max_x = corners
            .iter()
            .map(|p| p.0)
            .fold(f32::NEG_INFINITY, f32::max);
        let max_y = corners
            .iter()
            .map(|p| p.1)
            .fold(f32::NEG_INFINITY, f32::max);
        (max_x > min_x && max_y > min_y).then_some(Rect {
            x: min_x,
            y: min_y,
            width: max_x - min_x,
            height: max_y - min_y,
        })
    }

    fn collect(
        node: &Rc<Node>,
        root: &Rc<Node>,
        world: &nsh_core::Matrix,
        mut limit: Option<Rect>,
        out: &mut Vec<crate::services::desktop::WireBounds>,
    ) -> Result<()> {
        if !node.input_visible() {
            return Ok(());
        }
        let pointer = node.interaction.pointer_events();
        if pointer == PointerEvents::None {
            return Ok(());
        }
        let frame = node.frame.get();
        let slop = node.interaction.hit_slop();
        let slopped = Rect {
            x: -slop.left.0,
            y: -slop.top.0,
            width: frame.width + slop.left.0 + slop.right.0,
            height: frame.height + slop.top.0 + slop.bottom.0,
        };
        if let Some(clip) = node.style.borrow().clip_path() {
            let size = nsh_core::geometry::size(
                nsh_core::Points(frame.width),
                nsh_core::Points(frame.height),
            );
            let b = clip.bounds(size);
            let Some(mapped) = mapped_rect(world, Rect::from(b)) else {
                return Ok(());
            };
            match intersect(mapped, limit) {
                Some(next) => limit = Some(next),
                None => return Ok(()),
            }
        }
        let is_window_root = node.id == root.id || node.is_main_surface_modal();
        if !is_window_root
            && pointer != PointerEvents::BoxNone
            && let Some(mapped) = mapped_rect(world, slopped)
            && let Some(clipped) = intersect(mapped, limit)
        {
            out.push(crate::services::desktop::WireBounds {
                x: clipped.x,
                y: clipped.y,
                width: clipped.width,
                height: clipped.height,
            });
        }
        if pointer == PointerEvents::BoxOnly {
            return Ok(());
        }
        let child_box = if node.clips_children() {
            Some(Rect {
                x: 0.0,
                y: 0.0,
                width: frame.width,
                height: frame.height,
            })
        } else if nsh_core::input::laid_out(node.kind, node.id) {
            Some(match node.overflow.get() {
                Some(overflow) => union(slopped, overflow),
                None => slopped,
            })
        } else {
            None
        };
        if let Some(child_box) = child_box {
            let Some(mapped) = mapped_rect(world, child_box) else {
                return Ok(());
            };
            match intersect(mapped, limit) {
                Some(next) => limit = Some(next),
                None => return Ok(()),
            }
        }
        let plane = node.input_children_transform()?;
        for child in node
            .children
            .borrow()
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|child| {
                child.kind != nsh_core::ViewKind::Modal || child.is_main_surface_modal()
            })
        {
            let matrix = child.input_in_plane(&plane)?.mul(world);
            collect(&child, root, &matrix, limit, out)?;
        }
        Ok(())
    }

    let frame = root.frame.get();
    let root_limit = (frame.width > 0.0 && frame.height > 0.0).then_some(Rect {
        x: 0.0,
        y: 0.0,
        width: frame.width,
        height: frame.height,
    });
    let mut out = Vec::new();
    collect(
        root,
        root,
        &nsh_core::Matrix::IDENTITY,
        root_limit,
        &mut out,
    )?;
    Ok(out)
}

pub(crate) fn hit_app(root: &Rc<Node>, point: (f32, f32)) -> Result<bool> {
    Ok(hit(root, point, &nsh_core::Matrix::IDENTITY)?
        .is_some_and(|node| node.id != nsh_core::ROOT_ID))
}
pub(crate) fn hit(
    root: &Rc<Node>,
    point: (f32, f32),
    world: &nsh_core::Matrix,
) -> Result<Option<Rc<Node>>> {
    if !root.input_visible() {
        return Ok(None);
    }
    let window_pe = window_root_pointer_events(root);
    if window_pe == Some(nsh_core::desktop::WindowPointerEvents::None) {
        return Ok(None);
    }
    let mut pointer = root.interaction.pointer_events();
    if window_pe == Some(nsh_core::desktop::WindowPointerEvents::BoxNone)
        && pointer == PointerEvents::Auto
    {
        pointer = PointerEvents::BoxNone;
    }
    if pointer == PointerEvents::None {
        return Ok(None);
    }
    let Some((x, y)) = crate::render::geometry::local_point(&world.0, point) else {
        return Ok(None);
    };
    let frame = root.frame.get();
    let style = root.style.borrow();
    let size = nsh_core::geometry::size(
        nsh_core::Points(frame.width),
        nsh_core::Points(frame.height),
    );
    let pt = nsh_core::geometry::point(nsh_core::Points(x), nsh_core::Points(y));
    let area = nsh_core::input::hit_area(
        pt,
        size,
        root.interaction.hit_slop(),
        root.overflow.get().map(Into::into),
        root.clips_children(),
        nsh_core::input::laid_out(root.kind, root.id),
    )
    .clipped(style.clip_path(), pt, size);
    drop(style);
    if pointer != PointerEvents::BoxOnly && area.children {
        let plane = root.input_children_transform()?;
        // Sticky cells are raised above their siblings in the native tree.
        for priority in [true, false] {
            for child in root
                .children
                .borrow()
                .iter()
                .rev()
                .filter_map(Weak::upgrade)
                .filter(|child| {
                    child.kind != nsh_core::ViewKind::Modal || child.is_main_surface_modal()
                })
            {
                if child.input_priority() == priority {
                    let matrix = child.input_in_plane(&plane)?.mul(world);
                    if let Some(node) = hit(&child, point, &matrix)? {
                        return Ok(Some(node));
                    }
                }
            }
        }
    }
    Ok((area.in_slop && pointer != PointerEvents::BoxNone).then(|| root.clone()))
}
// Each native callback takes one short-lived borrow; the engine owns responder negotiation.
pub(crate) type State = RefCell<Touches>;
