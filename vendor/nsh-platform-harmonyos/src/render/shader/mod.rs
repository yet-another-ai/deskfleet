//! UI ownership of shader fills and effects. All GPU programs and windows run
//! on the surface's GLES compositor worker; the UI only sends changed state.

mod effects;
pub(crate) mod navigation;

use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
    sync::Arc,
    time::Duration,
};

use nsh_core::{NodeId, animation::AnimationValue, shader::ShaderLayer};
use ohos_arkui_binding::{
    component::attribute::ArkUICommonAttribute,
    types::{advanced::NodeDirtyFlag, attribute::ArkUINodeAttributeType as Attribute},
};
use rustc_hash::FxHashMap;

use super::{
    composition::{
        fill::{Command, Key},
        surface,
        worker::Worker,
    },
    geometry::Size,
    node::{NativeNode, Node, Result, callback},
};
use crate::app::frame_rate::FrameRate;

/// The shader views of a surface, on the UI thread.
pub(crate) struct Shaders {
    effects: effects::Effects,
    /// Shared frame-rate arbitration; the UI display pump paces the worker.
    rate: Arc<FrameRate>,
    worker: RefCell<Option<Rc<Worker>>>,
    generation: Cell<u32>,
    visibility_generation: Cell<u64>,
    visibility: RefCell<FxHashMap<NodeId, (u64, bool, bool)>>,
    views: RefCell<FxHashMap<NodeId, State>>,
    /// A generation distinguishes windows retired before an id is reused.
    retiring: RefCell<Vec<(Key, Retiring)>>,
}

struct State {
    key: Key,
    owner: Weak<Node>,
    parent: NativeNode,
    surface: surface::Surface,
    /// What the worker was last told: the size and scale, whether it shows.
    size: Option<(Size, f32)>,
    shown: Option<bool>,
    overflow: f32,
    /// Latest uniform slot updates coalesced while `shown == Some(false)` so
    /// off-screen looping uniform animations do not wake the compositor thread.
    deferred_slots: Vec<(u16, AnimationValue)>,
}

/// A view's surface kept after it went, with the view's native node it is
/// in (kept too: the view leaves disposing it to this when it is held).
struct Retiring {
    surface: surface::Surface,
    parent: NativeNode,
}

impl Shaders {
    pub(crate) fn invalidate_visibility(&self) {
        self.visibility_generation
            .set(self.visibility_generation.get().wrapping_add(1));
    }
    fn visibility(&self, node: &Rc<Node>) -> (bool, bool) {
        let generation = self.visibility_generation.get();
        if let Some(&(old, attached, shown)) = self.visibility.borrow().get(&node.id)
            && old == generation
        {
            return (attached, shown);
        }
        let mut at = Some(node.clone());
        let mut attached = false;
        while let Some(node) = at {
            if node.id == nsh_core::ROOT_ID {
                attached = true;
                break;
            }
            at = node.parent_node.borrow().upgrade();
        }
        let shown = attached && in_sight_uncached(node);
        self.visibility
            .borrow_mut()
            .insert(node.id, (generation, attached, shown));
        (attached, shown)
    }
    pub(crate) fn frame_rate(&self) -> Arc<FrameRate> {
        self.rate.clone()
    }
    #[cfg(feature = "dev")]
    pub(crate) fn animating(&self) -> bool {
        self.effects.animating()
    }

    pub(crate) fn new(rate: Arc<FrameRate>) -> Shaders {
        Shaders {
            effects: effects::Effects::default(),
            rate,
            worker: RefCell::default(),
            generation: Cell::new(0),
            visibility_generation: Cell::new(1),
            visibility: RefCell::default(),
            views: RefCell::default(),
            retiring: RefCell::default(),
        }
    }

    pub(crate) fn surface_active(&self) -> bool {
        self.effects.surface_active()
    }
    pub(crate) fn hosts_retainable(&self) -> bool {
        self.effects.hosts_retainable()
    }

    pub(crate) fn holds_root_input(&self) -> bool {
        self.effects.holds_root_input()
    }
    pub(crate) fn navigation_key(&self, target_id: NodeId) -> Option<navigation::Key> {
        self.effects.navigation_key(target_id)
    }
    pub(crate) fn reconcile_hosts_now(&self) -> Result<()> {
        self.reconcile_hosts()
    }
    fn reconcile_hosts(&self) -> Result<()> {
        self.effects.reconcile_hosts()
    }

