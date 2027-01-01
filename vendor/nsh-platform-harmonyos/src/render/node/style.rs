//! Applying style attributes and restoring temporary native presentation.

use std::rc::Rc;

use nsh_core::{ViewKind, ViewStyle};
use ohos_arkui_binding::{
    common::attribute::{
        ArkUINodeAttributeItem, ArkUINodeAttributeNumber as Number, ArkUINodeCompositeAttributeItem,
    },
    component::attribute::ArkUICommonAttribute,
    types::{advanced::NodeDirtyFlag, attribute::ArkUINodeAttributeType as Attribute},
};

use super::{NativeNode, Node, Result};
use crate::{render::geometry::Size, text::typography::argb};

impl Node {
    pub(crate) fn density_changed(&self) -> Result<()> {
        self.decoration.clear_paint_cache();
        self.invalidate_composites();
        self.update_layout_bounds()?;
        if let Some(video) = self.video.borrow().as_ref() {
            video.density_changed(self.scale.get())?;
        }
        if let Some(image) = self.image.borrow().as_ref() {
            image.density_changed()?;
        }
        if let Some(component) = self.component.borrow().as_ref() {
            component.density_changed(self.scale.get());
        }
        if let Some(self_rc) = self.self_ref() {
            self.interaction.sync_gestures(&self_rc)?;
        }
        self.restore_style()?;
        self.animator.apply_node(self)?;
        self.native
            .borrow()
            .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
        self.invalidate_paint()?;
        Ok(())
    }

