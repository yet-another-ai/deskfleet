//! The core selection model over mounted text recordings, in an area's coordinates.
use std::{
    rc::{Rc, Weak},
    sync::Arc,
};

use nsh_core::{
    AttributedText, Bounds, Matrix, Point, Points, Size,
    selection::{
        Direction, KeptRows, Movement, SelectionModel, SelectionTexts, end_fields, marker_of,
        reading_order, reorder,
    },
};

use crate::{
    render::{
        geometry::{Rect, local_point},
        node::{Node, Result},
    },
    text::typography::NativeText,
};

struct Item {
    node: Rc<Node>,
    text: Arc<NativeText>,
    frame: Bounds<Points>,
    matrix: Matrix,
    content: Rect,
    continues: bool,
    marker: Option<String>,
    document_line: Option<u32>,
}
pub(crate) struct Texts(Vec<Item>, Option<nsh_core::selection::SelectionDocument>);
type HandleEdge = (nsh_core::selection::Handle, (f32, f32, f32));
impl SelectionTexts for Texts {
    fn len(&self) -> usize {
        self.0.len()
    }
    fn content(&self, i: usize) -> &str {
        &self.0[i].text.text
    }
    fn copied(&self, i: usize, range: std::ops::Range<u32>) -> String {
        self.0[i].text.source.copied_text(range)
    }
    fn attributed(&self, i: usize) -> Option<&AttributedText> {
        Some(&self.0[i].text.source)
    }
    fn frame(&self, i: usize) -> Bounds<Points> {
        self.0[i].frame
    }
    fn key(&self, i: usize) -> u64 {
        u64::from(self.0[i].node.id)
    }
    fn continues(&self, i: usize) -> bool {
        self.0[i].continues
    }
    fn marker(&self, i: usize) -> Option<&str> {
        self.0[i].marker.as_deref()
    }
    fn document(&self) -> Option<nsh_core::selection::SelectionDocument> {
        self.1.clone()
    }
    fn document_line(&self, i: usize) -> Option<u32> {
        self.0[i].document_line
    }
    fn range_bounds(&self, i: usize, range: std::ops::Range<u32>) -> Option<Bounds<Points>> {
        let item = &self.0[i];
        let layout = item.text.selection_layout(&item.node.fonts)?;
        let clusters = layout.clusters(range);
        let mut union: Option<[f32; 4]> = None;
        for region in layout.rectangles(clusters) {
            let r = region.bounds;
            let Some(bounds) = crate::render::composition::geometry::Bounds([
                item.content.x + r[0],
                item.content.y + r[1],
                item.content.x + r[2],
                item.content.y + r[3],
            ])
            .transformed(item.matrix) else {
                continue;
            };
            let [l, t, ri, b] = bounds.0;
            union = Some(match union {
                Some([ul, ut, ur, ub]) => [ul.min(l), ut.min(t), ur.max(ri), ub.max(b)],
                None => [l, t, ri, b],
            });
        }
        let [l, t, r, b] = union?;
        Some(Bounds::new(
            Point::new(Points(l), Points(t)),
            Size::new(Points((r - l).max(0.0)), Points((b - t).max(0.0))),
        ))
    }
    fn offset_at(&self, i: usize, point: Point<Points>) -> u32 {
        let item = &self.0[i];
        let Some(point) = local_point(&item.matrix.0, (point.x.0, point.y.0)) else {
            return 0;
        };
        item.text
            .selection_layout(&item.node.fonts)
            .and_then(|l| {
                l.boundary((point.0 - item.content.x, point.1 - item.content.y))
                    .map(|b| l.utf16(b))
            })
            .unwrap_or(0)
    }
}
impl Texts {
    fn collect(area: &Rc<Node>) -> Result<Self> {
        type Chrome = Option<(String, Bounds<Points>)>;
        fn walk(
            node: &Rc<Node>,
            matrix: Matrix,
            items: &mut Vec<Item>,
            chrome: &mut Chrome,
        ) -> Result<()> {
            if !node.input_visible() {
                return Ok(());
            }
            let content = node.content.get();
            if let Some(text) = node
                .raster
                .borrow()
                .as_ref()
                .and_then(|t| t.0.clone().downcast::<NativeText>().ok())
                && let Some(bounds) = crate::render::composition::geometry::Bounds([
                    content.x,
                    content.y,
                    content.x + content.width,
                    content.y + content.height,
                ])
                .transformed(matrix)
            {
                let [x, y, right, bottom] = bounds.0;
                let frame = Bounds::new(
                    Point::new(Points(x), Points(y)),
                    Size::new(Points(right - x), Points(bottom - y)),
                );
                if text.source.selectable == Some(false) {
                    *chrome = Some((text.text.to_string(), frame));
                } else if text.can_select() && text.selection_layout(&node.fonts).is_some() {
                    items.push(Item {
                        node: node.clone(),
                        text,
                        frame,
                        matrix,
                        content,
                        continues: node.interaction.continues_text(),
                        marker: marker_of(chrome.take().as_ref(), frame),
                        document_line: node.interaction.document_line(),
                    });
                }
            }
            let start = items.len();
            let mut runs = Vec::new();
            let plane = node.input_children_transform()?.mul(&matrix);
            for child in node.children.borrow().iter().filter_map(Weak::upgrade) {
                let from = items.len();
                walk(&child, child.input_in_plane(&plane)?, items, chrome)?;
                runs.push((child.frame.get().into(), from..items.len()));
            }
            if let Some(order) = reading_order(&runs) {
                reorder(items, start, &order);
            }
            Ok(())
        }
        let mut items = Vec::new();
        walk(area, Matrix::IDENTITY, &mut items, &mut None)?;
        Ok(Self(items, area.interaction.selection_document()))
    }
}

