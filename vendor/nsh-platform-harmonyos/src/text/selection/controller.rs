//! Surface-local text selection. UI callbacks consume owned geometry, never typography.
use std::{ops::Range, rc::Rc};

use ohos_drawing_binding::{Brush, Canvas, Point, Rect};

use super::area::{Area, project};
use crate::{
    interop::sdk::{Menu as ViewMenu, MenuAction as NativeViewAction, MenuItem as ViewAction},
    render::node::{Node, Result},
    text::{
        selection::layout::Layout,
        typography::{NativeText, argb},
    },
};

pub(crate) enum Command {
    Copy,
    SelectAll,
    Clear,
    Extend(
        nsh_core::selection::Movement,
        nsh_core::selection::Direction,
    ),
}
impl Node {
    fn selection_layout<T>(&self, f: impl FnOnce(&Layout) -> T) -> Option<T> {
        let raster = self.raster.borrow();
        let layout = raster
            .as_ref()?
            .0
            .downcast_ref::<NativeText>()?
            .selection_layout(&self.fonts)?;
        Some(f(layout))
    }
    pub(crate) fn selectable(&self) -> bool {
        let raster = self.raster.borrow();
        let Some(text) = raster
            .as_ref()
            .and_then(|r| r.0.downcast_ref::<NativeText>())
        else {
            return false;
        };
        if !text.can_select() {
            return false;
        }
        if text.selectable || self.interaction.selectable_view() {
            return true;
        }
        let mut parent = self.parent_node.borrow().upgrade();
        while let Some(node) = parent {
            if node.interaction.selectable_view() {
                return true;
            }
            parent = node.parent_node.borrow().upgrade();
        }
        false
    }
    pub(crate) fn has_selectable_ancestor(&self) -> bool {
        if self.interaction.selectable_view() {
            return true;
        }
        let mut parent = self.parent_node.borrow().upgrade();
        while let Some(node) = parent {
            if node.interaction.selectable_view() {
                return true;
            }
            parent = node.parent_node.borrow().upgrade();
        }
        false
    }
    pub(crate) fn selection_configure(self: &Rc<Self>) -> Result<()> {
        if self.raster.borrow().is_some() {
            if self.has_selection() {
                self.ensure_wrapper()?;
            }
            self.set_events(self.interaction.mask())?;
        }
        for child in self
            .children
            .borrow()
            .iter()
            .filter_map(std::rc::Weak::upgrade)
        {
            child.selection_configure()?;
        }
        Ok(())
    }
    pub(crate) fn has_selection(&self) -> bool {
        self.selection_area
            .borrow()
            .as_ref()
            .is_some_and(|a| !a.model.is_empty())
    }
    pub(crate) fn has_selection_anchor(&self) -> bool {
        self.selection_area
            .borrow()
            .as_ref()
            .is_some_and(|a| a.model != nsh_core::selection::SelectionModel::default())
    }
    fn sync_keyboard_selection(&self) {
        if let Some(route) = self.dispatcher.upgrade() {
            let mut keyboard = route.keyboard.lock().unwrap();
            if self.has_selection() {
                keyboard.selection = Some(self.id);
            } else if keyboard.selection == Some(self.id) {
                keyboard.selection = None;
            }
            if self.has_selection_anchor() {
                keyboard.selection_anchor = Some(self.id);
            } else if keyboard.selection_anchor == Some(self.id) {
                keyboard.selection_anchor = None;
            }
        }
    }
    fn has_active_selection_gesture(&self) -> bool {
        match self.touches.try_borrow() {
            Ok(touches) => touches.has_selection_gesture_for(self.id),
            Err(_) => true,
        }
    }
    fn selection_rehome_target(&self) -> Option<Rc<Node>> {
        self.selection_area
            .borrow()
            .as_ref()
            .and_then(|a| a.area_root())
            .filter(|area_root| {
                area_root.id != self.id
                    && area_root.active.get()
                    && !area_root.pending_delete.get()
                    && !area_root.is_leaving()
                    && !area_root.retained.get()
                    && (area_root.selectable() || area_root.interaction.selectable_view())
            })
    }
    fn rehome_selection_to(&self, area_root: Rc<Node>) -> Result<Rc<Node>> {
        let area = self.selection_area.borrow_mut().take();
        *area_root.selection_area.borrow_mut() = area;
        *self.selected_text.borrow_mut() = Some(Rc::downgrade(&area_root));
        area_root
            .selection
            .desktop
            .set(self.selection.desktop.replace(false));
        self.selection.menu.set(false);
        if let Some(route) = area_root.dispatcher.upgrade() {
            let mut keyboard = route.keyboard.lock().unwrap();
            if area_root.has_selection() {
                keyboard.selection = Some(area_root.id);
            } else if keyboard.selection == Some(self.id) {
                keyboard.selection = None;
            }
            if area_root.has_selection_anchor() {
                keyboard.selection_anchor = Some(area_root.id);
            } else if keyboard.selection_anchor == Some(self.id) {
                keyboard.selection_anchor = None;
            }
        }
        if let Ok(mut touches) = area_root.touches.try_borrow_mut() {
            touches.retarget_selection_owner(self.id, &area_root);
        }
        self.selection_clear_local()?;
        if !area_root.selection.desktop.get() && area_root.has_selection() {
            area_root.ensure_wrapper()?;
        }
        Ok(area_root)
    }
    pub(crate) fn selection_refresh(&self) -> Result<()> {
        if !self.active.get()
            || self.pending_delete.get()
            || self.is_leaving()
            || self.retained.get()
            || !(self.selectable() || self.interaction.selectable_view())
        {
            let keep_anchor = self.has_selection()
                || (self.selection.desktop.get() && self.has_selection_anchor())
                || self.has_active_selection_gesture();
            if keep_anchor && let Some(area_root) = self.selection_rehome_target() {
                let area_root = self.rehome_selection_to(area_root)?;
                return area_root.selection_refresh();
            }
            return self.selection_clear();
        }
        if !self.visible_in_tree() {
            // Preserve selection across covered navigation screens; only hide the
            // native floating menu until this screen returns to the top.
            return self.update_wrapper();
        }
        if let Some(area) = self.selection_area.borrow_mut().as_mut() {
            area.update(self, |_, _, _| {})?;
        }
        if (!self.has_selection_anchor()
            || (!self.has_selection() && !self.selection.desktop.get()))
            && !self.has_active_selection_gesture()
        {
            return self.selection_clear();
        }
        self.sync_keyboard_selection();
        self.update_wrapper()
    }
    fn selection_range(&self) -> Option<Range<usize>> {
        self.selection.range.get().map(|(start, end)| start..end)
    }
    pub(crate) fn clear_text_selection(&self) -> Result<()> {
        let old = self
            .selected_text
            .borrow_mut()
            .take()
            .and_then(|n| n.upgrade());
        if let Some(old) = old {
            old.selection_clear()?;
        }
        Ok(())
    }
    pub(crate) fn clear_visible_text_selection(&self) -> Result<()> {
        let old = self
            .selected_text
            .borrow()
            .as_ref()
            .and_then(|n| n.upgrade());
        let Some(old) = old else {
            return Ok(());
        };
        let hosted_main = self
            .dispatcher
            .upgrade()
            .and_then(|route| route.keyboard.lock().unwrap().hosted_main_window);
        if old.visible_in_tree()
            && super::state::normalize_desktop_window(old.key_window_id(), hosted_main)
                == super::state::normalize_desktop_window(self.key_window_id(), hosted_main)
        {
            self.clear_text_selection()?;
        }
        Ok(())
    }
    pub(crate) fn selection_deactivate(&self) -> Result<()> {
        let has_selection = self.has_selection();
        let owns_area = self.selection_area.borrow().is_some();
        let keep_anchor = has_selection
            || (self.selection.desktop.get() && self.has_selection_anchor())
            || self.has_active_selection_gesture();
        let rehome_target = if owns_area {
            self.selection_rehome_target()
        } else {
            None
        };
        match super::state::deactivate_action(keep_anchor, owns_area, rehome_target.is_some()) {
            super::state::DeactivateAction::ClearLocal => self.selection_clear_local(),
            super::state::DeactivateAction::RehomeToAreaRoot => {
                let area_root =
                    self.rehome_selection_to(rehome_target.expect("rehome target checked"))?;
                area_root.update_wrapper()
            }
            super::state::DeactivateAction::ClearAll => self.selection_clear(),
        }
    }
    pub(crate) fn selection_clear(&self) -> Result<()> {
        if self.selection.range.get().is_none() && self.selection_area.borrow().is_none() {
            return Ok(());
        }
        let owner = self
            .selected_text
            .borrow_mut()
            .take()
            .and_then(|n| n.upgrade());
        let owner = owner.as_deref().unwrap_or(self);
        if let Some(mut area) = owner.selection_area.borrow_mut().take() {
            area.clear(owner)?;
        }
        if let Some(route) = owner.dispatcher.upgrade() {
            let mut keyboard = route.keyboard.lock().unwrap();
            keyboard.selection = None;
            keyboard.selection_anchor = None;
        }
        owner.selection.menu.set(false);
        owner.selection.desktop.set(false);
        owner.selection_clear_local()?;
        owner.update_wrapper()
    }
    pub(crate) fn selection_clear_local(&self) -> Result<()> {
        if self.selection.range.take().is_some() {
            self.selection.invalidate_menu();
            self.selection.handles.set([false; 2]);
            *self.selection.geometry.borrow_mut() = Default::default();
            self.invalidate_paint()?;
        }
        Ok(())
    }
    pub(crate) fn selection_begin(self: &Rc<Self>, x: f32, y: f32) -> Result<bool> {
        if !self.selectable()
            || !self.visible_in_tree()
            || self.accessibility_state.spec.borrow().state.disabled
        {
            return Ok(false);
        }
        self.clear_text_selection()?;
        let mut area = Area::new(&Area::root(self));
        area.update(self, |model, texts, matrix| {
            model.select_word_at(texts, project(matrix, (x, y)));
        })?;
        if area.model.is_empty() {
            return Ok(false);
        }
        *self.selection_area.borrow_mut() = Some(area);
        *self.selected_text.borrow_mut() = Some(Rc::downgrade(self));
        self.selection.desktop.set(false);
        self.sync_keyboard_selection();
        self.ensure_wrapper()?;
        self.selection_menu_show(true)?;
        self.touches.borrow_mut().selection_started(self, (x, y))?;
        Ok(true)
    }
    pub(crate) fn selection_press(
        self: &Rc<Self>,
        x: f32,
        y: f32,
        clicks: u32,
        extend: bool,
    ) -> Result<bool> {
        if !self.selectable()
            || !self.visible_in_tree()
            || self.accessibility_state.spec.borrow().state.disabled
        {
            return Ok(false);
        }
        let target_root = Area::root(self);
        if extend {
            let existing = self
                .selected_text
                .borrow()
                .as_ref()
                .and_then(std::rc::Weak::upgrade)
                .filter(|existing| Rc::ptr_eq(&Area::root(existing), &target_root));
            if let Some(existing) = existing {
                let updated = {
                    let mut slot = existing.selection_area.borrow_mut();
                    if let Some(area) = slot.as_mut() {
                        existing.selection.desktop.set(true);
                        existing.selection.menu.set(false);
                        area.update(self, |model, texts, matrix| {
                            model.press(texts, project(matrix, (x, y)), clicks, true);
                        })?;
                        true
                    } else {
                        false
                    }
                };
                if updated {
                    existing.sync_keyboard_selection();
                    existing.update_wrapper()?;
                    return Ok(true);
                }
            }
        }
        self.clear_text_selection()?;
        let mut area = Area::new(&target_root);
        area.update(self, |model, texts, matrix| {
            model.press(texts, project(matrix, (x, y)), clicks, false);
        })?;
        *self.selection_area.borrow_mut() = Some(area);
        *self.selected_text.borrow_mut() = Some(Rc::downgrade(self));
        self.selection.desktop.set(true);
        self.selection.menu.set(false);
        self.sync_keyboard_selection();
        self.update_wrapper()?;
        Ok(true)
    }
    pub(crate) fn selection_select_all_target(self: &Rc<Self>, desktop: bool) -> Result<bool> {
        if !(self.selectable() || self.interaction.selectable_view())
            || !self.visible_in_tree()
            || self.accessibility_state.spec.borrow().state.disabled
        {
            return Ok(false);
        }
        let target_root = Area::root(self);
        self.clear_text_selection()?;
        let mut area = Area::new(&target_root);
        area.update(self, |model, texts, _| {
            model.select_all(texts);
        })?;
        if area.model.is_empty() {
            return Ok(false);
        }
        *self.selection_area.borrow_mut() = Some(area);
        *self.selected_text.borrow_mut() = Some(Rc::downgrade(self));
        self.selection.desktop.set(desktop);
        self.selection.menu.set(false);
        self.sync_keyboard_selection();
        if !desktop {
            self.ensure_wrapper()?;
        }
        self.update_wrapper()?;
        Ok(true)
    }
    pub(crate) fn selection_set(&self, range: Range<usize>) -> Result<()> {
        if self.selection.range.get() == Some((range.start, range.end)) {
            return Ok(());
        }
        {
            let mut geometry = self.selection.geometry.borrow_mut();
            if self
                .selection_layout(|l| l.geometry(range.clone(), &mut geometry))
                .is_none()
            {
                return Ok(());
            }
        }
        self.selection.invalidate_menu();
        self.selection.range.set(Some((range.start, range.end)));
        self.invalidate_paint()?;
        Ok(())
    }
    pub(crate) fn selection_extend(&self, point: (f32, f32)) -> Result<()> {
        if let Some(area) = self.selection_area.borrow_mut().as_mut() {
            area.update(self, |model, texts, matrix| {
                model.drag(texts, project(matrix, point));
            })?;
        }
        self.sync_keyboard_selection();
        self.update_wrapper()
    }
    pub(crate) fn selection_mark_dragging(&self, dragging: bool) {
        if let Some(area) = self.selection_area.borrow_mut().as_mut() {
            area.mark_dragging(dragging);
        }
    }
    pub(crate) fn selection_set_dragging(&self, dragging: bool) -> Result<()> {
        if let Some(area) = self.selection_area.borrow_mut().as_mut() {
            area.set_dragging(self, dragging)?;
        }
        Ok(())
    }
    pub(crate) fn selection_handle(&self, point: (f32, f32)) -> Result<bool> {
        let mut area = self.selection_area.borrow_mut();
        let Some(area) = area.as_mut() else {
            return Ok(false);
        };
        let handle = area
            .handles(self)?
            .into_iter()
            .filter_map(|(handle, (x, top, bottom))| {
                let dx = point.0 - x;
                let dy = point.1 - (bottom + 5.0);
                (dx.abs() <= 22.0 && point.1 >= top - 12.0 && dy.abs() <= 28.0).then_some((
                    dx * dx + dy * dy,
                    handle,
                    (x, bottom),
                ))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0));
        let Some((_, handle, at)) = handle else {
            return Ok(false);
        };
        area.update(self, |model, texts, matrix| {
            model.move_handle(texts, handle, project(matrix, at));
        })?;
        Ok(true)
    }
    pub(crate) fn selection_menu_show(&self, visible: bool) -> Result<()> {
        if visible && self.has_selection() {
            if !self.selection.open_menu(true) {
                return Ok(());
            }
        } else {
            self.selection.menu.set(false);
        }
        self.update_wrapper()
    }
    pub(crate) fn selection_menu(&self) -> Option<ViewMenu> {
        // A selectable block keeps its hidden menu; disabling selection removes its actions.
        if !self.selectable() && !self.has_selection() {
            return None;
        }
        let anchor = self
            .selection_area
            .borrow()
            .as_ref()
            .and_then(|a| a.handles(self).ok())
            .and_then(|h| h.first().map(|(_, p)| (p.0, p.1)))
            .unwrap_or((0.0, 0.0));
        Some(ViewMenu {
            generation: self.selection.generation.get().max(1),
            visible: self.selection.menu.get()
                && self.has_selection()
                && !self.accessibility_state.spec.borrow().state.disabled
                && self.visible_in_tree(),
            x: anchor.0.clamp(-16384.0, 16384.0) as f64,
            y: anchor.1.clamp(-16384.0, 16384.0) as f64,
            items: {
                let (copy_label, select_all_label) =
                    localized_selection_labels(self.spoken_locale().as_str());
                vec![
                    ViewAction {
                        kind: "action".into(),
                        name: "copy".into(),
                        label: copy_label.into(),
                    },
                    ViewAction {
                        kind: "action".into(),
                        name: "select-all".into(),
                        label: select_all_label.into(),
                    },
                ]
            },
        })
    }
    pub(crate) fn selection_action(&self, event: &NativeViewAction) -> Result<bool> {
        if !self.visible_in_tree()
            || self.accessibility_state.spec.borrow().state.disabled
            || event.generation != Some(self.selection.generation.get())
        {
            return Ok(false);
        }
        if !self.has_selection() {
            return Ok(false);
        }
        match event.kind.as_deref() {
            Some("menu-dismiss") => {
                self.selection.menu.set(false);
                self.update_wrapper()?;
            }
            Some("menu") if event.action == "copy" => {
                self.selection_command(Command::Copy)?;
            }
            Some("menu") if event.action == "select-all" => {
                self.selection_command(Command::SelectAll)?;
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
    pub(crate) fn selection_focus_node(&self) -> Result<Option<Rc<Node>>> {
        let area = self.selection_area.borrow();
        let Some(area) = area.as_ref() else {
            return Ok(None);
        };
        area.focus_node()
    }
    pub(crate) fn selection_command(&self, command: Command) -> Result<()> {
        if !self.visible_in_tree() || self.accessibility_state.spec.borrow().state.disabled {
            return Ok(());
        }
        if !self.has_selection_anchor() {
            return Ok(());
        }
        match command {
            Command::Copy => {
                if !self.has_selection() {
                    return Ok(());
                }
                let (text, html) = self
                    .selection_area
                    .borrow()
                    .as_ref()
                    .map(|a| a.selected())
                    .transpose()?
                    .unwrap_or_default();
                if !text.is_empty() {
                    self.host.system.copy_clipboard(text, html)?;
                }
                if !self.selection.desktop.get() {
                    self.selection_clear()?;
                }
            }
            Command::SelectAll => {
                if let Some(area) = self.selection_area.borrow_mut().as_mut() {
                    area.update(self, |model, texts, _| {
                        model.select_all(texts);
                    })?;
                }
                self.sync_keyboard_selection();
                self.selection_menu_show(false)?;
            }
            Command::Clear => {
                if !self.has_selection() {
                    return Ok(());
                }
                self.selection_clear()?;
            }
            Command::Extend(movement, direction) => {
                let (area_root, caret) = {
                    let mut slot = self.selection_area.borrow_mut();
                    let Some(area) = slot.as_mut() else {
                        return Ok(());
                    };
                    let root = area.area_root();
                    let caret = area.extend(self, movement, direction)?;
                    (root, caret)
                };
                self.sync_keyboard_selection();
                self.update_wrapper()?;
                if let (Some(area_root), Some((focus_node, caret))) = (area_root, caret) {
                    reveal_caret(&area_root, &focus_node, caret)?;
                }
            }
        }
        Ok(())
    }
    pub(crate) fn draw_selection(&self, canvas: &Canvas, handles: bool) {
        if self.selection_range().is_none() {
            return;
        }
        let content = self.content.get();
        let color = self
            .raster
            .borrow()
            .as_ref()
            .and_then(|r| r.0.downcast_ref::<NativeText>())
            .and_then(|r| r.selection_color)
            .unwrap_or(nsh_core::Color(0x007aff55));
        let mut brush = Brush::new();
        brush.set_color(argb(if handles {
            nsh_core::Color(color.0 | 0xff)
        } else {
            color
        }));
        brush.set_anti_alias(true);
        canvas.attach_brush(&brush);
        let geometry = self.selection.geometry.borrow();
        if handles {
            if self
                .selected_text
                .borrow()
                .as_ref()
                .and_then(std::rc::Weak::upgrade)
                .is_some_and(|owner| owner.selection.desktop.get())
            {
                canvas.detach_brush();
                return;
            }
            if let Some(edges) = geometry.handles {
                for (index, (x, top, bottom)) in edges.into_iter().enumerate() {
                    if !self.selection.handles.get()[index] {
                        continue;
                    }
                    let x = (content.x + x) * self.scale.get();
                    let top = (content.y + top) * self.scale.get();
                    let bottom = (content.y + bottom) * self.scale.get();
                    canvas.draw_rect(&Rect::new(
                        x - self.scale.get(),
                        top,
                        x + self.scale.get(),
                        bottom,
                    ));
                    canvas.draw_circle(
                        &Point::new(x, bottom + 5.0 * self.scale.get()),
                        5.0 * self.scale.get(),
                    );
                }
            }
        } else {
            for r in &geometry.rectangles {
                canvas.draw_rect(&Rect::new(
                    (content.x + r[0]) * self.scale.get(),
                    (content.y + r[1]) * self.scale.get(),
                    (content.x + r[2]) * self.scale.get(),
                    (content.y + r[3]) * self.scale.get(),
                ));
            }
        }
        canvas.detach_brush();
    }
}

fn reveal_caret(
    area_root: &Rc<Node>,
    focus_node: &Rc<Node>,
    caret: nsh_core::Bounds<nsh_core::Points>,
) -> Result<()> {
    let caret_rect = [
        caret.origin.x.0,
        caret.origin.y.0,
        caret.origin.x.0 + caret.size.width.0,
        caret.origin.y.0 + caret.size.height.0,
    ];
    let mut current = Some(focus_node.clone());
    while let Some(node) = current {
        let next = node.parent_node.borrow().upgrade();
        if let Some(scroll) = node.scroll.borrow().as_ref() {
            let local_bounds = if let Some(matrix) = area_root.input_in_root(&node)? {
                crate::render::composition::geometry::Bounds(caret_rect)
                    .transformed(matrix)
                    .map(|b| b.0)
            } else if let Some(matrix) = node.input_in_root(area_root)? {
                let tl =
                    crate::render::geometry::local_point(&matrix.0, (caret_rect[0], caret_rect[1]));
                let br =
                    crate::render::geometry::local_point(&matrix.0, (caret_rect[2], caret_rect[3]));
                tl.zip(br)
                    .map(|(a, b)| [a.0.min(b.0), a.1.min(b.1), a.0.max(b.0), a.1.max(b.1)])
            } else {
                None
            };
            if let Some([left, top, right, bottom]) = local_bounds {
                let (vw, vh) = scroll.current_viewport();
                let dx = if left < 0.0 {
                    left
                } else if right > vw {
                    right - vw
                } else {
                    0.0
                };
                let dy = if top < 0.0 {
                    top
                } else if bottom > vh {
                    bottom - vh
                } else {
                    0.0
                };
                if dx != 0.0 || dy != 0.0 {
                    scroll.host_scroll_by(dx, dy, false)?;
                }
            }
        }
        current = next;
    }
    Ok(())
}

fn localized_selection_labels(locale: &str) -> (&'static str, &'static str) {
    let lang = locale
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    match lang.as_str() {
        "zh" => ("复制", "全选"),
        "ja" => ("コピー", "すべて選択"),
        "ko" => ("복사", "전체 선택"),
        "es" => ("Copiar", "Seleccionar todo"),
        "fr" => ("Copier", "Tout sélectionner"),
        "de" => ("Kopieren", "Alles auswählen"),
        _ => ("Copy", "Select All"),
    }
}
