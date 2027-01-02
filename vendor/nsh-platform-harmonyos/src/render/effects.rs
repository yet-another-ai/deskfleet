//! Unified CSS filter and effect routing across native ArkUI attributes,
//! GLES composition of native snapshots (`Composite`), and surface-level `Scene` drawing.

use std::fmt::Write as _;

use nsh_core::{BlendMode, ClipPath, Filter, ViewStyle, geometry::size, shape::Segment};

/// Formats `clip` as an SVG path string in physical pixels for ArkUI's
/// `NODE_CLIP_SHAPE` (`ARKUI_CLIP_TYPE_PATH`), matching [`ClipPath::outline`].
pub(crate) fn clip_svg_path(clip: &ClipPath, width_vp: f32, height_vp: f32, scale: f32) -> String {
    let px = |v: f32| {
        let scaled = v * scale;
        if scaled == 0.0 { 0.0 } else { scaled }
    };
    let mut svg = String::with_capacity(192);
    clip.outline(
        size(nsh_core::Points(width_vp), nsh_core::Points(height_vp)),
        &mut |segment| {
            if !svg.is_empty() {
                svg.push(' ');
            }
            match segment {
                Segment::Move(p) => {
                    let _ = write!(svg, "M {} {}", px(p.x.0), px(p.y.0));
                }
                Segment::Line(p) => {
                    let _ = write!(svg, "L {} {}", px(p.x.0), px(p.y.0));
                }
                Segment::Cubic([c1, c2, to]) => {
                    let _ = write!(
                        svg,
                        "C {} {} {} {} {} {}",
                        px(c1.x.0),
                        px(c1.y.0),
                        px(c2.x.0),
                        px(c2.y.0),
                        px(to.x.0),
                        px(to.y.0)
                    );
                }
                Segment::Close => svg.push('Z'),
            }
        },
    );
    svg
}

/// Whether `filter` is a mathematical identity (produces no pixel or bounds change).
pub(crate) fn is_noop_filter(filter: &Filter) -> bool {
    match *filter {
        Filter::Blur(radius) => radius.0 <= 0.0,
        Filter::Brightness(v) | Filter::Contrast(v) | Filter::Saturate(v) => {
            (v - 1.0).abs() <= f32::EPSILON
        }
        Filter::Grayscale(v) | Filter::Sepia(v) | Filter::Invert(v) => v <= 0.0,
        Filter::HueRotate(angle) => {
            let rem = angle.0.rem_euclid(std::f32::consts::TAU);
            rem <= f32::EPSILON || (std::f32::consts::TAU - rem) <= f32::EPSILON
        }
        Filter::Opacity(v) => v >= 1.0,
        Filter::DropShadow { color, .. } => (color.0 & 0xff) == 0,
    }
}

pub(crate) fn active_filter_count(filters: &[Filter]) -> usize {
    filters
        .iter()
        .filter(|filter| !is_noop_filter(filter))
        .count()
}

pub(crate) fn has_active_filters(filters: &[Filter]) -> bool {
    filters.iter().any(|filter| !is_noop_filter(filter))
}

pub(crate) fn has_non_blur_filter(filters: &[Filter]) -> bool {
    filters
        .iter()
        .any(|filter| !is_noop_filter(filter) && !matches!(filter, Filter::Blur(_)))
}

/// Computes a node's combined visual opacity from its animation binding (if
/// present) or static style opacity, multiplied by presentation transitions.
/// Both the native visual layer and `Scene` composition consume this single source.
pub(crate) fn resolve_visual_opacity(
    style_opacity: f32,
    animated_opacity: Option<f32>,
    presentation: f32,
    extra: f32,
    navigation: f32,
) -> f32 {
    animated_opacity.unwrap_or(style_opacity) * presentation * extra * navigation
}

/// Whether `Scene` already owns this node's visual opacity on screen — either
/// because its native layer is exported through a `Composite` texture, or
/// because it is a directly-painted `scene_root` whose composited bitmap is
/// currently drawn onto `wrapper.outer`. Before that bitmap arrives, `false`
/// keeps the node's native opacity active to avoid a 1-frame `1.0` flash.
pub(crate) fn scene_owns_native_opacity(
    scene_active: bool,
    has_composite: bool,
    is_scene_root: bool,
    has_scene_output: bool,
) -> bool {
    scene_active && (has_composite || (is_scene_root && has_scene_output))
}