    pub(crate) fn set(&self, owner: &Rc<Node>, layer: Option<Arc<ShaderLayer>>) -> Result<()> {
        let Some(layer) = layer else {
            self.remove(owner.id);
            return Ok(());
        };
        if layer.role != nsh_core::shader::ShaderRole::Fill {
            if self.views.borrow().contains_key(&owner.id) {
                self.remove(owner.id);
            }
            self.effects.set(owner, layer)?;
            if !owner.flushing_batch.get() {
                self.reconcile_hosts()?;
            }
            return Ok(());
        }
        self.effects.remove(owner.id)?;
        if !self.views.borrow().contains_key(&owner.id)
            && self.views.borrow().len() >= super::composition::worker::MAX_LAYERS
        {
            return Err(super::node::Error::Unsupported(
                "shader fill layer budget exceeded",
            ));
        }
        let worker = Worker::for_owner(owner)?;
        *self.worker.borrow_mut() = Some(worker.clone());
        let key = self
            .views
            .borrow()
            .get(&owner.id)
            .map(|state| state.key)
            .unwrap_or_else(|| {
                let generation = self.generation.get().wrapping_add(1).max(1);
                self.generation.set(generation);
                Key {
                    id: owner.id,
                    generation,
                }
            });
        let overflow = layer.overflow.0.max(0.0);
        worker.precompile(layer.clone());
        worker.fill(Command::Layer(key, layer));
        if !self.views.borrow().contains_key(&owner.id) {
            let surface = match surface::Surface::new(
                format!("nsh-shader-{}-{}", key.id, key.generation),
                worker.fill_window(key),
                true,
            ) {
                Ok(surface) => surface,
                Err(error) => {
                    worker.fill(Command::Remove(key));
                    return Err(error);
                }
            };
            // Under the app's children, after the other platform-owned ones.
            owner.promote_direct_paint()?;
            let index = owner.child_index(0);
            if let Err(error) = owner
                .native
                .borrow_mut()
                .insert_child(surface.native.clone(), index)
            {
                worker.fill(Command::Remove(key));
                callback(|| surface.dispose(None));
                return Err(error.into());
            }
            self.views.borrow_mut().insert(
                owner.id,
                State {
                    key,
                    owner: Rc::downgrade(owner),
                    parent: owner.native.clone(),
                    surface,
                    size: None,
                    shown: None,
                    overflow,
                    deferred_slots: Vec::new(),
                },
            );
            owner.enable_layout();
        }
        if let Some(state) = self.views.borrow_mut().get_mut(&owner.id) {
            state.overflow = overflow;
            state.deferred_slots.clear();
            state.surface.native.borrow().set_clip(overflow <= 0.0)?;
        }
        owner.invalidate_composites();
        owner.animator.request_frame();
        if !owner.flushing_batch.get() {
            self.reconcile_hosts()?;
        }
        Ok(())
    }

    pub(crate) fn contains(&self, id: NodeId) -> bool {
        self.views.borrow().contains_key(&id)
    }
    pub(crate) fn root(&self, root: &Rc<Node>) {
        self.effects.root(root);
    }
    pub(crate) fn transition(&self, id: NodeId, duration: Duration, reverse: bool) {
        self.effects.transition(id, duration, reverse);
    }
    pub(crate) fn begin_navigation(
        &self,
        owner: &Rc<Node>,
        lower: Option<Rc<Node>>,
        backwards: bool,
    ) -> Result<Option<Rc<navigation::Navigation>>> {
        self.effects.begin_navigation(owner, lower, backwards)
    }
    pub(crate) fn navigation_event(&self, event: navigation::Event) -> Result<()> {
        self.effects.navigation_event(event)
    }
    pub(crate) fn end_navigation(&self, id: NodeId) -> Result<()> {
        let end = self.effects.end_navigation(id);
        let hosts = if self
            .effects
            .root_node()
            .is_some_and(|root| !root.flushing_batch.get())
        {
            self.reconcile_hosts()
        } else {
            Ok(())
        };
        end.and(hosts)
    }
    pub(crate) fn modal_presentation_changed(&self, owner: &Rc<Node>) -> Result<()> {
        self.effects.modal_presentation_changed(owner)
    }
    pub(crate) fn modal_shown(&self, owner: &Rc<Node>, shown: bool) -> Result<()> {
        self.effects.modal_shown(owner, shown)
    }

