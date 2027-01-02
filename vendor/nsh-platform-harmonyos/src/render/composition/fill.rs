//! Fill layers on the surface's compositor context and VSync.
use std::sync::Arc;

use nsh_core::{NodeId, animation::AnimationValue, shader::ShaderLayer};
use ohos_native_window_binding::NativeWindow;
use rustc_hash::FxHashMap;

use super::{
    gles::{self, Effects},
    readback::{TextureContext, Window},
};
use crate::{
    app::runtime::{Dispatcher, Message},
    render::geometry::Size,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Key {
    pub(crate) id: NodeId,
    pub(crate) generation: u32,
}

pub(crate) enum Command {
    Layer(Key, Arc<ShaderLayer>),
    Slot(Key, u16, AnimationValue),
    Size(Key, Size, f32),
    Shown(Key, bool),
    Window(Key, NativeWindow),
    WindowGone(Key, usize),
    Remove(Key),
}

struct View {
    effects: Effects,
    pending_layer: Option<Arc<ShaderLayer>>,
    pending_slots: Vec<(u16, AnimationValue)>,
    window: Option<Window>,
    size: (u32, u32),
    scale: f32,
    render_scale: f32,
    box_size: nsh_core::Size<nsh_core::Points>,
    overflow: f32,
    source_revision: u64,
    reported_refusal: u64,
    shown: bool,
    dirty: bool,
    window_dirty: bool,
    warmed: bool,
    failed: bool,
}
impl View {
    fn effective_scale(&self) -> f32 {
        self.scale * super::geometry::normalized_render_scale(self.render_scale)
    }
    /// Only live output work requests a compositor frame.
    fn needs_wake(&self) -> bool {
        !self.failed
            && self.shown
            && self.window.is_some()
            && self.size.0 > 0
            && self.size.1 > 0
            && (self.dirty || self.window_dirty || self.effects.wants_frame())
    }
    fn waiting_for_precompile(&self, precompiler: Option<&super::precompile::Precompiler>) -> bool {
        self.pending_layer
            .as_ref()
            .is_some_and(|layer| precompiler.is_some_and(|p| p.is_compiling(layer.shader.hash())))
    }
    fn can_warmup(&self, precompiler: Option<&super::precompile::Precompiler>) -> bool {
        !self.failed
            && !self.shown
            && !self.warmed
            && !self.waiting_for_precompile(precompiler)
            && self.window.is_some()
            && self.size.0 > 0
            && self.size.1 > 0
    }
    fn install_pending_layer(
        &mut self,
        key: Key,
        gpu: &TextureContext,
        precompiler: Option<&super::precompile::Precompiler>,
    ) -> Result<bool, gles::Error> {
        let Some(layer) = self.pending_layer.as_ref() else {
            return Ok(true);
        };
        if !gles::has_program(gpu, layer)
            && precompiler.is_some_and(|p| p.submit_or_compiling(layer))
        {
            return Ok(false);
        }
        let layer = self.pending_layer.take().unwrap();
        self.effects.layers(&[(key.id, layer)])?;
        for (slot, value) in self.pending_slots.drain(..) {
            self.effects.slot(key.id, slot, value);
        }
        Ok(true)
    }
    fn render(
        &mut self,
        key: Key,
        gpu: &TextureContext,
        precompiler: Option<&super::precompile::Precompiler>,
        route: Option<&Dispatcher>,
    ) -> Result<bool, gles::Error> {
        if !self.install_pending_layer(key, gpu, precompiler)? {
            return Ok(false);
        }
        let (full_w, full_h, _) =
            super::geometry::Coverage::shader(self.box_size, self.overflow).pixels(self.scale);
        let (render_w, render_h, _) = super::geometry::scaled_fill_target(
            self.box_size,
            self.overflow,
            self.scale,
            self.render_scale,
        );
        let needs_redraw = self.dirty || self.window_dirty;
        let rendered = self.effects.render_fill(
            (render_w, render_h),
            self.scale,
            needs_redraw,
            self.box_size,
        )?;
        if (rendered || self.window_dirty)
            && let Some(output) = self.effects.output()
            && let Some(window) = &mut self.window
            && !output.present_scaled(window, (full_w.max(1), full_h.max(1)))?
        {
            self.dirty = true;
            self.window_dirty = true;
            return Ok(true);
        }
        if let Some(route) = route {
            for (id, revision) in self.effects.take_ready_frames() {
                route.send(Message::ShaderFirstFrame(id, revision));
            }
        }
        self.dirty = false;
        self.window_dirty = false;
        self.warmed = true;
        Ok(true)
    }
    fn handle_render_error(&mut self, key: Key, error: &gles::Error, route: Option<&Dispatcher>) {
        log::warn!("shader fill: {error}");
        let _ = self.effects.take_refused_frames();
        self.failed = true;
        self.dirty = false;
        self.window_dirty = false;
        if let Some(route) = route {
            if matches!(error, gles::Error::Shader(_) | gles::Error::Driver(_))
                && self.source_revision != 0
                && self.reported_refusal != self.source_revision
            {
                self.reported_refusal = self.source_revision;
                route.send(Message::ShaderPipelineRefused(key.id, self.source_revision));
            }
            route.send(Message::Error(format!(
                "shader fill node {}: {error}",
                key.id
            )));
        }
    }
}

#[derive(Default)]
pub(super) struct Fills {
    views: FxHashMap<Key, View>,
}
impl Fills {
    pub(super) fn clear(&mut self) -> Vec<Key> {
        self.views.drain().map(|(key, _)| key).collect()
    }
    pub(super) fn remove(&mut self, key: Key) {
        self.views.remove(&key);
    }
    pub(super) fn mark_windows_dirty(&mut self) {
        for view in self.views.values_mut() {
            if view.window.is_some() {
                view.window_dirty = true;
            }
        }
    }
    pub(super) fn apply(
        &mut self,
        command: Command,
        gpu: &TextureContext,
        route: Option<&Dispatcher>,
    ) {
        match command {
            Command::Layer(key, layer) => {
                if !self.views.contains_key(&key) && self.views.len() >= super::worker::MAX_LAYERS {
                    let message = format!(
                        "shader fill node {}: shader fill layer budget exceeded",
                        key.id
                    );
                    log::warn!("{message}");
                    if let Some(route) = route {
                        route.send(Message::Error(message));
                    }
                    return;
                }
                if let Some(view) = self.views.get(&key) {
                    let render_scale = super::geometry::normalized_render_scale(layer.render_scale);
                    let (w, h, _) =
                        super::geometry::Coverage::shader(view.box_size, layer.overflow.0)
                            .pixels(view.scale * render_scale);
                    let others = self
                        .views
                        .iter()
                        .filter(|(other, _)| **other != key)
                        .map(|(_, view)| {
                            let (w, h, _) =
                                super::geometry::Coverage::shader(view.box_size, view.overflow)
                                    .pixels(view.effective_scale());
                            u64::from(w) * u64::from(h)
                        })
                        .sum::<u64>();
                    if others + u64::from(w) * u64::from(h) > super::worker::MAX_SURFACE_PIXELS {
                        let message = format!(
                            "shader fill node {}: shader fill pixel budget exceeded",
                            key.id
                        );
                        log::warn!("{message}");
                        if let Some(route) = route {
                            route.send(Message::Error(message));
                        }
                        return;
                    }
                }
                let view = self.views.entry(key).or_insert_with(|| View {
                    effects: Effects::new(gpu),
                    pending_layer: None,
                    pending_slots: Vec::new(),
                    window: None,
                    size: (0, 0),
                    scale: 1.0,
                    render_scale: 1.0,
                    box_size: nsh_core::Size::default(),
                    overflow: 0.0,
                    source_revision: 0,
                    reported_refusal: 0,
                    shown: false,
                    dirty: true,
                    window_dirty: false,
                    warmed: false,
                    failed: false,
                });
                view.overflow = layer.overflow.0.max(0.0);
                let next_render_scale =
                    super::geometry::normalized_render_scale(layer.render_scale);
                if (view.render_scale - next_render_scale).abs() > f32::EPSILON {
                    view.render_scale = next_render_scale;
                    if view.box_size.width.0 > 0.0 && view.box_size.height.0 > 0.0 {
                        let (w, h, _) =
                            super::geometry::Coverage::shader(view.box_size, view.overflow)
                                .pixels(view.effective_scale());
                        view.size = (w, h);
                    }
                    view.window_dirty = true;
                }
                if view.source_revision != layer.source_revision {
                    view.source_revision = layer.source_revision;
                    view.reported_refusal = 0;
                }
                view.failed = false;
                view.warmed = false;
                view.pending_layer = Some(layer);
                view.pending_slots.clear();
                view.dirty = true;
            }
            Command::Slot(key, slot, value) => {
                if let Some(view) = self.views.get_mut(&key) {
                    if view.pending_layer.is_some() {
                        if let Some((_, existing)) =
                            view.pending_slots.iter_mut().find(|(s, _)| *s == slot)
                        {
                            *existing = value;
                        } else {
                            view.pending_slots.push((slot, value));
                        }
                    } else {
                        view.effects.slot(key.id, slot, value);
                    }
                }
            }
            Command::Size(key, size, scale) => {
                let box_size = nsh_core::Size::new(
                    nsh_core::Points(size.width),
                    nsh_core::Points(size.height),
                );
                let (overflow, render_scale) = self
                    .views
                    .get(&key)
                    .map_or((0.0, 1.0), |view| (view.overflow, view.render_scale));
                let (width, height, _) = super::geometry::Coverage::shader(box_size, overflow)
                    .pixels(scale * render_scale);
                let pixels = self
                    .views
                    .iter()
                    .filter(|(other, _)| **other != key)
                    .map(|(_, view)| {
                        let (w, h, _) =
                            super::geometry::Coverage::shader(view.box_size, view.overflow)
                                .pixels(view.effective_scale());
                        u64::from(w) * u64::from(h)
                    })
                    .sum::<u64>()
                    + u64::from(width) * u64::from(height);
                if pixels > super::worker::MAX_SURFACE_PIXELS {
                    let message = format!(
                        "shader fill node {}: shader fill pixel budget exceeded",
                        key.id
                    );
                    log::warn!("{message}");
                    if let Some(route) = route {
                        route.send(Message::Error(message));
                    }
                    return;
                }
                if let Some(view) = self.views.get_mut(&key) {
                    view.box_size = box_size;
                    view.size = (width, height);
                    view.scale = scale;
                    view.dirty = true;
                }
            }
            Command::Shown(key, shown) => {
                if let Some(view) = self.views.get_mut(&key) {
                    if view.failed {
                        view.shown = false;
                        view.dirty = false;
                        return;
                    }
                    view.shown = shown;
                    view.dirty |= shown;
                }
            }
            Command::Window(key, window) => {
                if let Some(view) = self.views.get_mut(&key) {
                    let raw = window.raw() as usize;
                    if let Some(existing) = view.window.as_ref()
                        && existing.raw() == raw
                    {
                        existing.invalidate_geometry();
                        view.window_dirty = true;
                        view.dirty = true;
                        view.failed = false;
                        return;
                    }
                    view.window = Some(gpu.window(window));
                    view.window_dirty = true;
                    view.dirty = true;
                    view.warmed = false;
                    view.failed = false;
                }
            }
            Command::WindowGone(key, raw) => {
                if let Some(view) = self.views.get_mut(&key)
                    && view.window.as_ref().is_some_and(|w| w.raw() == raw)
                {
                    view.window = None;
                }
            }
            Command::Remove(key) => self.remove(key),
        }
    }
    pub(super) fn sample(&mut self, time: std::time::Duration) {
        for view in self.views.values_mut() {
            view.effects.sample(time);
        }
    }
    pub(super) fn render(
        &mut self,
        gpu: &TextureContext,
        precompiler: Option<&super::precompile::Precompiler>,
        route: Option<&Dispatcher>,
    ) {
        for (&key, view) in &mut self.views {
            if !view.needs_wake() {
                continue;
            }
            if let Err(error) = view.render(key, gpu, precompiler, route) {
                view.handle_render_error(key, &error, route);
            }
        }
    }
    pub(super) fn animating(&self) -> bool {
        self.views.values().any(View::needs_wake)
    }
    pub(super) fn has_pending_warmup(
        &self,
        precompiler: Option<&super::precompile::Precompiler>,
    ) -> bool {
        self.views.values().any(|view| view.can_warmup(precompiler))
    }
    pub(super) fn warmup_one(
        &mut self,
        gpu: &TextureContext,
        precompiler: Option<&super::precompile::Precompiler>,
        route: Option<&Dispatcher>,
    ) {
        let Some((&key, view)) = self
            .views
            .iter_mut()
            .find(|(_, view)| view.can_warmup(precompiler))
        else {
            return;
        };
        match view.render(key, gpu, precompiler, route) {
            Ok(true) => {
                // Mark attempted so an offscreen surface whose consumer is not yet
                // attached never spins the idle warmup loop; `dirty`/`window_dirty`
                // remain set until presentation succeeds.
                view.warmed = true;
            }
            Ok(false) => {
                // Deferred because the shader just entered off-thread compilation;
                // `Task::ShaderWarmed` will re-trigger warmup once ready.
            }
            Err(error) => {
                view.warmed = true;
                view.handle_render_error(key, &error, route);
            }
        }
    }
}
