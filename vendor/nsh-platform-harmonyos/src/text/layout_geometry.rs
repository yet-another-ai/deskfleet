//! Pure-Rust text recording bounds, ink overflow, and end-ellipsis whitespace trimming.

use nsh_core::{AttributedText, EllipsizeMode, Points, TextSpan};

/// Converts NSH's CSS-signed `baseline_shift` (positive = upward, negative = downward)
/// to the value expected by HarmonyOS `OH_Drawing_TextStyleSetBaselineShift`.
///
/// Although the NDK header comment says positive shifts upward, HarmonyOS ArkGraphics
/// applies `baselineShift` along screen Y-down coordinates (positive shifts downward,
/// negative shifts upward). Negating keeps glyphs and native decorations aligned with
/// `crate::text::decoration` and CSS `vertical-align`.
pub(crate) fn oh_drawing_baseline_shift(shift: Points) -> f64 {
    -f64::from(shift.0)
}

/// Pixel dimensions and clipping policy for one text paragraph's native `Recording`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct RecordingBox {
    /// Width of the recording canvas in device pixels.
    pub(crate) width_px: i32,
    /// Height of the recording canvas in device pixels.
    pub(crate) height_px: i32,
    /// Positive vertical padding (in points) translated down inside the recording
    /// so top accents/decorations above `y = 0` are not cut off.
    pub(crate) padding_top_pt: f32,
    /// Placement offset (`-padding_top_pt`) applied when replaying the recording.
    pub(crate) origin_y_pt: f32,
    /// Optional horizontal clip boundary (in pixels from recording `x = 0`) when
    /// `text-clip` truncates a line horizontally.
    pub(crate) clip_width_px: Option<i32>,
    /// Optional vertical clip boundary (in pixels from recording `y = 0`) when
    /// lines are truncated by `numberOfLines` (`text-clip`) or a shorter box.
    pub(crate) clip_bottom_px: Option<i32>,
}

/// Computes the recording dimensions and clip boundaries for a laid-out paragraph.
///
/// Follows NSH's cross-platform text rules:
/// - Uncut text is not clipped at its line box: ascenders/accents above the first line
///   and descenders (`g`, `j`, `p`, `q`, `y` when `lineHeight == fontSize`) below the
///   last line, as well as `whitespace-nowrap` lines wider than their box, draw whole
///   unless the `<Text>` view itself has `overflow: "hidden"` (handled natively by ArkUI).
/// - Vertically cut text (`numberOfLines` with `text-clip`, or lines exceeding `box_height`
///   by more than 1 pt) clips only at the bottom, preserving first-line top accents.
#[allow(clippy::too_many_arguments)]
pub(crate) fn compute_recording_box(
    box_width: f32,
    box_height: f32,
    paragraph_height: f32,
    longest_line: f32,
    max_font_size: f32,
    decoration_top: f32,
    decoration_bottom: f32,
    max_lines: u32,
    ellipsize: EllipsizeMode,
    exceeded_max_lines: bool,
    scale: f32,
) -> RecordingBox {
    let scale = scale.max(0.01);
    let em = max_font_size.clamp(0.0, 128.0);
    let cut_y = (max_lines > 0 && ellipsize == EllipsizeMode::Clip && exceeded_max_lines)
        || paragraph_height > box_height + 1.0;
    let cut_x = max_lines > 0 && ellipsize == EllipsizeMode::Clip && longest_line > box_width + 0.5;

    let ink_top = decoration_top.min(-em * 0.5);
    let padding_top_pt = (-ink_top * scale).ceil() / scale;
    let origin_y_pt = -padding_top_pt;

    let (bottom_pt, clip_bottom_px) = if cut_y {
        let shown = box_height.max(0.0);
        let clip_px = ((shown + padding_top_pt).max(0.0) * scale).round() as i32;
        (shown, Some(clip_px))
    } else {
        let natural_bottom = paragraph_height.max(box_height) + em * 0.5;
        (decoration_bottom.max(natural_bottom), None)
    };

    let (right_pt, clip_width_px) = if cut_x {
        let shown_w = box_width.max(0.0);
        let clip_px = (f64::from(shown_w) * f64::from(scale))
            .ceil()
            .min(f64::from(i32::MAX)) as i32;
        (shown_w, Some(clip_px))
    } else {
        let overhang = if longest_line > 0.0 {
            (em * 0.25).ceil()
        } else {
            0.0
        };
        (box_width.max(longest_line + overhang).max(0.0), None)
    };

    let width_px = if box_width <= 0.0 && longest_line <= 0.0 {
        0
    } else {
        (f64::from(right_pt) * f64::from(scale))
            .ceil()
            .min(f64::from(i32::MAX)) as i32
    };
    let height_px = if box_height <= 0.0 && paragraph_height <= 0.0 {
        0
    } else {
        (f64::from((bottom_pt + padding_top_pt).max(0.0)) * f64::from(scale))
            .ceil()
            .min(f64::from(i32::MAX)) as i32
    };

    RecordingBox {
        width_px,
        height_px,
        padding_top_pt,
        origin_y_pt,
        clip_width_px,
        clip_bottom_px,
    }
}

