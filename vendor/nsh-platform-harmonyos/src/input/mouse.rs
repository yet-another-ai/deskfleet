//! Mouse presses, menu consumption and release bubbling on a single surface.
use std::rc::{Rc, Weak};

use nsh_core::{
    AuxClickButton, AuxClickEvent, EventKind, EventPayload, MouseButton, Point, Points,
    input::{ContextMenuHop, ContextMenuTarget, context_menu_target},
};

use crate::render::node::{Node, Result};

/// A detached view must neither stay alive nor match a replacement with its ID.
#[derive(Clone)]
pub(super) struct Target(Weak<Node>);

impl PartialEq for Target {
    fn eq(&self, other: &Self) -> bool {
        self.0.ptr_eq(&other.0)
    }
}

impl Target {
    fn of(node: &Rc<Node>) -> Self {
        Self(Rc::downgrade(node))
    }
}

pub(super) struct Hit<'a> {
    root: &'a Rc<Node>,
    chain: Vec<Rc<Node>>,
    at: Point<Points>,
    fallback: Option<(Rc<Node>, f32, f32)>,
}

impl<'a> Hit<'a> {
    pub(super) fn new(
        root: &'a Rc<Node>,
        x: f32,
        y: f32,
        fallback: Option<(Rc<Node>, f32, f32)>,
    ) -> Result<Self> {
        let mut leaf = super::touch::hit(root, (x, y), &nsh_core::Matrix::IDENTITY)?;
        if let Some((node, ..)) = &fallback
            && leaf.as_ref().is_none_or(|n| n.id == root.id)
        {
            leaf = Some(node.clone());
        }
        let mut chain = Vec::new();
        while let Some(node) = leaf {
            leaf = if node.id == root.id || node.kind == nsh_core::ViewKind::Modal {
                None
            } else {
                node.parent_node.borrow().upgrade()
            };
            chain.push(node);
        }
        Ok(Self {
            root,
            chain,
            at: Point::new(Points(x), Points(y)),
            fallback,
        })
    }

    fn local(&self, node: &Node) -> Result<(f32, f32)> {
        if let Some((leaf, lx, ly)) = &self.fallback
            && node.id == leaf.id
        {
            return Ok((*lx, *ly));
        }
        let point = (self.at.x.0, self.at.y.0);
        if node.id == self.root.id {
            return Ok(point);
        }
        Ok(node
            .input_in_root(self.root)?
            .and_then(|matrix| crate::render::geometry::local_point(&matrix.0, point))
            .unwrap_or(point))
    }

    pub(super) fn press(&self, pointer: u32, button: MouseButton, consumed: bool) {
        let mut touches = self.root.touches.borrow_mut();
        touches.capture_mouse_up(
            self.chain
                .iter()
                .filter(|n| n.interaction.mask().contains(EventKind::MouseUp))
                .map(Rc::downgrade)
                .collect(),
        );
        if let Some(button) = AuxClickButton::from_mouse_button(button) {
            let chain = if consumed {
                Vec::new()
            } else {
                self.chain.iter().map(Target::of).collect()
            };
            touches
                .aux_clicks
                .press(self.root.id, pointer, button, self.at, chain);
        }
    }

    pub(super) fn release(&self, pointer: u32, button: MouseButton) -> Result<()> {
        let mut targets: Vec<_> = self
            .root
            .touches
            .borrow_mut()
            .take_mouse_up_targets()
            .into_iter()
            .filter_map(|weak| weak.upgrade())
            .filter(|node| {
                node.visible_in_tree() && node.interaction.mask().contains(EventKind::MouseUp)
            })
            .collect();
        for node in &self.chain {
            if node.interaction.mask().contains(EventKind::MouseUp)
                && !targets.iter().any(|existing| existing.id == node.id)
            {
                targets.push(node.clone());
            }
        }
        for target in targets {
            let (lx, ly) = self.local(&target)?;
            target.emit(EventKind::MouseUp, target.mouse_up_payload(lx, ly, button));
        }
        let Some(button) = AuxClickButton::from_mouse_button(button) else {
            return Ok(());
        };
        let chain: Vec<_> = self.chain.iter().map(Target::of).collect();
        let release = self.root.touches.borrow_mut().aux_clicks.release(
            &self.root.id,
            &pointer,
            button,
            self.at,
            &chain,
            |t| t.0.upgrade().is_some_and(|node| node.visible_in_tree()),
            |t| {
                t.0.upgrade()
                    .is_some_and(|node| node.interaction.mask().contains(EventKind::AuxClick))
            },
        );
        if let Some(release) = release
            && let Some(pressed) = release.target.0.upgrade()
        {
            for node in release.listeners.iter().filter_map(|t| t.0.upgrade()) {
                let (lx, ly) = self.local(&node)?;
                let event = AuxClickEvent::new(
                    Point::new(Points(lx), Points(ly)),
                    self.at,
                    node.host.modifiers(),
                    button,
                )
                .with_press_target(release.sequence, pressed.id);
                node.emit(EventKind::AuxClick, EventPayload::AuxClick(event));
            }
        }
        Ok(())
    }

    pub(super) fn context_menu(&self, wx: f32, wy: f32, desktop: bool) -> Result<bool> {
        let hops: Vec<_> = self
            .chain
            .iter()
            .map(|node| ContextMenuHop {
                listens: node.interaction.mask().contains(EventKind::ContextMenu),
                field: node.kind == nsh_core::ViewKind::Input,
                selectable_text: node.selectable(),
                selectable_view: node.interaction.selectable_view(),
                press_outside: node.interaction.mask().contains(EventKind::PressOutside),
            })
            .collect();
        match context_menu_target(&hops) {
            Some(ContextMenuTarget::Listener(index) | ContextMenuTarget::Dismiss(index)) => {
                let node = &self.chain[index];
                let (lx, ly) = self.local(node)?;
                node.emit(EventKind::ContextMenu, node.context_menu_payload(lx, ly));
            }
            Some(ContextMenuTarget::EditMenu(index)) => {
                let target = crate::text::selection::area::Area::root(&self.chain[index]);
                if desktop {
                    if let Some(route) = self.root.dispatcher.upgrade() {
                        route.send(crate::app::runtime::Message::DesktopSelectionMenu {
                            target: target.id,
                            x: wx,
                            y: wy,
                        });
                    }
                } else if target.has_selection() {
                    target.selection_menu_show(true)?;
                }
            }
            Some(ContextMenuTarget::Field(_)) => {}
            None => return Ok(false),
        }
        Ok(true)
    }
}