    pub(crate) fn finish_modal_close(&self, owner: &Rc<Node>, had_shader: bool) -> Result<()> {
        let close = self.effects.finish_modal_close(owner, had_shader);
        let hosts = if !owner.flushing_batch.get() {
            self.reconcile_hosts()
        } else {
            Ok(())
        };
        close.and(hosts)
    }
    pub(crate) fn reconcile_navigation_capture(&self, reduce_motion: bool) -> Result<()> {
        let capture = self.effects.reconcile_navigation_capture(reduce_motion);
        let hosts = self.reconcile_hosts();
        capture.and(hosts)
    }
    pub(crate) fn cancel_navigation(&self, reason: &str) -> Result<()> {
        self.effects.cancel_navigation(reason)
    }
    pub(crate) fn log_idle_configured(&self) {
        self.effects.log_idle_configured();
    }

    /// The native node of `id`'s surface, which its view lays out.
    pub(crate) fn overflow(&self, id: NodeId) -> f32 {
        self.views
            .borrow()
            .get(&id)
            .map_or(0.0, |state| state.overflow)
            .max(self.effects.max_overflow(id))
    }
    pub(crate) fn native(&self, id: NodeId) -> Option<NativeNode> {
        self.views
            .borrow()
            .get(&id)
            .map(|state| state.surface.native.clone())
    }

    fn retire_fill_view(&self, id: NodeId) {
        if let Some(state) = self.views.borrow_mut().remove(&id) {
            if let Some(owner) = state.owner.upgrade() {
                owner.invalidate_composites();
            }
            if state.surface.native.borrow().is_owned() {
                let node = state.surface.native.borrow();
                let _ = node.opacity(0.0);
                let _ = node.set_i32_attribute(Attribute::Visibility, 2);
            }
            if let Some(worker) = self.worker.borrow().as_ref() {
                worker.fill(Command::Remove(state.key));
                self.retiring.borrow_mut().push((
                    state.key,
                    Retiring {
                        surface: state.surface,
                        parent: state.parent,
                    },
                ));
            } else {
                callback(|| state.surface.dispose(Some(&state.parent)));
            }
        }
    }

    pub(crate) fn remove(&self, id: NodeId) {
        self.visibility.borrow_mut().remove(&id);
        callback(|| self.effects.remove(id));
        self.retire_fill_view(id);
        if self
            .effects
            .root_node()
            .is_some_and(|root| !root.flushing_batch.get())
        {
            callback(|| self.reconcile_hosts());
        }
    }

    pub(crate) fn slot(&self, id: NodeId, slot: u16, value: AnimationValue) {
        self.effects.slot(id, slot, value);
        if let Some(state) = self.views.borrow_mut().get_mut(&id) {
            if state.shown == Some(false) {
                coalesce_deferred_slot(&mut state.deferred_slots, slot, value);
                return;
            }
            if let Some(worker) = self.worker.borrow().as_ref() {
                worker.fill(Command::Slot(state.key, slot, value));
            }
        }
    }

    /// Synchronizes visibility, size and each surface's view box. The worker
    /// receives the display pump's timestamp separately, so this never advances
    /// animation time.
    pub(crate) fn frame(&self) -> Result<bool> {
        let effects_due = self.effects.frame()?;
        let worker = self.worker.borrow();
        let Some(worker) = worker.as_ref() else {
            return Ok(effects_due);
        };
        let mut views = self.views.borrow_mut();
        for state in views.values_mut() {
            let Some(owner) = state.owner.upgrade() else {
                continue;
            };
            let shown = in_sight(&owner);
            if state.shown != Some(shown) {
                state.shown = Some(shown);
                if shown {
                    for (slot, value) in state.deferred_slots.drain(..) {
                        worker.fill(Command::Slot(state.key, slot, value));
                    }
                }
                worker.fill(Command::Shown(state.key, shown));
            }
            let frame = owner.frame.get();
            let size = (Size::new(frame.width, frame.height), owner.scale.get());
            if state.size != Some(size) {
                state.size = Some(size);
                worker.fill(Command::Size(state.key, size.0, size.1));
            }
            if state.surface.place(
                (
                    frame.width + 2.0 * state.overflow,
                    frame.height + 2.0 * state.overflow,
                ),
                if state.overflow > 0.0 {
                    [0.0; 4]
                } else {
                    owner.border_radii()
                },
            )? {
                owner
                    .native
                    .borrow()
                    .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
            }
        }
        Ok(effects_due)
    }

    /// The app came back to the foreground: a VSync that stopped while it was
    /// away left the worker waiting for a command.
    pub(crate) fn wake(&self) {
        self.effects.wake();
        let _ = self.reconcile_hosts();
        if let Some(root) = self.effects.root_node() {
            let _ = root.flush_arkui();
        }
        if self.effects.surface_active()
            && let Some(worker) = self.worker.borrow().as_ref()
        {
            worker.wake();
        }
    }

