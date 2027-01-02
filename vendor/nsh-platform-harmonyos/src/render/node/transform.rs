//! Native transforms shared by presentation and input coordinates.

use nsh_core::{Points, ViewStyle};
use ohos_arkui_binding::{
    common::attribute::ArkUINodeAttributeNumber as Number,
    component::attribute::ArkUICommonAttribute,
    types::{advanced::NodeDirtyFlag, attribute::ArkUINodeAttributeType as Attribute},
};

use super::{Node, Result};

impl Node {
    pub(crate) fn is_settled_popped_screen(&self) -> bool {
        self.screen.try_borrow().ok().is_some_and(|screen| {
            screen
                .as_ref()
                .is_some_and(|screen| screen.popped.get() && screen.is_unanimated())
        })
    }
    pub(crate) fn desired_visibility(&self) -> i32 {
        if self.retained.get() || !self.header_item_visible() || self.is_settled_popped_screen() {
            2
        } else if self
            .screen
            .borrow()
            .as_ref()
            .is_some_and(|screen| !screen.paint_visible())
        {
            1
        } else {
            i32::from(self.style.borrow().hidden)
        }
    }
    pub(crate) fn native_visibility_hidden(&self) -> bool {
        self.desired_visibility() != 0 || self.backface_away.get()
    }
    fn notify_mount_parent_visibility_hidden(&self) -> Result<()> {
        if let Some(parent) = self.mount_parent.borrow().upgrade()
            && let Ok(parent_node) = parent.try_borrow()
            && parent_node.is_owned()
        {
            parent_node.mark_dirty(NodeDirtyFlag::NeedLayout)?;
            parent_node.mark_dirty(NodeDirtyFlag::NeedRender)?;
        }
        Ok(())
    }
    /// Native child-plane transform, calculated once for a hit-test descent.
    pub(crate) fn input_children_transform(&self) -> Result<nsh_core::Matrix> {
        use nsh_core::{Matrix, TransformKind as K};
        let Some(scroll) = self.scroll.borrow().as_ref().cloned() else {
            return Ok(Matrix::IDENTITY);
        };
        let content = scroll.content.borrow().layout_position_in_window()?;
        let origin = self.native.borrow().layout_position_in_window()?;
        let offset = (
            (content.x - origin.x) as f64 / self.scale.get() as f64 + scroll.centering().0 as f64,
            (content.y - origin.y) as f64 / self.scale.get() as f64 + scroll.centering().1 as f64,
        );
        let matrix = Matrix::of(K::Scale, scroll.scale() as f64)
            .mul(&Matrix::of(K::TranslateX, offset.0))
            .mul(&Matrix::of(K::TranslateY, offset.1));
        Ok(if scroll.mirrored() {
            matrix
                .mul(&Matrix::of(K::ScaleX, -1.0))
                .mul(&Matrix::of(K::TranslateX, self.frame.get().width as f64))
        } else {
            matrix
        })
    }
    pub(crate) fn input_in_plane(&self, plane: &nsh_core::Matrix) -> Result<nsh_core::Matrix> {
        use nsh_core::{Matrix, TransformKind as K};
        // Mounted nodes are direct children of the native child plane, including
        // wrappers and screen header offsets. This local query is O(1).
        let position = self.mounted().borrow().layout_position()?;
        Ok(self
            .input_transform
            .get()
            .mul(&Matrix::of(
                K::TranslateX,
                position.x as f64 / self.scale.get() as f64,
            ))
            .mul(&Matrix::of(
                K::TranslateY,
                position.y as f64 / self.scale.get() as f64,
            ))
            .mul(plane))
    }
    pub(crate) fn input_to_parent(&self, parent: &Node) -> Result<nsh_core::Matrix> {
        self.input_in_plane(&parent.input_children_transform()?)
    }
    pub(crate) fn input_in_root(&self, root: &Node) -> Result<Option<nsh_core::Matrix>> {
        if self.id == root.id {
            return Ok(Some(nsh_core::Matrix::IDENTITY));
        }
        let Some(parent) = self.parent_node.borrow().upgrade() else {
            return Ok(None);
        };
        parent
            .input_in_root(root)?
            .map(|world| self.input_to_parent(&parent).map(|m| m.mul(&world)))
            .transpose()
    }
    pub(crate) fn pin(&self, x: f32, y: f32) -> Result<()> {
        if self.pinned.replace((x, y)) != (x, y) {
            self.apply_z_index()?;
            self.transform(&self.style.borrow(), |_| None)?;
            self.animator.apply_node(self)?;
        }
        Ok(())
    }
    pub(crate) fn presentation(&self, alpha: f32, y: f32) -> Result<()> {
        let old = self.presentation.replace((alpha, y));
        if old != (alpha, y) {
            let style = self.style.borrow();
            if old.0 != alpha {
                self.apply_opacity(style.opacity)?;
            }
            if old.1 != y {
                self.transform(&style, |_| None)?;
            }
            drop(style);
            self.animator.apply_node(self)?;
        }
        Ok(())
    }
    pub(crate) fn set_keyboard_pan(&self, shift: f32) -> Result<()> {
        let pan_y = -shift.max(0.0);
        if self.keyboard_pan.replace(pan_y) != pan_y {
            let style = self.style.borrow();
            self.transform(&style, |_| None)?;
            drop(style);
            self.animator.apply_node(self)?;
        }
        Ok(())
    }
    pub(crate) fn keyboard_pan_shift(&self) -> f32 {
        (-self.keyboard_pan.get()).max(0.0)
    }
    /// Settled, unpanned local transform used for keyboard-avoidance geometry.
    /// Excludes transient presentation/transition offsets (`extra`, sheet
    /// `presentation`, navigation slide, and our own `keyboard_pan`) while
    /// preserving layout transforms, sticky `pinned` offsets, and RTL scroll
    /// mirroring against the node's target `laid_out_frame`.
    pub(crate) fn laid_out_transform(
        &self,
        frame: crate::render::geometry::Rect,
    ) -> nsh_core::Matrix {
        use nsh_core::{Matrix, TransformKind as K};
        let parent_mirrored = self.parent_node.borrow().upgrade().is_some_and(|parent| {
            parent
                .scroll
                .borrow()
                .as_ref()
                .is_some_and(|scroll| scroll.mirrored())
        });
        let pinned = self.pinned.get();
        let live = self.live.borrow();
        let style_ref;
        let style: &ViewStyle = match live.as_ref().and_then(|live| live.target_style()) {
            Some(target) => target,
            None => {
                style_ref = self.style.borrow();
                &style_ref
            }
        };
        if style.transform.ops().is_empty() && !parent_mirrored && pinned == (0.0, 0.0) {
            return Matrix::IDENTITY;
        }
        let mut m = style
            .transform
            .matrix(|i| self.animator.bound_transform(self.id, i));
        if parent_mirrored {
            m = Matrix::of(K::ScaleX, -1.0).mul(&m);
        }
        let mut matrix = m.0;
        matrix[12] += pinned.0 as f64;
        matrix[13] += pinned.1 as f64;
        let ox = style
            .transform_origin
            .x
            .to_points(
                nsh_core::geometry::AbsoluteLength::Points(Points(frame.width)),
                nsh_core::geometry::REM_SIZE,
            )
            .0 as f64;
        let oy = style
            .transform_origin
            .y
            .to_points(
                nsh_core::geometry::AbsoluteLength::Points(Points(frame.height)),
                nsh_core::geometry::REM_SIZE,
            )
            .0 as f64;
        let oz = style.transform_origin.z.0 as f64;
        let mut before = Matrix::IDENTITY;
        before.0[12] = -ox;
        before.0[13] = -oy;
        before.0[14] = -oz;
        let mut after = Matrix::IDENTITY;
        after.0[12] = ox;
        after.0[13] = oy;
        after.0[14] = oz;
        before.mul(&Matrix(matrix)).mul(&after)
    }
    pub(crate) fn transform(
        &self,
        style: &ViewStyle,
        value: impl Fn(usize) -> Option<f32>,
    ) -> Result<()> {
        use nsh_core::{Matrix, TransformKind as K};
        let visual = self.visual_node();
        self.sync_visual_node(&visual);
        let extra = self.extra.get().1;
        let pinned = self.pinned.get();
        let scale = self.scale.get() as f64;
        // Snap screen-slide and modal-sheet offsets to physical pixels (matching
        // Android StackBox.place) so glyph & shadow caches do not miss per frame.
        let nav_x_px = (self.navigation_presentation.get().1 as f64 * scale).round();
        let pres_y_px =
            ((self.presentation.get().1 + self.keyboard_pan.get()) as f64 * scale).round();
        let nav_x = nav_x_px / scale;
        let pres_y = pres_y_px / scale;
        let parent_mirrored = self.parent_node.borrow().upgrade().is_some_and(|parent| {
            parent
                .scroll
                .borrow()
                .as_ref()
                .is_some_and(|scroll| scroll.mirrored())
        });
        let content_scale = self.parent_content_scale();
        let is_identity = content_scale.is_none()
            && style.transform.ops().is_empty()
            && !parent_mirrored
            && extra == crate::render::transition::Extra::NONE
            && pinned == (0.0, 0.0)
            && nav_x == 0.0
            && pres_y == 0.0;
        let mut applied = self.applied.get();
        let native = visual.borrow();
        // ArkUI removes invisible FrameNodes from its RS child list. Rosen's
        // texture-export switch replays that list into the other renderer but
        // does not clear children left there by an earlier export. Retained
        // navigation screens therefore hide their content, while their stable
        // presentation host stays in both trees and receives opacity = 0.
        // Native visibility still excludes the content from input/accessibility.
        let visibility_node = if self.kind == nsh_core::ViewKind::Screen {
            &self.native
        } else {
            &visual
        };
        if is_identity {
            self.backface_away.set(false);
            let visibility = self.desired_visibility();
            let visibility_changed = applied.visibility != visibility;
            if visibility_changed {
                visibility_node
                    .borrow()
                    .set_i32_attribute(Attribute::Visibility, visibility)?;
                applied.visibility = visibility;
            }
            if applied.transform.is_some() {
                native.reset_attribute(Attribute::Transform)?;
                applied.transform = None;
                self.invalidate_ink(applied.ink_outset)?;
            }
            self.applied.set(applied);
            drop(native);
            if visibility_changed {
                self.apply_opacity(style.opacity)?;
                if visibility != 0 {
                    self.notify_mount_parent_visibility_hidden()?;
                }
            }
            if self.input_transform.replace(Matrix::IDENTITY) != Matrix::IDENTITY {
                self.invalidate_composites();
            }
            if self.scene_active() {
                self.invalidate_scene();
            }
            return Ok(());
        }
        let mut m = style.transform.matrix(value);
        if parent_mirrored {
            m = Matrix::of(K::ScaleX, -1.0).mul(&m);
        }
        let m = if extra == crate::render::transition::Extra::NONE {
            m
        } else {
            Matrix::of(K::Scale, extra.scale as f64)
                .mul(&Matrix::of(K::Rotate, extra.rotate.to_degrees() as f64))
                .mul(&Matrix::of(
                    K::TranslateY,
                    (extra.shift_y.0 * self.frame.get().height) as f64,
                ))
                .mul(&m)
        };
        let mut matrix = m.0;
        let pure_presentation_shift = content_scale.is_none()
            && style.transform.ops().is_empty()
            && !parent_mirrored
            && extra == crate::render::transition::Extra::NONE
            && pinned == (0.0, 0.0);
        matrix[12] += pinned.0 as f64 + nav_x;
        matrix[13] += pres_y + pinned.1 as f64;
        let frame = self.frame.get();
        let ox = style
            .transform_origin
            .x
            .to_points(
                nsh_core::geometry::AbsoluteLength::Points(Points(frame.width)),
                nsh_core::geometry::REM_SIZE,
            )
            .0;
        let oy = style
            .transform_origin
            .y
            .to_points(
                nsh_core::geometry::AbsoluteLength::Points(Points(frame.height)),
                nsh_core::geometry::REM_SIZE,
            )
            .0;
        let oz = style.transform_origin.z.0;
        let center = [ox, oy, oz];
        if let Some((k, offset)) = content_scale {
            let follow =
                crate::render::transition::FrameContent::child_matrix(k, offset, frame, center);
            matrix = Matrix(matrix).mul(&follow).0;
        }
        // ArkUI matrices translate in pixels; core matrices use surface vp.
        let mut raw_values = [0.0f32; 16];
        for (i, v) in matrix.into_iter().enumerate() {
            raw_values[i] = (v * if matches!(i, 12..=14) {
                scale
            } else if matches!(i, 3 | 7 | 11) {
                1.0 / scale
            } else {
                1.0
            }) as f32;
        }
        let pure_translation = (raw_values[0] - 1.0).abs() <= 1e-5
            && raw_values[1].abs() <= 1e-5
            && raw_values[2].abs() <= 1e-5
            && raw_values[3].abs() <= 1e-5
            && raw_values[4].abs() <= 1e-5
            && (raw_values[5] - 1.0).abs() <= 1e-5
            && raw_values[6].abs() <= 1e-5
            && raw_values[7].abs() <= 1e-5
            && raw_values[8].abs() <= 1e-5
            && raw_values[9].abs() <= 1e-5
            && (raw_values[10] - 1.0).abs() <= 1e-5
            && raw_values[11].abs() <= 1e-5
            && raw_values[14].abs() <= 1e-5
            && (raw_values[15] - 1.0).abs() <= 1e-5;
        if pure_presentation_shift {
            raw_values[12] = nav_x_px as f32;
            raw_values[13] = pres_y_px as f32;
        } else if pure_translation {
            raw_values[12] = raw_values[12].round();
            raw_values[13] = raw_values[13].round();
        }
        if applied.transform != Some(raw_values) {
            let values = raw_values.map(Number::Float);
            native.set_number_slice_attribute(Attribute::Transform, &values)?;
            applied.transform = Some(raw_values);
            self.invalidate_ink(applied.ink_outset)?;
        }
        self.backface_away
            .set(style.backface_hidden && m.0[10] < 0.0);
        let visibility = {
            let desired = self.desired_visibility();
            if desired != 0 {
                desired
            } else {
                i32::from(self.backface_away.get())
            }
        };
        let visibility_changed = applied.visibility != visibility;
        if visibility_changed {
            visibility_node
                .borrow()
                .set_i32_attribute(Attribute::Visibility, visibility)?;
            applied.visibility = visibility;
        }
        if applied.transform_center != center {
            native.set_attribute(Attribute::TransformCenter, center.into())?;
            applied.transform_center = center;
        }
        self.applied.set(applied);
        drop(native);
        if visibility_changed {
            self.apply_opacity(style.opacity)?;
            if visibility != 0 {
                self.notify_mount_parent_visibility_hidden()?;
            }
        }
        let origin = (ox as f64, oy as f64, oz as f64);
        let mut before = Matrix::IDENTITY;
        before.0[12] = -origin.0;
        before.0[13] = -origin.1;
        before.0[14] = -origin.2;
        let mut after = Matrix::IDENTITY;
        after.0[12] = origin.0;
        after.0[13] = origin.1;
        after.0[14] = origin.2;
        let transform = before.mul(&Matrix(matrix)).mul(&after);
        if self.input_transform.replace(transform) != transform {
            self.invalidate_composites();
        }
        if self.scene_active() {
            self.invalidate_scene();
        }
        Ok(())
    }
    pub(crate) fn navigation_presentation(&self, alpha: f32, x: f32) -> Result<()> {
        let old = self.navigation_presentation.replace((alpha, x));
        if old != (alpha, x) {
            let style = self.style.borrow();
            if old.0 != alpha {
                self.apply_opacity(style.opacity)?;
            }
            if old.1 != x {
                self.transform(&style, |_| None)?;
            }
            drop(style);
            self.animator.apply_node(self)?;
        }
        Ok(())
    }
}