    /// The corner radii its native node was given (top-left first), which
    /// platform-owned children that fill it clip to.
    pub(crate) fn border_radii(&self) -> [f32; 4] {
        self.applied.get().border_radius
    }
    pub(crate) fn clips_children(&self) -> bool {
        self.frame_content.get().is_some()
            || self.style.borrow().overflow_hidden
            || matches!(
                self.kind,
                ViewKind::Scroll | ViewKind::Image | ViewKind::Stack | ViewKind::Input
            )
            || self.modal.borrow().as_ref().is_some_and(|modal| {
                if self.is_main_surface_modal() || modal.is_sub_window_modal() {
                    false
                } else if modal.is_desktop_window() {
                    !modal.desktop_transparent()
                } else {
                    modal.presentation() != nsh_core::ModalPresentation::FullScreen
                }
            })
    }
    pub(crate) fn clips_native_subtree(&self) -> bool {
        self.clips_children() || self.applied.get().native_mask
    }
    pub(crate) fn header_item_visible(&self) -> bool {
        if self.kind != ViewKind::HeaderItem {
            return true;
        }
        let Some(parent) = self.parent_node.borrow().upgrade() else {
            return false;
        };
        let Some(screen) = parent.screen.borrow().as_ref().cloned() else {
            return false;
        };
        let c = screen.config.borrow();
        if self.platform.get().os.is_desktop() {
            return c.header_view == Some(self.id);
        }
        c.header_visible
            && (c.left == Some(self.id)
                || c.right == Some(self.id)
                || c.title_view == Some(self.id))
    }
    pub(super) fn can_defer_style(&self, style: &ViewStyle) -> bool {
        self.batch_created.get()
            && self.id != nsh_core::ROOT_ID
            && !matches!(self.kind, ViewKind::Screen | ViewKind::Modal)
            && !self.scene_root.get()
            && !self.has_selection()
            && !self.wrapper_owns_semantics()
            && self.wrapper.borrow().is_none()
            && self.image.borrow().is_none()
            && self.live.borrow().is_none()
            && self.effects_plan_for(style).allows_deferred_style()
    }
    pub(crate) fn uses_foreground_clipped_border(&self, style: &ViewStyle) -> bool {
        let has_clipped_content =
            !self.children.borrow().is_empty() || self.image.borrow().is_some();
        crate::render::shadow_geometry::needs_foreground_clipped_border(
            style,
            self.clips_children(),
            has_clipped_content,
            self.scroll.borrow().is_some(),
        )
    }
    pub(crate) fn sync_border_layering(&self) -> Result<()> {
        if self.style_deferred.get() || !self.styled.get() {
            return Ok(());
        }
        let style = self.style.borrow().clone();
        self.ensure_foreground_paint(&style)?;
        self.apply_borders(&style)?;
        if self.foreground.borrow().is_some() {
            self.invalidate_paint()?;
        }
        Ok(())
    }
    fn ensure_foreground_paint(&self, style: &ViewStyle) -> Result<()> {
        let needs_foreground = style.outline.width.0 > 0.0
            || self.uses_foreground_clipped_border(style)
            || self.applied.get().native_mask;
        if needs_foreground && self.foreground.borrow().is_none() {
            if self.drawing.borrow().is_some() {
                self.promote_direct_paint()?;
            }
            let allow_direct =
                self.drawing.borrow().is_none() && self.native.borrow().children().is_empty();
            let weak = self.weak.clone();
            let paint = crate::render::paint_node::PaintNode::new_attached(
                &self.native,
                i32::MAX,
                allow_direct,
                move |canvas| {
                    if let Some(node) = weak.upgrade()
                        && !node.scene_active()
                    {
                        let outset = (node.applied.get().ink_outset * node.scale.get()).ceil();
                        canvas.save();
                        canvas.translate(outset, outset);
                        let frame = node.frame.get();
                        let style = node.style.borrow();
                        let size = Size::new(frame.width, frame.height);
                        let scale = node.scale.get();
                        if node.uses_foreground_clipped_border(&style) {
                            let bounds = node.pixel_bounds();
                            node.decoration.foreground_border(
                                canvas,
                                &style,
                                size,
                                (bounds.width, bounds.height),
                                scale,
                            );
                        }
                        node.decoration.outline(canvas, &style, size, scale);
                        if node.applied.get().native_mask
                            && let Some(mask) =
                                style.effects.as_ref().and_then(|e| e.mask_images.first())
                        {
                            let bounds = node.pixel_bounds();
                            crate::render::decor::draw_mask(
                                canvas,
                                mask,
                                size,
                                (bounds.width, bounds.height),
                            );
                        }
                        canvas.restore();
                    }
                },
            )?;
            *self.foreground.borrow_mut() = Some(paint);
        }
        Ok(())
    }
    pub(crate) fn style(self: &Rc<Self>, style: &ViewStyle) -> Result<()> {
        self.invalidate_composites();
        let cursor_changed = self.style.borrow().cursor != style.cursor;
        let mut target = Box::new(style.clone());
        if self.live.borrow().is_some() || target.transition.is_some() || target.animation.is_some()
        {
            let old = self.style.borrow().clone();
            let idle = {
                let mut live = self.live.borrow_mut();
                let entry = live.get_or_insert_with(Default::default);
                entry.style(
                    &mut target,
                    *old,
                    self.platform.get().reduce_motion,
                    self.styled.get(),
                );
                let idle = entry.is_idle();
                if idle {
                    *live = None;
                }
                idle
            };
            if !idle {
                self.animator.track(self);
            }
        }
        if self.frame_content.get().is_some() {
            self.sync_frame_content()?;
        }
        let (paint_dirty, had_effects, hidden_changed) = {
            let prev = self.style.borrow();
            let dirty = prev.effects != target.effects
                || prev.outline != target.outline
                || prev.borders != target.borders
                || prev.overflow_hidden != target.overflow_hidden
                || (prev.background_color != target.background_color
                    && (prev
                        .effects
                        .as_ref()
                        .is_some_and(|e| e.background_clip_text)
                        || target
                            .effects
                            .as_ref()
                            .is_some_and(|e| e.background_clip_text)))
                || ((prev.border_radius != target.border_radius
                    || prev.corner_radius != target.corner_radius
                    || prev.borders.widths != target.borders.widths)
                    && (prev.effects.is_some()
                        || target.effects.is_some()
                        || prev.outline.is_visible()
                        || target.outline.is_visible()
                        || prev.borders.widths.any(|v| v.0 > 0.0)
                        || target.borders.widths.any(|v| v.0 > 0.0)));
            (dirty, prev.effects.is_some(), prev.hidden != target.hidden)
        };
        let has_effects = target.effects.is_some();
        self.styled.set(true);
        *self.style.borrow_mut() = target;
        if hidden_changed {
            if let Some(parent) = self.parent_node.borrow().upgrade()
                && let Some(scroll) = parent.scroll.borrow().as_ref()
            {
                scroll.sync_inferred_size()?;
            }
            if let Some(scene) = self.scene.borrow().as_ref()
                && (scene.has_inactive_requirements() || scene.is_ancestor_of_active_root(self))
            {
                scene.invalidate();
            }
        }
        if cursor_changed {
            self.set_events(self.interaction.mask())?;
            self.cursor.update(self, self.interaction.hovered())?;
        }
        if self.can_defer_style(&self.style.borrow()) {
            if had_effects
                && !has_effects
                && let Some(scene) = self.scene.borrow().as_ref()
            {
                scene.require(self);
            }
            self.style_deferred.set(true);
            if paint_dirty {
                self.paint_deferred.set(true);
            }
            return Ok(());
        }
        if (had_effects || has_effects || !self.shader_layers.borrow().is_empty())
            && let Some(scene) = self.scene.borrow().as_ref()
        {
            scene.require(self);
        }
        self.ensure_wrapper()?;
        self.restore_style()?;
        if paint_dirty {
            self.invalidate_paint()?;
        }
        Ok(())
    }
    pub(crate) fn applied_box_colors(&self) -> (u32, [u32; 4]) {
        let applied = self.applied.get();
        (applied.background_color, applied.border_color)
    }