/// Unions a node's base pixel drawing bounds `[x, y, width, height]` with its unclipped
/// text recording rectangle `[tx, ty, rec_w, rec_h]`.
pub(crate) fn union_text_drawing_bounds(
    base: [i32; 4],
    clips_children: bool,
    text_rect: Option<[i32; 4]>,
) -> [i32; 4] {
    if clips_children {
        return base;
    }
    let Some([tx, ty, tw, th]) = text_rect else {
        return base;
    };
    if tw <= 0 || th <= 0 {
        return base;
    }
    let [bx, by, bw, bh] = base;
    if bw <= 0 && bh <= 0 {
        return [tx, ty, tw, th];
    }
    let left = bx.min(tx);
    let top = by.min(ty);
    let right = bx.saturating_add(bw).max(tx.saturating_add(tw));
    let bottom = by.saturating_add(bh).max(ty.saturating_add(th));
    [
        left,
        top,
        right.saturating_sub(left),
        bottom.saturating_sub(top),
    ]
}

/// Converts a UTF-16 code unit offset in `text` to a valid UTF-8 byte boundary.
pub(crate) fn utf16_to_byte(text: &str, target_utf16: usize) -> usize {
    if target_utf16 == 0 {
        return 0;
    }
    let mut utf16 = 0usize;
    for (byte_idx, ch) in text.char_indices() {
        if utf16 >= target_utf16 {
            return byte_idx;
        }
        utf16 += ch.len_utf16();
    }
    text.len()
}

