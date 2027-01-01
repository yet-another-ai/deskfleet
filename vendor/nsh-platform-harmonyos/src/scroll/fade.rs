//! Apply the two edge fades to the scroll layer, preserving the background
//! underneath it even when the background is translucent or patterned.
use std::{cell::Cell, rc::Rc};

use nsh_core::scroll::EdgeFade;
use ohos_arkui_binding::{
    component::attribute::ArkUICommonAttribute,
    types::{attribute::ArkUINodeAttributeType as A, view::BlendMode},
};
use ohos_drawing_binding::{Brush, Canvas, Rect, ShaderEffect, TileMode};

use crate::render::{
    node::{NativeNode, Result},
    paint_node::PaintNode,
};

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Mask {
    pub size: [i32; 2],
    pub horizontal: bool,
    pub edges: [EdgeFade; 2],
    pub scale: f32,
}

impl Mask {
    fn paint(self, canvas: &Canvas) {
        let [w, h] = self.size.map(|v| v as f32);
        for (index, edge) in self.edges.into_iter().enumerate() {
            if !edge.is_visible() {
                continue;
            }
            let length = edge.length.0 * self.scale;
            let axis = if self.horizontal { w } else { h };
            let (from, to) = if index == 0 {
                (0., length)
            } else {
                (axis, axis - length)
            };
            let point = |x| if self.horizontal { (x, 0.) } else { (0., x) };
            let alpha = (edge.strength * 255.).round() as u32;
            let Some(shader) = ShaderEffect::linear_gradient(
                point(from),
                point(to),
                &[alpha << 24, 0],
                &[0., 1.],
                TileMode::Clamp,
            ) else {
                continue;
            };
            let mut brush = Brush::new();
            brush.set_shader_effect(Some(&shader));
            brush.set_blend_mode(ohos_drawing_binding::BlendMode::DstOut);
            let rect = if self.horizontal {
                Rect::new(from.min(to), 0., from.max(to), h)
            } else {
                Rect::new(0., from.min(to), w, from.max(to))
            };
            canvas.attach_brush(&brush);
            canvas.draw_rect(&rect);
            canvas.detach_brush();
        }
    }
}

pub(super) struct Fade {
    paint: PaintNode,
    mask: Rc<Cell<Option<Mask>>>,
}
impl Fade {
    pub(super) fn new(wrapper: &NativeNode) -> Result<Self> {
        let mask = Rc::new(Cell::new(None::<Mask>));
        let current = mask.clone();
        let paint = PaintNode::new_attached(wrapper, 1, false, move |canvas| {
            if let Some(mask) = current.get() {
                mask.paint(canvas);
            }
        })?;
        Ok(Self { paint, mask })
    }
    pub(super) fn update(&self, wrapper: &NativeNode, mask: Option<Mask>) -> Result<()> {
        let previous = self.mask.get();
        if previous == mask {
            return Ok(());
        }
        if let Some(mask) = mask {
            if previous.is_none() {
                // OFFSCREEN keeps DstOut local to this viewport.
                wrapper
                    .borrow()
                    .set_attribute(A::BlendMode, vec![i32::from(BlendMode::SrcOver), 1].into())?;
            }
            self.paint.bounds([0, 0, mask.size[0], mask.size[1]])?;
        } else {
            wrapper.borrow().reset_attribute(A::BlendMode)?;
        }
        self.mask.set(mask);
        self.paint.invalidate()
    }
}