    pub(super) fn sync_visual_node(&self, visual: &NativeNode) {
        let ptr = Rc::as_ptr(visual) as usize;
        let mut applied = self.applied.get();
        if applied.visual_ptr != ptr {
            applied.visual_ptr = ptr;
            self.applied_clip_path.take();
            applied.visibility = 0;
            applied.transform = None;
            applied.transform_center = [f32::NAN; 3];
            applied.blur = 0.0;
            applied.grayscale = 0.0;
            applied.sepia = 0.0;
            applied.invert = 0.0;
            applied.contrast = 1.0;
            applied.blend = nsh_core::BlendMode::Normal;
            applied.native_mask = false;
            applied.z_index = 0;
            self.applied.set(applied);
            self.interaction.invalidate_opacity();
            self.interaction.invalidate_wrapper_clip();
        }
    }
    fn unhidden_for_effects(&self, style: &ViewStyle) -> bool {
        if !self.active.get()
            || self.retained.get()
            || self.is_settled_popped_screen()
            || style.hidden
        {
            return false;
        }
        let mut at = self.parent_node.borrow().upgrade();
        while let Some(current) = at {
            if !current.active.get()
                || current.retained.get()
                || current.is_settled_popped_screen()
                || current.style.borrow().hidden
            {
                return false;
            }
            at = current.parent_node.borrow().upgrade();
        }
        true
    }
    fn style_clips_children(&self, style: &ViewStyle) -> bool {
        style.overflow_hidden
            || matches!(
                self.kind,
                ViewKind::Scroll | ViewKind::Image | ViewKind::Stack | ViewKind::Input
            )
    }
    fn supports_foreground_mask(&self) -> bool {
        self.id != nsh_core::ROOT_ID
            && matches!(self.kind, ViewKind::View | ViewKind::Scroll)
            && !self.shaders.contains(self.id)
            && !self.gpus.contains(self.id)
    }
    pub(crate) fn effects_plan_for(
        &self,
        style: &ViewStyle,
    ) -> crate::render::effects::EffectsPlan {
        let surface_active = self.shaders.surface_active();
        let hosts_retainable = self.shaders.hosts_retainable();
        let unhidden = hosts_retainable && self.unhidden_for_effects(style);
        let shaders = self.shader_layers.borrow();
        let has_shaders = (!shaders.is_empty() || !self.modal_screen_layers.borrow().is_empty())
            && hosts_retainable
            && (unhidden || (surface_active && self.shaders.navigation_key(self.id).is_some()));
        let shader_samples_backdrop = has_shaders
            && self.id != nsh_core::ROOT_ID
            && shaders.iter().any(|(_, layer)| {
                layer
                    .shader
                    .inputs()
                    .contains(nsh_core::shader::ShaderInput::Backdrop)
            });
        drop(shaders);
        let composite_active = self
            .wrapper
            .borrow()
            .as_ref()
            .is_some_and(|wrapper| wrapper.composite.borrow().as_ref().is_some());
        crate::render::effects::EffectsPlan::compute(
            style,
            crate::render::effects::EffectsContext {
                has_shaders,
                shader_samples_backdrop,
                navigation_capture: surface_active && self.navigation_capture.get(),
                scene_active: self.scene_active(),
                composite_active,
                has_native_paint: self.needs_scene_texture_snapshot(style),
                supports_image_color_filter: self.supports_image_color_filter(style),
                supports_foreground_mask: self.supports_foreground_mask(),
                clips_children: self.style_clips_children(style),
            },
        )
    }
    pub(crate) fn effects_plan_for_scene(
        &self,
        ancestor_captured: bool,
    ) -> crate::render::effects::EffectsPlan {
        let style = self.style.borrow();
        let surface_active = self.shaders.surface_active();
        let hosts_retainable = self.shaders.hosts_retainable();
        let unhidden = hosts_retainable && self.unhidden_for_effects(&style);
        let shaders = self.shader_layers.borrow();
        let has_shaders = (!shaders.is_empty() || !self.modal_screen_layers.borrow().is_empty())
            && hosts_retainable
            && (unhidden || (surface_active && self.shaders.navigation_key(self.id).is_some()));
        let shader_samples_backdrop = has_shaders
            && self.id != nsh_core::ROOT_ID
            && shaders.iter().any(|(_, layer)| {
                layer
                    .shader
                    .inputs()
                    .contains(nsh_core::shader::ShaderInput::Backdrop)
            });
        drop(shaders);
        let composite_active = self
            .wrapper
            .borrow()
            .as_ref()
            .is_some_and(|wrapper| wrapper.composite.borrow().as_ref().is_some());
        crate::render::effects::EffectsPlan::compute(
            &style,
            crate::render::effects::EffectsContext {
                has_shaders,
                shader_samples_backdrop,
                navigation_capture: surface_active && self.navigation_capture.get(),
                scene_active: true,
                composite_active,
                has_native_paint: self.needs_scene_texture_snapshot_with(&style, ancestor_captured),
                supports_image_color_filter: self.supports_image_color_filter(&style),
                supports_foreground_mask: self.supports_foreground_mask(),
                clips_children: self.style_clips_children(&style),
            },
        )
    }
    pub(crate) fn effects_plan(&self) -> crate::render::effects::EffectsPlan {
        self.effects_plan_for(&self.style.borrow())
    }
    pub(crate) fn set_sticky_rank(&self, rank: Option<usize>) -> Result<()> {
        let next = rank.map(|index| 1_000_000 + (index.min(999_999) as i32));
        if self.sticky_z.replace(next) != next {
            self.apply_z_index()?;
        }
        Ok(())
    }
    pub(crate) fn desired_z_index(&self) -> i32 {
        if let Some(z) = self.sticky_z.get() {
            z
        } else if self.pinned.get() != (0.0, 0.0) {
            1_000_000
        } else if self.kind == ViewKind::HeaderItem {
            2
        } else {
            0
        }
    }
    pub(crate) fn apply_z_index(&self) -> Result<()> {
        let visual = self.visual_node();
        self.sync_visual_node(&visual);
        let z_index = self.desired_z_index();
        let mut applied = self.applied.get();
        if applied.z_index != z_index {
            visual
                .borrow()
                .set_i32_attribute(Attribute::ZIndex, z_index)?;
            applied.z_index = z_index;
            self.applied.set(applied);
        }
        Ok(())
    }
    pub(super) fn apply_effects(&self, style: &ViewStyle) -> Result<()> {
        use crate::render::effects::NativeColorFilter;
        let visual = self.visual_node();
        self.sync_visual_node(&visual);
        let plan = self.effects_plan_for(style);
        let mut applied = self.applied.get();
        let scale = self.scale.get();
        let blur = crate::render::composition::geometry::native_blur_value(plan.native_blur, scale);
        if applied.blur != blur {
            visual.borrow().set_f32_attribute(Attribute::Blur, blur)?;
            applied.blur = blur;
        }
        let backdrop_blur = crate::render::composition::geometry::native_blur_value(
            plan.native_backdrop_blur,
            scale,
        );
        if applied.backdrop_blur != backdrop_blur {
            self.native
                .borrow()
                .set_f32_attribute(Attribute::BackdropBlur, backdrop_blur)?;
            applied.backdrop_blur = backdrop_blur;
        }
        let (grayscale, sepia, invert, contrast) = match plan.native_color_filter {
            NativeColorFilter::Grayscale(v) => (v, 0.0, 0.0, 1.0),
            NativeColorFilter::Sepia(v) => (0.0, v, 0.0, 1.0),
            NativeColorFilter::Invert(v) => (0.0, 0.0, v, 1.0),
            NativeColorFilter::Contrast(v) => (0.0, 0.0, 0.0, v),
            NativeColorFilter::None | NativeColorFilter::ImageMatrix(_) => (0.0, 0.0, 0.0, 1.0),
        };
        if applied.grayscale != grayscale {
            if grayscale == 0.0 {
                visual.borrow().reset_attribute(Attribute::GrayScale)?;
            } else {
                visual
                    .borrow()
                    .set_f32_attribute(Attribute::GrayScale, grayscale)?;
            }
            applied.grayscale = grayscale;
        }
        if applied.sepia != sepia {
            if sepia == 0.0 {
                visual.borrow().reset_attribute(Attribute::Sepia)?;
            } else {
                visual.borrow().set_f32_attribute(Attribute::Sepia, sepia)?;
            }
            applied.sepia = sepia;
        }
        if applied.invert != invert {
            if invert == 0.0 {
                visual.borrow().reset_attribute(Attribute::Invert)?;
            } else {
                visual
                    .borrow()
                    .set_f32_attribute(Attribute::Invert, invert)?;
            }
            applied.invert = invert;
        }
        if applied.contrast != contrast {
            if contrast == 1.0 {
                visual.borrow().reset_attribute(Attribute::Contrast)?;
            } else {
                visual
                    .borrow()
                    .set_f32_attribute(Attribute::Contrast, contrast)?;
            }
            applied.contrast = contrast;
        }
        let mask_changed = applied.native_mask != plan.native_mask;
        if applied.blend != plan.native_blend || mask_changed {
            // SRC_OVER + OFFSCREEN isolates this group. NONE ignores OFFSCREEN,
            // so DstIn would also mask the siblings and background behind it.
            let mode = if plan.native_mask {
                ohos_arkui_binding::types::view::BlendMode::SrcOver
            } else {
                crate::render::decor::arkui_blend_mode(plan.native_blend)
            };
            visual
                .borrow()
                .set_attribute(Attribute::BlendMode, vec![i32::from(mode), 1].into())?;
            applied.blend = plan.native_blend;
            applied.native_mask = plan.native_mask;
        }
        self.applied.set(applied);
        if mask_changed {
            self.ensure_foreground_paint(style)?;
            self.invalidate_paint()?;
        }
        Ok(())
    }
    pub(crate) fn reset_visual_baseline(&self, node: &NativeNode) -> Result<()> {
        let native = node.borrow();
        native.reset_attribute(Attribute::LayoutRect)?;
        native.reset_attribute(Attribute::Position)?;
        native.reset_attribute(Attribute::ClipShape)?;
        native.reset_attribute(Attribute::Transform)?;
        native.reset_attribute(Attribute::TransformCenter)?;
        native.reset_attribute(Attribute::Blur)?;
        native.reset_attribute(Attribute::GrayScale)?;
        native.reset_attribute(Attribute::Sepia)?;
        native.reset_attribute(Attribute::Invert)?;
        native.reset_attribute(Attribute::Contrast)?;
        native.reset_attribute(Attribute::BlendMode)?;
        native.reset_attribute(Attribute::ZIndex)?;
        native.opacity(1.0)?;
        native.set_i32_attribute(Attribute::Visibility, 0)?;
        Ok(())
    }
    pub(crate) fn apply_visual_style(&self, style: &ViewStyle) -> Result<()> {
        let visual = self.visual_node();
        self.sync_visual_node(&visual);
        self.apply_effects(style)?;
        self.apply_z_index()?;
        self.transform(style, |_| None)?;
        self.apply_opacity(style.opacity)?;
        self.animator.apply_node(self)?;
        Ok(())
    }
    pub(crate) fn visual_opacity_for(&self, style_opacity: f32) -> f32 {
        crate::render::effects::resolve_visual_opacity(
            style_opacity,
            self.animated_opacity.get(),
            self.presentation.get().0,
            self.extra.get().0,
            self.navigation_presentation.get().0,
        )
    }
    pub(super) fn apply_opacity(&self, style_opacity: f32) -> Result<()> {
        if self.scene_active() {
            self.invalidate_scene();
        }
        self.sync_native_opacity(style_opacity)
    }
    pub(crate) fn sync_native_opacity(&self, style_opacity: f32) -> Result<()> {
        let visual = self.visual_node();
        self.sync_visual_node(&visual);
        let scene_active = self.scene_active();
        let is_scene_root = self.scene_root.get();
        let scene_owns_opacity = crate::render::effects::scene_owns_native_opacity(
            scene_active,
            scene_active
                && self
                    .wrapper
                    .borrow()
                    .as_ref()
                    .is_some_and(|wrapper| wrapper.composite.borrow().is_some()),
            is_scene_root,
            scene_active
                && is_scene_root
                && self
                    .scene
                    .borrow()
                    .as_ref()
                    .is_some_and(|scene| scene.has_output_for(self.id)),
        );
        let filter_opacity = if scene_active {
            1.0
        } else {
            self.effects_plan().native_filter_opacity
        };
        self.interaction.opacity(
            self,
            crate::render::effects::resolve_native_node_opacity(
                self.native_visibility_hidden()
                    || (self.culled_by_scroll.get() && !self.navigation_capture.get()),
                scene_owns_opacity,
                self.visual_opacity_for(style_opacity) * filter_opacity,
            ),
        )
    }
    pub(super) fn apply_background_color_for(
        &self,
        base_color: nsh_core::Color,
        style: &ViewStyle,
    ) -> Result<()> {
        let (color, _) = crate::render::shadow_geometry::effective_background(base_color, style);
        let default_surface_bg = (self.kind == ViewKind::Screen
            && (!self.platform.get().os.is_desktop()
                || self
                    .screen
                    .borrow()
                    .as_ref()
                    .is_none_or(|screen| screen.config.borrow().content_background)))
            || self.modal.borrow().as_ref().is_some_and(|modal| {
                if self.is_main_surface_modal() || modal.is_sub_window_modal() {
                    false
                } else if modal.is_desktop_window() {
                    !modal.desktop_transparent()
                        && !modal.desktop_frame_none()
                        && !modal.desktop_backdrop()
                } else {
                    modal.presentation() != nsh_core::ModalPresentation::FullScreen
                }
            });
        let bg = if default_surface_bg && color.is_transparent() {
            let dark = self
                .appearance
                .get()
                .resolve(self.platform.get().color_scheme)
                == nsh_engine::ColorScheme::Dark;
            self.theme.borrow().color("background", dark)
        } else {
            argb(color)
        };
        let mut applied = self.applied.get();
        if applied.background_color != bg {
            self.native.borrow().background_color(bg)?;
            applied.background_color = bg;
            self.applied.set(applied);
        }
        Ok(())
    }
    pub(super) fn apply_borders(&self, style: &ViewStyle) -> Result<()> {
        let corners = style
            .corner_radius
            .map(|r| r.unwrap_or(style.border_radius).0);
        let mut radius = [
            corners.top_left,
            corners.top_right,
            corners.bottom_left,
            corners.bottom_right,
        ];
        if let Some(modal) = self.modal.borrow().as_ref()
            && radius == [0.0; 4]
        {
            if modal.is_desktop_window()
                || modal.is_main_window_host()
                || modal.is_sub_window_modal()
            {
                // Desktop windows own their OS window chrome and corner radius natively.
                radius = [0.0; 4];
            } else {
                radius = match modal.presentation() {
                    nsh_core::ModalPresentation::FullScreen => [0.0; 4],
                    nsh_core::ModalPresentation::PageSheet => [16.0, 16.0, 0.0, 0.0],
                    nsh_core::ModalPresentation::FormSheet => [16.0; 4],
                };
            }
        }
        let frame = self.frame.get();
        let bounds = self.pixel_bounds();
        radius = crate::render::geometry::clamp_border_radii(
            radius,
            Size::new(frame.width, frame.height),
            Some((bounds.width, bounds.height)),
            self.scale.get(),
        );
        let widths = style.borders.widths.to_array().map(|v| v.0);
        let native_widths = if self.uses_foreground_clipped_border(style) {
            [0.0; 4]
        } else {
            widths
        };
        let mut colors = style.borders.colors.map(argb);
        // Rosen's `RSBorder::ApplyFourLine` fast path requires uniform color
        // across all 4 slots (`colors_.size() == 1`); otherwise `DrawBorderBase`
        // allocates a full `canvas.SaveLayer` offscreen render pass even when
        // 3 of the 4 border widths are zero (e.g. single-side dividers/bars).
        if let Some(first_active) = (0..4).find(|&i| widths[i] > 0.0).map(|i| colors[i])
            && (0..4).all(|i| widths[i] <= 0.0 || colors[i] == first_active)
        {
            colors = [first_active; 4];
        }
        let border_style = match style.borders.style {
            nsh_core::BorderStyle::Solid => 0,
            nsh_core::BorderStyle::Dashed => 1,
            nsh_core::BorderStyle::Dotted => 2,
        };
        let mut applied = self.applied.get();
        let node = self.native.borrow();
        if applied.border_radius != radius {
            let values = radius.map(Number::Float);
            node.set_number_slice_attribute(Attribute::BorderRadius, &values)?;
            applied.border_radius = radius;
        }
        if applied.border_width != native_widths {
            let values = native_widths.map(Number::Float);
            node.set_number_slice_attribute(Attribute::BorderWidth, &values)?;
            applied.border_width = native_widths;
        }
        if applied.border_color != colors {
            let values = colors.map(Number::Uint);
            node.set_number_slice_attribute(Attribute::BorderColor, &values)?;
            applied.border_color = colors;
        }
        if applied.border_style != border_style {
            node.set_i32_attribute(Attribute::BorderStyle, border_style)?;
            applied.border_style = border_style;
        }
        self.applied.set(applied);
        Ok(())
    }
    /// Outlines and box shadows own bounded retained paint nodes.
    pub(super) fn apply_ink_outset(&self, style: &ViewStyle) -> Result<()> {
        let mut outset = 0.0f32;
        if style.outline.is_visible() {
            outset = outset.max(style.outline.width.0 + style.outline.offset.0);
        }
        let outset = outset.max(0.0).ceil();
        let mut applied = self.applied.get();
        if applied.ink_outset != outset {
            applied.ink_outset = outset;
            self.applied.set(applied);
            self.invalidate_ink(outset.max(1.0))?;
            self.invalidate_paint()?;
        }
        Ok(())
    }
    /// A view whose paint reaches outside its bounds moved: ArkUI repaints
    /// only the view's own region, so its parent repaints the area the paint
    /// left (inside the parent's bounds).
    pub(super) fn invalidate_ink(&self, outset: f32) -> Result<()> {
        if outset > 0.0
            && let Some(parent) = self.parent_node.borrow().upgrade()
        {
            parent
                .child_container()
                .borrow()
                .mark_dirty(NodeDirtyFlag::NeedRender)?;
        }
        Ok(())
    }
    pub(super) fn apply_shadow(&self, style: &ViewStyle) -> Result<()> {
        use crate::render::shadow_geometry::{native_box_shadow, native_radius};
        let scale = self.scale.get();
        let next = native_box_shadow(style, scale).map(|shadow| {
            (
                native_radius(shadow.blur.0 * scale * 0.5),
                shadow.offset_x.0 * scale,
                shadow.offset_y.0 * scale,
                argb(shadow.color),
            )
        });
        let mut applied = self.applied.get();
        if applied.shadow != next {
            let node = self.native.borrow();
            if let Some((radius, ox, oy, color)) = next {
                node.set_number_slice_attribute(
                    Attribute::CustomShadow,
                    &[
                        Number::Float(radius),
                        Number::Int(0),
                        Number::Float(ox),
                        Number::Float(oy),
                        Number::Int(0),
                        Number::Uint(color),
                        Number::Uint(0),
                    ],
                )?;
            } else {
                node.reset_attribute(Attribute::CustomShadow)?;
            }
            applied.shadow = next;
            self.applied.set(applied);
        }
        Ok(())
    }
    pub(crate) fn apply_clip(&self) -> Result<()> {
        let visual = self.visual_node();
        self.sync_visual_node(&visual);
        let clip = self.clips_native_subtree();
        let mut applied = self.applied.get();
        if applied.clip != clip {
            self.native
                .borrow()
                .set_bool_attribute(Attribute::Clip, clip)?;
            applied.clip = clip;
            self.applied.set(applied);
            let frame = self.frame.get();
            let bounds = self.pixel_bounds();
            if frame.width <= 0.0 || frame.height <= 0.0 || bounds.width <= 0 || bounds.height <= 0
            {
                self.update_layout_bounds()?;
                self.native
                    .borrow()
                    .mark_dirty(NodeDirtyFlag::NeedMeasure)?;
            }
            if self.drawing.borrow().is_some() {
                self.invalidate_paint()?;
            }
        }
        let style_clip_path = self.style.borrow().clip_path().cloned();
        let evenodd_in_scene = self.scene_active()
            && style_clip_path
                .as_ref()
                .is_some_and(|clip| clip.fill_rule() == nsh_core::canvas::FillRule::EvenOdd);
        let next_clip_path = (!evenodd_in_scene)
            .then_some(style_clip_path.as_ref())
            .flatten()
            .cloned()
            .map(|clip_path| {
                let frame = self.frame.get();
                (
                    frame.width.max(0.0),
                    frame.height.max(0.0),
                    self.scale.get(),
                    clip_path,
                )
            });
        let clip_changed = *self.applied_clip_path.borrow() != next_clip_path;
        if clip_changed {
            let native = visual.borrow();
            if let Some((width, height, scale, ref clip_path)) = next_clip_path {
                let svg = crate::render::effects::clip_svg_path(clip_path, width, height, scale);
                native.set_clip_shape(ArkUINodeAttributeItem::Composite(
                    ArkUINodeCompositeAttributeItem::new()
                        .with_number_values(vec![
                            Number::Int(3),
                            Number::Float(width),
                            Number::Float(height),
                        ])
                        .with_string(svg),
                ))?;
            } else {
                native.reset_attribute(Attribute::ClipShape)?;
            }
            drop(native);
            self.applied_clip_path.replace(next_clip_path);
        }
        if clip_changed || evenodd_in_scene {
            self.interaction.hit_region(self)?;
            self.interaction.sync_clip_intercept(self)?;
        }
        Ok(())
    }
    pub(super) fn apply_style(&self, style: &ViewStyle) -> Result<()> {
        use crate::render::shadow_geometry::{effective_background, has_non_native_outer_shadow};
        self.style_deferred.set(false);
        self.ensure_foreground_paint(style)?;
        let (_, remaining_gradients) = effective_background(style.background_color, style);
        let needs_drawing = remaining_gradients > 0
            || has_non_native_outer_shadow(style, self.scale.get())
            || style.effects.as_ref().is_some_and(|effects| {
                effects
                    .box_shadows
                    .iter()
                    .any(|shadow| shadow.inset && shadow.is_visible())
                    || (effects.background_clip_text
                        && self.kind == ViewKind::Text
                        && (!style.background_color.is_transparent()
                            || !effects.background_images.is_empty()))
            });
        if needs_drawing {
            self.enable_drawing()?;
        }
        if let Some(paint) = self.drawing.borrow().as_ref() {
            let bounds = self.compute_drawing_bounds(style);
            if self.drawing_bounds.replace(bounds) != bounds {
                paint.bounds(bounds)?;
            }
        }
        crate::render::decor::warn_repeating_conic(self, style);
        if let Some(wrapper) = self.wrapper.borrow().as_ref()
            && let Some(composite) = wrapper.composite.borrow().as_ref()
        {
            composite.update(self)?;
        }
        if let Some(image) = self.image.borrow().as_ref() {
            let filter_matrix = match self.effects_plan_for(style).native_color_filter {
                crate::render::effects::NativeColorFilter::ImageMatrix(matrix) => Some(matrix),
                _ => None,
            };
            image.style(style, filter_matrix)?;
        }
        self.apply_background_color_for(style.background_color, style)?;
        self.apply_borders(style)?;
        self.apply_shadow(style)?;
        self.apply_ink_outset(style)?;
        self.apply_visual_style(style)?;
        self.apply_clip()
    }
    pub(crate) fn reset_text_tint(&self) -> Result<()> {
        if self.tint.take().is_some() {
            self.invalidate_paint()?;
        }
        Ok(())
    }

    pub(crate) fn restore_style(&self) -> Result<()> {
        self.apply_style(&self.style.borrow())
    }
}