/// When an end-ellipsized paragraph (`EllipsizeMode::Tail`) broke right after
/// whitespace (`"for the catalogue …"`), builds a display-only `AttributedText`
/// with that trailing whitespace stripped and `"…"` appended in the preceding
/// character's span style (`"for the catalogue…"`).
pub(crate) fn trim_end_ellipsis_source(
    source: &AttributedText,
    line_start_utf16: usize,
    cut_utf16: usize,
) -> Option<AttributedText> {
    if source.max_lines == 0
        || source.ellipsize != EllipsizeMode::Tail
        || cut_utf16 <= line_start_utf16
    {
        return None;
    }
    let start_byte = utf16_to_byte(&source.text, line_start_utf16);
    let cut_byte = utf16_to_byte(&source.text, cut_utf16);
    if cut_byte <= start_byte {
        return None;
    }
    let line_slice = &source.text[start_byte..cut_byte];
    let mut trimmed_slice_len = line_slice.len();
    let mut stripped_utf16 = 0usize;
    for ch in line_slice.chars().rev() {
        if ch.is_whitespace() {
            trimmed_slice_len -= ch.len_utf8();
            stripped_utf16 += ch.len_utf16();
        } else {
            break;
        }
    }
    if stripped_utf16 == 0 || trimmed_slice_len == 0 {
        return None;
    }
    let word_end_byte = start_byte + trimmed_slice_len;
    let word_end_utf16 = cut_utf16.saturating_sub(stripped_utf16) as u32;
    if word_end_utf16 == 0 {
        return None;
    }

    let mut trimmed = source.clone();
    trimmed.max_lines = 0;
    trimmed.text.truncate(word_end_byte);
    trimmed.text.push('…');

    trimmed.attachments.retain(|a| a.index < word_end_utf16);
    let ellipsis_style = source
        .spans
        .iter()
        .find(|s| s.start < word_end_utf16 && s.end >= word_end_utf16)
        .or_else(|| source.spans.last())
        .map(|s| s.style)
        .unwrap_or_default();

    let mut spans = Vec::with_capacity(source.spans.len() + 1);
    for span in &source.spans {
        if span.start >= word_end_utf16 {
            break;
        }
        let end = span.end.min(word_end_utf16);
        if end > span.start {
            spans.push(TextSpan {
                start: span.start,
                end,
                style: span.style,
            });
        }
    }
    if let Some(last) = spans.last_mut()
        && last.end == word_end_utf16
        && last.style == ellipsis_style
    {
        last.end = word_end_utf16 + 1;
    } else {
        spans.push(TextSpan {
            start: word_end_utf16,
            end: word_end_utf16 + 1,
            style: ellipsis_style,
        });
    }
    trimmed.spans = spans;
    Some(trimmed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use nsh_core::ResolvedTextStyle;

    #[test]
    fn uncut_text_preserves_descender_and_nowrap_overflow_without_clipping() {
        let rec = compute_recording_box(
            160.0,
            14.0,
            14.0,
            230.4,
            14.0,
            0.0,
            14.0,
            0,
            EllipsizeMode::Tail,
            false,
            3.0,
        );
        assert_eq!(rec.clip_width_px, None);
        assert_eq!(rec.clip_bottom_px, None);
        // Width covers the 230.4pt nowrap line plus overhang (> 160 * 3 = 480px).
        assert!(rec.width_px >= 692, "width_px={}", rec.width_px);
        // Height covers 7pt top accent margin + 14pt box + 7pt descender margin (28 * 3 = 84px).
        assert_eq!(rec.padding_top_pt, 7.0);
        assert_eq!(rec.origin_y_pt, -7.0);
        assert_eq!(rec.height_px, 84);
    }

    #[test]
    fn clipped_line_limit_cuts_bottom_while_keeping_top_accents() {
        let rec = compute_recording_box(
            200.0,
            40.0,
            60.0,
            180.0,
            16.0,
            0.0,
            40.0,
            2,
            EllipsizeMode::Clip,
            true,
            2.0,
        );
        assert_eq!(rec.padding_top_pt, 8.0);
        assert_eq!(rec.clip_bottom_px, Some(96)); // (40 + 8) * 2
        assert_eq!(rec.clip_width_px, None);
    }

    #[test]
    fn drawing_bounds_widen_for_unclipped_text_and_stay_fixed_when_clipping() {
        let base = [0, 0, 480, 60];
        let text = Some([12, -21, 700, 102]);
        assert_eq!(
            union_text_drawing_bounds(base, false, text),
            [0, -21, 712, 102]
        );
        assert_eq!(union_text_drawing_bounds(base, true, text), base);
    }

    #[test]
    fn trim_end_ellipsis_strips_trailing_spaces_and_nbsp_before_ellipsis() {
        let mut text = AttributedText {
            max_lines: 1,
            ellipsize: EllipsizeMode::Tail,
            ..AttributedText::default()
        };
        let style = ResolvedTextStyle::default();
        text.push("for the catalogue \u{00a0}service", style);
        // Suppose layout cut right before "service" (UTF-16 index 19, after " \u{00a0}").
        let trimmed = trim_end_ellipsis_source(&text, 0, 19).expect("trimmed");
        assert_eq!(trimmed.text, "for the catalogue…");
        assert_eq!(trimmed.max_lines, 0);
        assert_eq!(trimmed.spans.len(), 1);
        assert_eq!(trimmed.spans[0].start, 0);
        assert_eq!(trimmed.spans[0].end, 18);

        // No space before cut: returns None.
        assert!(trim_end_ellipsis_source(&text, 0, 17).is_none());
    }

    #[test]
    fn oh_drawing_baseline_shift_negates_css_sign_into_y_down_coords() {
        assert_eq!(oh_drawing_baseline_shift(Points(10.0)), -10.0);
        assert_eq!(oh_drawing_baseline_shift(Points(-6.0)), 6.0);
        assert_eq!(oh_drawing_baseline_shift(Points::ZERO), 0.0);
    }
}