pub(crate) struct Area {
    root: Weak<Node>,
    pub(crate) model: SelectionModel,
    members: Vec<Weak<Node>>,
    kept: KeptRows,
    reported: String,
    reported_ends: Option<[(u64, u32); 2]>,
    dragging: bool,
    reported_dragging: bool,
}
impl Area {
    pub(crate) fn root(node: &Rc<Node>) -> Rc<Node> {
        let mut area = node.clone();
        let mut parent = Some(node.clone());
        while let Some(node) = parent {
            if node.interaction.selectable_view() {
                area = node.clone();
            }
            parent = node.parent_node.borrow().upgrade();
        }
        area
    }
    pub(crate) fn new(root: &Rc<Node>) -> Self {
        Self {
            root: Rc::downgrade(root),
            model: SelectionModel::new(),
            members: Vec::new(),
            kept: KeptRows::default(),
            reported: String::new(),
            reported_ends: None,
            dragging: false,
            reported_dragging: false,
        }
    }
    pub(crate) fn mark_dragging(&mut self, dragging: bool) {
        self.dragging = dragging;
    }
    pub(crate) fn set_dragging(&mut self, owner: &Node, dragging: bool) -> Result<()> {
        if self.dragging == dragging {
            return Ok(());
        }
        self.dragging = dragging;
        let Some(root) = self.root.upgrade() else {
            return Ok(());
        };
        let texts = Texts::collect(&root)?;
        self.apply_after(owner, &root, &texts)
    }
    pub(crate) fn update(
        &mut self,
        owner: &Node,
        action: impl FnOnce(&mut SelectionModel, &Texts, Matrix),
    ) -> Result<()> {
        let Some(root) = self.root.upgrade() else {
            return Ok(());
        };
        let texts = Texts::collect(&root)?;
        self.model.texts_changed(&texts);
        if let Some(matrix) = owner.input_in_root(&root)? {
            action(&mut self.model, &texts, matrix);
        }
        self.apply_after(owner, &root, &texts)
    }
    pub(crate) fn extend(
        &mut self,
        owner: &Node,
        movement: Movement,
        direction: Direction,
    ) -> Result<Option<(Rc<Node>, Bounds<Points>)>> {
        let Some(root) = self.root.upgrade() else {
            return Ok(None);
        };
        let texts = Texts::collect(&root)?;
        self.model.texts_changed(&texts);
        let changed = self.model.extend(&texts, movement, direction);
        if changed {
            self.apply_after(owner, &root, &texts)?;
        }
        let caret = self.model.focus_caret(&texts).map(|caret| {
            let focus_node = self
                .model
                .focus()
                .and_then(|pos| texts.0.get(pos.text))
                .map(|item| item.node.clone())
                .unwrap_or_else(|| root.clone());
            (focus_node, caret)
        });
        Ok(caret)
    }
    fn apply_after(&mut self, owner: &Node, root: &Rc<Node>, texts: &Texts) -> Result<()> {
        let ranges = self.model.ranges(texts);
        for old in self.members.drain(..).filter_map(|n| n.upgrade()) {
            if !ranges
                .iter()
                .any(|(index, _)| texts.0[*index].node.id == old.id)
            {
                old.selection_clear_local()?;
            }
        }
        for (index, range) in ranges {
            let item = &texts.0[index];
            if let Some(layout) = item.text.selection_layout(&item.node.fonts) {
                let bounds = self.model.bounds().unwrap();
                let handles = [index == bounds.0.text, index == bounds.1.text];
                if item.node.selection.handles.replace(handles) != handles {
                    item.node.invalidate_paint()?;
                }
                item.node.selection_set(layout.clusters(range))?;
                self.members.push(Rc::downgrade(&item.node));
            }
        }
        if let Some(nodes) = self.kept.changed(&self.model) {
            owner
                .control
                .keep_rendered(nodes.into_iter().map(|id| id as u32).collect());
        }
        if !root.pending_delete.get()
            && root
                .interaction
                .mask()
                .contains(nsh_core::EventKind::SelectionChange)
        {
            let (text, start, ends) = if self.model.is_empty() {
                (String::new(), 0, None)
            } else {
                (
                    self.model.text(texts),
                    self.model.start_offset(texts),
                    self.model.ends(texts),
                )
            };
            if text != self.reported
                || ends != self.reported_ends
                || self.dragging != self.reported_dragging
            {
                self.reported = text.clone();
                self.reported_ends = ends;
                self.reported_dragging = self.dragging;
                let mut fields = vec![
                    ("text", nsh_core::PayloadValue::Str(text)),
                    ("start", nsh_core::PayloadValue::Number(f64::from(start))),
                    ("dragging", nsh_core::PayloadValue::Bool(self.dragging)),
                ];
                if let Some(ends) = ends {
                    fields.extend(end_fields(ends));
                }
                if !self.model.is_empty()
                    && let Some(bounds) = self.selection_bounds(root)?
                {
                    fields.push(("bounds", nsh_core::PayloadValue::Bounds(bounds)));
                }
                root.emit(
                    nsh_core::EventKind::SelectionChange,
                    nsh_core::EventPayload::Map(fields),
                );
            }
        }
        Ok(())
    }
    pub(crate) fn selected(&self) -> Result<(String, Option<String>)> {
        let Some(root) = self.root.upgrade() else {
            return Ok((String::new(), None));
        };
        let texts = Texts::collect(&root)?;
        let text = self.model.text(&texts);
        let html = if text.is_empty() {
            None
        } else {
            self.model.html(&texts)
        };
        Ok((text, html))
    }
    pub(crate) fn focus_node(&self) -> Result<Option<Rc<Node>>> {
        let Some(root) = self.root.upgrade() else {
            return Ok(None);
        };
        let Some(focus) = self.model.focus() else {
            return Ok(None);
        };
        let texts = Texts::collect(&root)?;
        Ok(texts.0.get(focus.text).map(|item| item.node.clone()))
    }
    pub(crate) fn area_root(&self) -> Option<Rc<Node>> {
        self.root.upgrade()
    }
    fn selection_bounds(&self, root: &Rc<Node>) -> Result<Option<nsh_core::Bounds<Points>>> {
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        for node in self.members.iter().filter_map(Weak::upgrade) {
            let Some(matrix) = node.input_in_root(root)? else {
                continue;
            };
            let content = node.content.get();
            let geometry = node.selection.geometry.borrow();
            for &[left, top, right, bottom] in &geometry.rectangles {
                for corner in [
                    (content.x + left, content.y + top),
                    (content.x + right, content.y + top),
                    (content.x + right, content.y + bottom),
                    (content.x + left, content.y + bottom),
                ] {
                    let pt = project(matrix, corner);
                    min_x = min_x.min(pt.x.0);
                    min_y = min_y.min(pt.y.0);
                    max_x = max_x.max(pt.x.0);
                    max_y = max_y.max(pt.y.0);
                }
            }
        }
        if min_x.is_finite() && min_y.is_finite() && max_x > min_x && max_y > min_y {
            Ok(Some(nsh_core::Bounds::new(
                Point::new(Points(min_x), Points(min_y)),
                nsh_core::Size::new(Points(max_x - min_x), Points(max_y - min_y)),
            )))
        } else {
            Ok(None)
        }
    }
    pub(crate) fn clear(&mut self, owner: &Node) -> Result<()> {
        self.model.clear();
        for node in self.members.drain(..).filter_map(|n| n.upgrade()) {
            node.selection_clear_local()?;
        }
        if let Some(nodes) = self.kept.release() {
            owner
                .control
                .keep_rendered(nodes.into_iter().map(|id| id as u32).collect());
        }
        let had_text = !std::mem::take(&mut self.reported).is_empty();
        let had_ends = self.reported_ends.take().is_some();
        let had_dragging = std::mem::replace(&mut self.reported_dragging, false);
        self.dragging = false;
        if (had_text || had_ends || had_dragging)
            && let Some(root) = self.root.upgrade()
            && !root.pending_delete.get()
            && root
                .interaction
                .mask()
                .contains(nsh_core::EventKind::SelectionChange)
        {
            root.emit(
                nsh_core::EventKind::SelectionChange,
                nsh_core::EventPayload::Map(vec![
                    ("text", nsh_core::PayloadValue::Str(String::new())),
                    ("start", nsh_core::PayloadValue::Number(0.0)),
                    ("dragging", nsh_core::PayloadValue::Bool(false)),
                ]),
            );
        }
        Ok(())
    }
    pub(crate) fn handles(&self, owner: &Node) -> Result<Vec<HandleEdge>> {
        let Some(root) = self.root.upgrade() else {
            return Ok(Vec::new());
        };
        let Some(owner_matrix) = owner.input_in_root(&root)? else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for node in self.members.iter().filter_map(Weak::upgrade) {
            let Some(matrix) = node.input_in_root(&root)? else {
                continue;
            };
            let Some(edges) = node.selection.geometry.borrow().handles else {
                continue;
            };
            let content = node.content.get();
            for (index, (x, top, bottom)) in edges.into_iter().enumerate() {
                if !node.selection.handles.get()[index] {
                    continue;
                }
                let top = project(matrix, (content.x + x, content.y + top));
                let bottom = project(matrix, (content.x + x, content.y + bottom));
                if let (Some(top), Some(bottom)) = (
                    local_point(&owner_matrix.0, (top.x.0, top.y.0)),
                    local_point(&owner_matrix.0, (bottom.x.0, bottom.y.0)),
                ) {
                    out.push((
                        if index == 0 {
                            nsh_core::selection::Handle::Start
                        } else {
                            nsh_core::selection::Handle::End
                        },
                        (bottom.0, top.1, bottom.1),
                    ));
                }
            }
        }
        Ok(out)
    }
}
pub(crate) fn project(matrix: Matrix, point: (f32, f32)) -> Point<Points> {
    let m = matrix.0;
    let (x, y) = (f64::from(point.0), f64::from(point.1));
    let w = x * m[3] + y * m[7] + m[15];
    Point::new(
        Points(((x * m[0] + y * m[4] + m[12]) / w) as f32),
        Points(((x * m[1] + y * m[5] + m[13]) / w) as f32),
    )
}