    /// Scroll views moved: tells the worker which views came into sight or
    /// left it.
    pub(crate) fn reveal(&self) -> Result<()> {
        self.frame().map(|_| ())
    }

    pub(crate) fn close(&self) -> Result<()> {
        let cancelled = self.effects.cancel_navigation("close");
        let ids: Vec<_> = self.views.borrow().keys().copied().collect();
        for id in ids {
            self.remove(id);
        }
        cancelled.and(self.collect())
    }
    pub(crate) fn collect(&self) -> Result<()> {
        let worker = self.worker.borrow();
        let Some(worker) = worker.as_ref() else {
            return Ok(());
        };
        let retired = worker.take_retired_fills();
        let mut retiring = self.retiring.borrow_mut();
        for id in retired {
            let Some(at) = retiring.iter().position(|(r, _)| *r == id) else {
                continue;
            };
            let (_, Retiring { surface, parent }) = retiring.remove(at);
            callback(|| surface.dispose(Some(&parent)));
            // The view went meanwhile and left its native node to this.
            if parent.borrow().is_owned() && Rc::strong_count(&parent) == 1 {
                callback(|| {
                    parent.borrow().remove_from_parent()?;
                    parent.borrow_mut().dispose()?;
                    Ok(())
                });
            }
        }
        Ok(())
    }
}

fn coalesce_deferred_slot(
    deferred: &mut Vec<(u16, AnimationValue)>,
    slot: u16,
    value: AnimationValue,
) {
    if let Some((_, existing)) = deferred.iter_mut().find(|(s, _)| *s == slot) {
        *existing = value;
    } else {
        deferred.push((slot, value));
    }
}

#[cfg(test)]
mod slot_coalesce_tests {
    use nsh_core::animation::AnimationValue;

    use super::coalesce_deferred_slot;

    #[test]
    fn offscreen_slot_updates_coalesce_in_place_per_slot_index() {
        let mut deferred = Vec::new();
        coalesce_deferred_slot(&mut deferred, 1, AnimationValue::Number(0.2));
        coalesce_deferred_slot(&mut deferred, 3, AnimationValue::Number(0.5));
        coalesce_deferred_slot(&mut deferred, 1, AnimationValue::Number(0.9));
        assert_eq!(
            deferred,
            vec![
                (1, AnimationValue::Number(0.9)),
                (3, AnimationValue::Number(0.5)),
            ]
        );
    }
}

/// Whether `node` can be seen: in the tree and shown, and its box (as
/// ArkUI places it, translations and scroll offsets included) within the
/// surface's root and within every scroll view around it, which clip their
/// content (a row scrolled away, a card below the fold).
pub(crate) fn in_sight(node: &Rc<Node>) -> bool {
    node.shaders.visibility(node).1
}
fn in_sight_uncached(node: &Rc<Node>) -> bool {
    if !node.visible_in_tree() {
        return false;
    }
    if node.kind == nsh_core::ViewKind::Modal {
        return node
            .modal
            .try_borrow()
            .ok()
            .is_some_and(|modal| modal.as_ref().is_some_and(|m| m.is_visible()));
    }
    let rect = |n: &Node| -> Option<(i32, i32, i32, i32)> {
        let native = n.mounted();
        let native = native.borrow();
        let origin = native.position_with_translate_in_window().ok()?;
        let size = native.layout_size().ok()?;
        Some((
            origin.x,
            origin.y,
            origin.x + size.width,
            origin.y + size.height,
        ))
    };
    let Some(own) = rect(node) else {
        return true;
    };
    if own.2 <= own.0 || own.3 <= own.1 {
        return false;
    }
    let mut at = node.parent_node.borrow().upgrade();
    while let Some(ancestor) = at {
        if ancestor.kind == nsh_core::ViewKind::Modal {
            return ancestor
                .modal
                .try_borrow()
                .ok()
                .is_some_and(|modal| modal.as_ref().is_some_and(|m| m.is_visible()));
        }
        let clips = ancestor.id == nsh_core::ROOT_ID || ancestor.scroll.borrow().is_some();
        if clips
            && let Some(r) = rect(&ancestor)
            && (own.0 >= r.2 || own.2 <= r.0 || own.1 >= r.3 || own.3 <= r.1)
        {
            return false;
        }
        at = ancestor.parent_node.borrow().upgrade();
    }
    true
}