/// Resolves the `ArkUINode` `Opacity` (`RSNode::SetAlpha`) written to `visual_node()`.
///
/// In ArkUI/Rosen, `Attribute::Opacity` flushes immediately on the child's own
/// `FlushModifyTask`, whereas `Attribute::Visibility` (`Hidden`/`None`) only
/// detaches the child's `RSNode` when its parent `FrameNode` runs
/// `RebuildRenderContextTree()`. Keeping `Opacity == 0.0` whenever a node is
/// hidden (`native_visibility_hidden`) prevents any
/// 1-frame `Alpha = 1.0` flash before parent render-tree rebuilds.
pub(crate) fn resolve_native_node_opacity(
    native_visibility_hidden: bool,
    scene_owns_opacity: bool,
    combined_opacity: f32,
) -> f32 {
    if native_visibility_hidden {
        0.0
    } else if scene_owns_opacity {
        1.0
    } else {
        combined_opacity
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) enum NativeColorFilter {
    #[default]
    None,
    Grayscale(f32),
    Sepia(f32),
    Invert(f32),
    Contrast(f32),
    ImageMatrix([f32; 20]),
}

struct ClassifiedFilters {
    can_run_natively: bool,
    blur: f32,
    opacity: f32,
    color_filter: NativeColorFilter,
}

fn classify_native_filters(
    filters: &[Filter],
    supports_image_color_filter: bool,
) -> ClassifiedFilters {
    let mut blur = 0.0_f32;
    let mut opacity = 1.0_f32;
    let mut color_filter = NativeColorFilter::None;
    let mut color_count = 0_usize;

    for filter in filters.iter().copied().filter(|f| !is_noop_filter(f)) {
        match filter {
            Filter::Blur(radius) => blur = blur.hypot(radius.0.max(0.0)),
            Filter::Opacity(v) => opacity *= v.clamp(0.0, 1.0),
            other => {
                color_count += 1;
                if color_count > 1 {
                    return ClassifiedFilters {
                        can_run_natively: false,
                        blur: 0.0,
                        opacity: 1.0,
                        color_filter: NativeColorFilter::None,
                    };
                }
                if supports_image_color_filter && let Some(matrix) = other.color_matrix() {
                    color_filter = NativeColorFilter::ImageMatrix(matrix);
                } else {
                    color_filter = match other {
                        // Rosen's SetGrayScale/SetSepia multiply alpha by v unless v == 1.0,
                        // and SetBrightness adds (v - 1) instead of multiplying by v.
                        Filter::Grayscale(v) if (v - 1.0).abs() <= 1e-4 => {
                            NativeColorFilter::Grayscale(1.0)
                        }
                        Filter::Sepia(v) if (v - 1.0).abs() <= 1e-4 => {
                            NativeColorFilter::Sepia(1.0)
                        }
                        Filter::Invert(v) if (0.0..=1.0).contains(&v) => {
                            NativeColorFilter::Invert(v.clamp(0.0, 1.0))
                        }
                        Filter::Contrast(v) if (0.0..10.0).contains(&v) => {
                            NativeColorFilter::Contrast(v)
                        }
                        _ => {
                            return ClassifiedFilters {
                                can_run_natively: false,
                                blur: 0.0,
                                opacity: 1.0,
                                color_filter: NativeColorFilter::None,
                            };
                        }
                    };
                }
            }
        }
    }

    if color_count > 0 && blur > 0.0 {
        return ClassifiedFilters {
            can_run_natively: false,
            blur: 0.0,
            opacity: 1.0,
            color_filter: NativeColorFilter::None,
        };
    }

    ClassifiedFilters {
        can_run_natively: true,
        blur,
        opacity,
        color_filter,
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct EffectsContext {
    pub(crate) has_shaders: bool,
    pub(crate) shader_samples_backdrop: bool,
    pub(crate) navigation_capture: bool,
    pub(crate) scene_active: bool,
    pub(crate) composite_active: bool,
    pub(crate) has_native_paint: bool,
    pub(crate) supports_image_color_filter: bool,
    pub(crate) supports_foreground_mask: bool,
    pub(crate) clips_children: bool,
}

/// Single-source projection of where a node's filters, backdrop filters, and
/// blend mode execute.
///
/// Invariants:
/// - `native_blur > 0.0` is mutually exclusive with `requires_texture` and `scene_active`.
/// - `native_backdrop_blur > 0.0` is mutually exclusive with `requires_texture` and `scene_active`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct EffectsPlan {
    /// Layer blur written to `visual_node()` (`Attribute::Blur`).
    pub(crate) native_blur: f32,
    /// Content backdrop blur written to `self.native` (`Attribute::BackdropBlur`).
    pub(crate) native_backdrop_blur: f32,
    /// Layer blend mode written to `visual_node()` (`Attribute::BlendMode`).
    pub(crate) native_blend: BlendMode,
    /// Mask the isolated native subtree in its final foreground paint.
    pub(crate) native_mask: bool,
    /// Native color filter written to `visual_node()` or `ImageView`.
    pub(crate) native_color_filter: NativeColorFilter,
    /// Multiplicative factor from `Filter::Opacity` folded into `visual_node()` opacity.
    pub(crate) native_filter_opacity: f32,
    /// Whether this node's own style/shaders require surface `Scene` composition.
    pub(crate) requires_scene: bool,
    /// Whether this node requires a native snapshot for `Composite`.
    pub(crate) requires_texture: bool,
}

impl EffectsPlan {
    pub(crate) fn allows_deferred_style(self) -> bool {
        !self.requires_texture && !self.requires_scene
    }

    pub(crate) fn compute(style: &ViewStyle, ctx: EffectsContext) -> Self {
        let effects = style.effects.as_ref();
        let filters = effects.map_or(&[][..], |e| e.filters.as_slice());
        let backdrop_filters = effects.map_or(&[][..], |e| e.backdrop_filters.as_slice());
        let masks = effects.map_or(&[][..], |e| e.mask_images.as_slice());
        let has_evenodd_clip = style
            .clip_path()
            .is_some_and(|clip| clip.fill_rule() == nsh_core::canvas::FillRule::EvenOdd);

        let classified = classify_native_filters(filters, ctx.supports_image_color_filter);
        let non_native_filter = !classified.can_run_natively;
        let non_blur_filter = has_non_blur_filter(filters);
        let active_backdrops = active_filter_count(backdrop_filters);
        let non_blur_backdrop = has_non_blur_filter(backdrop_filters);

        // A sampled subtree is rendered in isolation. Compose its backdrop in
        // Scene so the picture does not depend on the live window behind it.
        // ArkUI's `NODE_CLIP_SHAPE` always uses non-zero winding, so `evenodd`
        // polygon clips also compose through `Scene`, which applies `PathFillType::EvenOdd`.
        let own_texture = non_native_filter || ctx.has_shaders || ctx.navigation_capture;
        // Decide eligibility independently of the current renderer. Otherwise
        // leaving a Scene would require first leaving that same Scene.
        let has_border_radius = style
            .corner_radius
            .map(|r| r.unwrap_or(style.border_radius).0)
            .to_array()
            .into_iter()
            .any(|r| r > 0.0);
        let clips_children = style.overflow_hidden || ctx.clips_children;
        // ArkUI `Attribute::Clip` clips children to `BorderRadius`, whereas CSS only
        // clips children to rounded corners when overflow clips; route unclipped
        // rounded masks to `Scene`, which masks only to the rectangular border box.
        let foreground_mask = masks.len() == 1
            && ctx.supports_foreground_mask
            && (!has_border_radius || clips_children)
            && !masks[0].repeating
            && matches!(
                masks[0].kind,
                nsh_core::GradientKind::Linear { .. } | nsh_core::GradientKind::LinearCorner { .. }
            )
            && !own_texture
            && !has_active_filters(filters)
            && active_backdrops == 0
            && style.blend_mode == BlendMode::Normal
            && style.clip_path().is_none()
            && !style.outline.is_visible()
            && !style.borders.widths.any(|v| v.0 > 0.0)
            && effects.is_none_or(|e| e.box_shadows.is_empty());
        let requires_scene = style.blend_mode == BlendMode::PlusDarker
            || ctx.shader_samples_backdrop
            || (!masks.is_empty() && !foreground_mask)
            || has_evenodd_clip
            || active_backdrops > 1
            || non_blur_backdrop
            || (active_backdrops > 0 && (own_texture || non_blur_filter));

        let requires_texture = ctx.navigation_capture
            || (ctx.scene_active && ctx.has_native_paint)
            || non_native_filter
            || ctx.has_shaders;

        let native_active = !ctx.scene_active && !requires_texture && !ctx.composite_active;
        let mut native_blur = 0.0;
        let mut native_backdrop_blur = 0.0;
        let mut native_color_filter = NativeColorFilter::None;
        let mut native_filter_opacity = 1.0;
        if native_active {
            native_blur = classified.blur;
            native_color_filter = classified.color_filter;
            native_filter_opacity = classified.opacity;
            if active_backdrops <= 1 && !non_blur_backdrop && !requires_scene {
                for filter in backdrop_filters {
                    if let Filter::Blur(radius) = filter
                        && radius.0 > 0.0
                    {
                        native_backdrop_blur += radius.0;
                    }
                }
            }
        }

        let native_blend = if ctx.scene_active {
            BlendMode::Normal
        } else {
            style.blend_mode
        };

        Self {
            native_blur,
            native_backdrop_blur,
            native_blend,
            native_mask: foreground_mask && native_active && !requires_scene,
            native_color_filter,
            native_filter_opacity,
            requires_scene,
            requires_texture,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use nsh_core::{Color, Effects, Points, prelude::Radians};

    use super::*;

    fn masked_style(css: &str) -> ViewStyle {
        let mut style = nsh_core::Style::default();
        style
            .set("maskImage", nsh_core::StyleValue::Str(css))
            .unwrap();
        style.view
    }

    #[test]
    fn linear_masks_stay_native_until_a_scene_owns_the_group() {
        for css in [
            "linear-gradient(transparent, black 12px)",
            "linear-gradient(to top, transparent, black 12px)",
            "linear-gradient(to top right, red, transparent 25%, black)",
        ] {
            let style = masked_style(css);
            let ctx = EffectsContext {
                supports_foreground_mask: true,
                has_native_paint: true,
                ..Default::default()
            };
            let plan = EffectsPlan::compute(&style, ctx);
            assert!(plan.native_mask);
            assert!(!plan.requires_texture && !plan.requires_scene);
            let captured = EffectsPlan::compute(
                &style,
                EffectsContext {
                    scene_active: true,
                    ..ctx
                },
            );
            assert!(!captured.native_mask && captured.requires_texture);
            assert!(!captured.requires_scene);
            assert_eq!(plan, EffectsPlan::compute(&style, ctx));
            assert!(!EffectsPlan::compute(&ViewStyle::default(), ctx).native_mask);
        }
    }

    #[test]
    fn unsupported_mask_combinations_keep_scene_composition() {
        let ctx = EffectsContext {
            supports_foreground_mask: true,
            ..Default::default()
        };
        let mask = masked_style("linear-gradient(black, transparent)");
        let mut filtered = mask.clone();
        Arc::make_mut(filtered.effects.as_mut().unwrap())
            .filters
            .push(Filter::Blur(Points(2.0)));
        let mut backdrop = mask.clone();
        Arc::make_mut(backdrop.effects.as_mut().unwrap())
            .backdrop_filters
            .push(Filter::Blur(Points(3.0)));
        let mut blended = mask.clone();
        blended.blend_mode = BlendMode::Multiply;
        for (style, context) in [
            (&mask, EffectsContext::default()),
            (
                &mask,
                EffectsContext {
                    has_shaders: true,
                    ..ctx
                },
            ),
            (
                &mask,
                EffectsContext {
                    navigation_capture: true,
                    ..ctx
                },
            ),
            (&filtered, ctx),
            (&backdrop, ctx),
            (&blended, ctx),
            (&masked_style("radial-gradient(black, transparent)"), ctx),
            (
                &masked_style("linear-gradient(red, blue), linear-gradient(red, transparent)"),
                ctx,
            ),
        ] {
            let plan = EffectsPlan::compute(style, context);
            assert!(plan.requires_scene && !plan.native_mask);
        }
        let non_native = EffectsPlan::compute(
            &mask,
            EffectsContext {
                supports_foreground_mask: false,
                ..ctx
            },
        );
        assert!(non_native.requires_scene && !non_native.native_mask);
        assert!(!non_native.requires_texture && !non_native.allows_deferred_style());
    }

    #[test]
    fn scene_masked_styles_cannot_defer_style_before_scene_registration() {
        let ctx = EffectsContext {
            supports_foreground_mask: true,
            ..Default::default()
        };
        let linear = masked_style("linear-gradient(to right, black, transparent)");
        let radial = masked_style("radial-gradient(circle, transparent 40%, black 100%)");

        let native_linear = EffectsPlan::compute(&linear, ctx);
        assert!(native_linear.native_mask && native_linear.allows_deferred_style());

        let radial_view = EffectsPlan::compute(&radial, ctx);
        assert!(radial_view.requires_scene && !radial_view.requires_texture);
        assert!(!radial_view.allows_deferred_style());

        let gpu_linear = EffectsPlan::compute(
            &linear,
            EffectsContext {
                supports_foreground_mask: false,
                ..ctx
            },
        );
        assert!(gpu_linear.requires_scene && !gpu_linear.requires_texture);
        assert!(!gpu_linear.allows_deferred_style());

        // Toggling a masked ShaderEffect between hidden (no active shader layer)
        // and visible (active shader layer) switches between native mask and Scene.
        let hidden_shader = EffectsPlan::compute(
            &linear,
            EffectsContext {
                has_shaders: false,
                ..ctx
            },
        );
        assert!(hidden_shader.native_mask && !hidden_shader.requires_scene);
        let visible_shader = EffectsPlan::compute(
            &linear,
            EffectsContext {
                has_shaders: true,
                ..ctx
            },
        );
        assert!(
            !visible_shader.native_mask
                && visible_shader.requires_scene
                && visible_shader.requires_texture
        );
    }

    #[test]
    fn unclipped_border_radius_routes_linear_mask_to_scene() {
        let base_ctx = EffectsContext {
            supports_foreground_mask: true,
            ..Default::default()
        };
        let mut rounded = masked_style("linear-gradient(black, transparent)");
        rounded.border_radius = Points(20.0);
        let plan = EffectsPlan::compute(&rounded, base_ctx);
        assert!(plan.requires_scene && !plan.native_mask && !plan.allows_deferred_style());

        let mut single_corner = masked_style("linear-gradient(black, transparent)");
        single_corner.corner_radius.top_left = Some(Points(12.0));
        let corner_plan = EffectsPlan::compute(&single_corner, base_ctx);
        assert!(corner_plan.requires_scene && !corner_plan.native_mask);

        let mut clipped = rounded.clone();
        clipped.overflow_hidden = true;
        let clipped_plan = EffectsPlan::compute(&clipped, base_ctx);
        assert!(clipped_plan.native_mask && !clipped_plan.requires_scene);

        let scroll_plan = EffectsPlan::compute(
            &rounded,
            EffectsContext {
                clips_children: true,
                ..base_ctx
            },
        );
        assert!(scroll_plan.native_mask && !scroll_plan.requires_scene);

        let mut overridden_zero = rounded.clone();
        overridden_zero.corner_radius = nsh_core::Corners::all(Some(Points(0.0)));
        let zero_plan = EffectsPlan::compute(&overridden_zero, base_ctx);
        assert!(zero_plan.native_mask && !zero_plan.requires_scene);
    }

    #[test]
    fn noop_filters_cover_all_identity_variants() {
        assert!(is_noop_filter(&Filter::Brightness(1.0)));
        assert!(is_noop_filter(&Filter::Contrast(1.0)));
        assert!(is_noop_filter(&Filter::Saturate(1.0)));
        assert!(is_noop_filter(&Filter::Grayscale(0.0)));
        assert!(is_noop_filter(&Filter::Sepia(0.0)));
        assert!(is_noop_filter(&Filter::Invert(0.0)));
        assert!(is_noop_filter(&Filter::Opacity(1.0)));
        assert!(is_noop_filter(&Filter::Blur(Points(0.0))));
        assert!(is_noop_filter(&Filter::Blur(Points(-2.0))));
        assert!(is_noop_filter(&Filter::HueRotate(Radians(0.0))));
        assert!(is_noop_filter(&Filter::HueRotate(Radians(
            std::f32::consts::TAU
        ))));
        assert!(is_noop_filter(&Filter::DropShadow {
            offset_x: Points(4.0),
            offset_y: Points(4.0),
            blur: Points(8.0),
            color: Color::TRANSPARENT,
        }));

        assert!(!is_noop_filter(&Filter::Brightness(0.95)));
        assert!(!is_noop_filter(&Filter::Blur(Points(2.0))));
        assert!(!is_noop_filter(&Filter::Opacity(0.5)));
        assert!(!is_noop_filter(&Filter::DropShadow {
            offset_x: Points(0.0),
            offset_y: Points(2.0),
            blur: Points(4.0),
            color: Color::BLACK,
        }));
    }

    #[test]
    fn pure_blur_with_noop_filters_stays_on_native_without_texture_or_scene() {
        let style = ViewStyle {
            effects: Some(Arc::new(Effects {
                filters: vec![Filter::Blur(Points(6.0)), Filter::Brightness(1.0)],
                backdrop_filters: vec![Filter::Brightness(1.0), Filter::Blur(Points(10.0))],
                ..Default::default()
            })),
            ..ViewStyle::default()
        };
        let plan = EffectsPlan::compute(&style, EffectsContext::default());
        assert_eq!(plan.native_blur, 6.0);
        assert_eq!(plan.native_backdrop_blur, 10.0);
        assert!(!plan.requires_texture);
        assert!(!plan.requires_scene);

        let chained = ViewStyle {
            effects: Some(Arc::new(Effects {
                filters: vec![Filter::Blur(Points(3.0)), Filter::Blur(Points(4.0))],
                ..Default::default()
            })),
            ..ViewStyle::default()
        };
        let chained_plan = EffectsPlan::compute(&chained, EffectsContext::default());
        assert!((chained_plan.native_blur - 5.0).abs() < 1e-5);
    }

    #[test]
    fn blur_is_not_double_applied_when_shaders_or_non_blur_filters_export_texture() {
        let style = ViewStyle {
            effects: Some(Arc::new(Effects {
                filters: vec![Filter::Blur(Points(8.0))],
                ..Default::default()
            })),
            ..ViewStyle::default()
        };
        let plan = EffectsPlan::compute(
            &style,
            EffectsContext {
                has_shaders: true,
                ..EffectsContext::default()
            },
        );
        assert!(plan.requires_texture);
        assert_eq!(plan.native_blur, 0.0);

        let retiring = EffectsPlan::compute(
            &style,
            EffectsContext {
                composite_active: true,
                ..EffectsContext::default()
            },
        );
        assert!(!retiring.requires_texture);
        assert_eq!(retiring.native_blur, 0.0);
    }

    #[test]
    fn single_backdrop_blur_combined_with_texture_filter_promotes_to_scene() {
        let style = ViewStyle {
            effects: Some(Arc::new(Effects {
                filters: vec![Filter::Brightness(0.9)],
                backdrop_filters: vec![Filter::Blur(Points(10.0))],
                ..Default::default()
            })),
            ..ViewStyle::default()
        };
        let pre_scene = EffectsPlan::compute(&style, EffectsContext::default());
        assert!(pre_scene.requires_scene);
        assert!(pre_scene.requires_texture);
        assert_eq!(pre_scene.native_backdrop_blur, 0.0);
        assert_eq!(pre_scene.native_blur, 0.0);

        let in_scene = EffectsPlan::compute(
            &style,
            EffectsContext {
                scene_active: true,
                has_native_paint: true,
                ..EffectsContext::default()
            },
        );
        assert!(in_scene.requires_scene);
        assert!(in_scene.requires_texture);
        assert_eq!(in_scene.native_backdrop_blur, 0.0);
        assert_eq!(in_scene.native_blend, BlendMode::Normal);
    }

    #[test]
    fn scene_requirements_follow_current_style_and_shaders() {
        let mut style = ViewStyle {
            blend_mode: BlendMode::PlusDarker,
            ..ViewStyle::default()
        };
        assert!(EffectsPlan::compute(&style, EffectsContext::default()).requires_scene);
        style.blend_mode = BlendMode::Normal;
        assert!(!EffectsPlan::compute(&style, EffectsContext::default()).requires_scene);

        let mut effects = Effects {
            backdrop_filters: vec![Filter::Blur(Points(4.0)), Filter::Blur(Points(8.0))],
            ..Default::default()
        };
        style.effects = Some(Arc::new(effects.clone()));
        assert!(EffectsPlan::compute(&style, EffectsContext::default()).requires_scene);

        effects.backdrop_filters.pop();
        style.effects = Some(Arc::new(effects));
        assert!(!EffectsPlan::compute(&style, EffectsContext::default()).requires_scene);
        assert!(
            EffectsPlan::compute(
                &style,
                EffectsContext {
                    has_shaders: true,
                    ..EffectsContext::default()
                }
            )
            .requires_scene
        );
    }

    #[test]
    fn idle_navigation_shader_keeps_root_and_backdrop_blur_native_until_capture_demanded() {
        let backdrop_style = ViewStyle {
            effects: Some(Arc::new(Effects {
                backdrop_filters: vec![Filter::Blur(Points(12.0))],
                ..Default::default()
            })),
            ..ViewStyle::default()
        };

        // Idle NavShader configuration sets `navigation_capture: false`: zero
        // persistent content snapshots and single backdrop-blur stays native.
        let idle_root = EffectsPlan::compute(&ViewStyle::default(), EffectsContext::default());
        assert!(!idle_root.requires_texture);
        assert!(!idle_root.requires_scene);

        let idle_backdrop = EffectsPlan::compute(&backdrop_style, EffectsContext::default());
        assert!(!idle_backdrop.requires_texture);
        assert!(!idle_backdrop.requires_scene);
        assert_eq!(idle_backdrop.native_backdrop_blur, 12.0);

        // Active transition capture demand enables export only for the capture window.
        let demanded = EffectsPlan::compute(
            &backdrop_style,
            EffectsContext {
                navigation_capture: true,
                ..EffectsContext::default()
            },
        );
        assert!(demanded.requires_texture);
        assert!(demanded.requires_scene);
        assert_eq!(demanded.native_backdrop_blur, 0.0);

        // Releasing the last demand restores the native path.
        let restored = EffectsPlan::compute(&backdrop_style, EffectsContext::default());
        assert_eq!(restored, idle_backdrop);
    }

    #[test]
    fn visual_opacity_uses_animated_value_across_native_and_scene_paths() {
        assert!((resolve_visual_opacity(0.8, None, 1.0, 1.0, 1.0) - 0.8).abs() < 1e-6);
        assert!((resolve_visual_opacity(0.8, Some(0.25), 1.0, 1.0, 1.0) - 0.25).abs() < 1e-6);
        assert!((resolve_visual_opacity(0.8, Some(0.5), 0.5, 0.8, 0.5) - 0.1).abs() < 1e-6);
        // Unbinding restores the static style opacity without losing presentation factors.
        assert!((resolve_visual_opacity(0.6, None, 0.5, 1.0, 1.0) - 0.3).abs() < 1e-6);
    }

    #[test]
    fn native_node_opacity_stays_zero_while_visibility_hidden() {
        assert_eq!(resolve_native_node_opacity(true, false, 1.0), 0.0);
        assert_eq!(resolve_native_node_opacity(true, true, 0.8), 0.0);
        assert!((resolve_native_node_opacity(false, false, 0.75) - 0.75).abs() < 1e-6);
        assert!((resolve_native_node_opacity(false, true, 0.25) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn directly_painted_scene_root_neutralizes_native_opacity_only_when_output_present() {
        // Before the first Scene bitmap arrives, keep native opacity intact on
        // wrapper.outer so wrapper.content does not flash at alpha 1.0.
        let pre_output = scene_owns_native_opacity(true, false, true, false);
        assert!(!pre_output);
        assert!((resolve_native_node_opacity(false, pre_output, 0.5) - 0.5).abs() < 1e-6);

        // Once the Scene bitmap is present for this directly-painted scene_root,
        // neutralize wrapper.outer to 1.0 so Scene opacity is not applied twice.
        let with_output = scene_owns_native_opacity(true, false, true, true);
        assert!(with_output);
        assert!((resolve_native_node_opacity(false, with_output, 0.5) - 1.0).abs() < 1e-6);
        assert_eq!(resolve_native_node_opacity(true, with_output, 0.5), 0.0);

        // Composite-exported Scene nodes neutralize native opacity immediately,
        // while non-root direct descendants without a Composite keep native
        // opacity until their ancestor scene_root hides wrapper.content.
        assert!(scene_owns_native_opacity(true, true, false, false));
        assert!(!scene_owns_native_opacity(true, false, false, true));

        // Leaving Scene restores native opacity even if stale flags were set.
        let restored = scene_owns_native_opacity(false, true, true, true);
        assert!(!restored);
        assert!((resolve_native_node_opacity(false, restored, 0.5) - 0.5).abs() < 1e-6);
    }

    #[test]
    fn image_and_exact_color_filters_route_natively_without_texture_export() {
        for filter in [
            Filter::Grayscale(1.0),
            Filter::Sepia(1.0),
            Filter::Brightness(0.5),
            Filter::Saturate(1.5),
            Filter::HueRotate(Radians(1.2)),
        ] {
            let style = ViewStyle {
                effects: Some(Arc::new(Effects {
                    filters: vec![filter, Filter::Opacity(0.8)],
                    ..Default::default()
                })),
                ..ViewStyle::default()
            };
            let image_plan = EffectsPlan::compute(
                &style,
                EffectsContext {
                    supports_image_color_filter: true,
                    ..EffectsContext::default()
                },
            );
            assert!(!image_plan.requires_texture);
            assert!(!image_plan.requires_scene);
            assert!(matches!(
                image_plan.native_color_filter,
                NativeColorFilter::ImageMatrix(_)
            ));
            assert!((image_plan.native_filter_opacity - 0.8).abs() < 1e-6);
        }

        let view_grayscale = ViewStyle {
            effects: Some(Arc::new(Effects {
                filters: vec![Filter::Grayscale(1.0)],
                ..Default::default()
            })),
            ..ViewStyle::default()
        };
        let plan = EffectsPlan::compute(&view_grayscale, EffectsContext::default());
        assert!(!plan.requires_texture);
        assert_eq!(plan.native_color_filter, NativeColorFilter::Grayscale(1.0));
    }

    #[test]
    fn polygon_clip_uses_resolved_vertices_for_ink_and_hits() {
        use nsh_core::{Points, Style, StyleValue, geometry::point};
        let mut style = Style::default();
        style
            .set(
                "clipPath",
                StyleValue::Str("polygon(25% 0, 100% 0, 25% calc(100% - 5px))"),
            )
            .unwrap();
        let clip = style.view.clip_path().unwrap();
        assert_eq!(
            clip_svg_path(clip, 80.0, 40.0, 2.0),
            "M 40 0 L 160 0 L 40 70 Z"
        );
        let size = size(Points(80.0), Points(40.0));
        assert!(clip.contains(size, point(Points(25.0), Points(5.0))));
        assert!(!clip.contains(size, point(Points(70.0), Points(30.0))));
        assert!(!EffectsPlan::compute(&style.view, EffectsContext::default()).requires_scene);

        let mut evenodd = Style::default();
        evenodd
            .set(
                "clipPath",
                StyleValue::Str("polygon(evenodd, 50% 0%, 20% 100%, 100% 38%, 0% 38%, 80% 100%)"),
            )
            .unwrap();
        assert!(EffectsPlan::compute(&evenodd.view, EffectsContext::default()).requires_scene);
    }

    #[test]
    fn clip_svg_path_scales_to_pixels_and_closes() {
        let clip = nsh_core::ClipInset::new()
            .inset(nsh_core::Points(4.0))
            .rounded(nsh_core::Points(8.0));
        let path = clip_svg_path(&clip.into(), 100.0, 60.0, 2.0);
        assert!(path.starts_with("M "));
        assert!(path.ends_with(" Z"));
        // Left edge at 4vp * 2 = 8px, plus 8vp * 2 = 16px corner radius => M 24 8.
        assert!(path.starts_with("M 24 8 L 176 8 "));
        // Percentage inset resolves against box dimensions before pixel scaling.
        let half = nsh_core::ClipInset::new().left(nsh_core::geometry::Percentage(0.5));
        let half_path = clip_svg_path(&half.into(), 100.0, 40.0, 3.0);
        assert!(half_path.starts_with("M 150 0 L 300 0 "));
    }
}
