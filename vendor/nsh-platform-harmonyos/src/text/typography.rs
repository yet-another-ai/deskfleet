//! Engine-thread typography. Completed native drawing commands and selection geometry
//! cross to the UI thread. Engine snapshots retain paragraphs for on-demand line
//! metrics; mount snapshots own only commands and interaction geometry.

use std::{
    cell::RefCell,
    ffi::{CString, c_char, c_int, c_void},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU32, AtomicUsize, Ordering},
    },
};

use nsh_core::{
    AttachmentAlignments, AttributedText, Color, FontExtent, Point, Points, Size, TextAlign,
    TextEngine, TextLayout, TextOptions, VerticalAlign,
};
use ohos_drawing_binding::{
    Canvas, DrawingFontMetrics, FontSlant, FontStyle, FontWeight, FontWidth, TextDirection,
    TextStyle, Typography, TypographyBuilder, TypographyStyle,
};
use unicode_segmentation::UnicodeSegmentation;

pub(crate) fn argb(color: Color) -> u32 {
    color.0.rotate_right(8)
}

unsafe extern "C" {
    fn OH_Drawing_TextStyleSetBaselineShift(style: *mut c_void, shift: f64);
    fn OH_Drawing_SetTypographyTextUseLineStyle(style: *mut c_void, use_line_style: bool);
    fn OH_Drawing_SetTypographyTextLineStyleFontWeight(style: *mut c_void, weight: c_int);
    fn OH_Drawing_SetTypographyTextLineStyleFontStyle(style: *mut c_void, font_style: c_int);
    fn OH_Drawing_SetTypographyTextLineStyleFontFamilies(
        style: *mut c_void,
        font_families_number: c_int,
        font_families: *mut *const c_char,
    );
    fn OH_Drawing_SetTypographyTextLineStyleFontSize(style: *mut c_void, font_size: f64);
    fn OH_Drawing_SetTypographyTextLineStyleFontHeight(style: *mut c_void, font_height: f64);
    fn OH_Drawing_SetTypographyTextLineStyleHalfLeading(style: *mut c_void, half_leading: bool);
    fn OH_Drawing_SetTypographyTextLineStyleOnly(style: *mut c_void, line_style_only: bool);
    fn OH_Drawing_TypographySetIndents(
        typography: *mut c_void,
        indents_number: c_int,
        indents: *const f32,
    );
    fn OH_Drawing_TypographyGetLongestLineWithIndent(typography: *mut c_void) -> f64;
    fn OH_Drawing_TypographyDidExceedMaxLines(typography: *mut c_void) -> bool;
}

fn find_end_ellipsis_cut(paragraph: &Typography, source_text: &str) -> Option<(usize, usize)> {
    let count = paragraph.line_count();
    if count == 0 {
        return None;
    }
    let last_line = paragraph.line_metrics((count - 1) as i32)?;
    if last_line.end_index <= last_line.start_index {
        return None;
    }
    let start_byte = super::layout_geometry::utf16_to_byte(source_text, last_line.start_index);
    let end_byte = super::layout_geometry::utf16_to_byte(source_text, last_line.end_index);
    if end_byte <= start_byte {
        return None;
    }
    let mut char_ranges = Vec::new();
    let mut utf16 = last_line.start_index;
    for ch in source_text[start_byte..end_byte].chars() {
        let next = utf16 + ch.len_utf16();
        char_ranges.push((utf16, next));
        utf16 = next;
    }
    for &(c_start, c_end) in char_ranges.iter().rev() {
        if !paragraph.range_rectangles(c_start, c_end).is_empty() {
            return Some((last_line.start_index, c_end));
        }
    }
    None
}

fn apply_paragraph_strut(style: &mut TypographyStyle, text: &AttributedText) {
    let strut = text.paragraph_strut_or_first();
    if strut.font_size.0 <= 0.0 {
        return;
    }
    let needs_strut = strut.line_height.0 > 0.0
        || text.spans.is_empty()
        || !text.attachments.is_empty()
        || text.spans.iter().any(|s| {
            s.style.font_size != strut.font_size
                || s.style.line_height != strut.line_height
                || s.style.font_family != strut.font_family
                || s.style.font_weight != strut.font_weight
                || s.style.italic != strut.italic
                || s.style.font_variation_settings != strut.font_variation_settings
        });
    if !needs_strut {
        return;
    }
    let raw = style.as_ptr().cast::<c_void>();
    // OH_Drawing_FontWeight: 100..=900 maps to 0..=8.
    let weight = (((strut.font_weight.clamp(100, 900) + 50) / 100) - 1) as c_int;
    let slant: c_int = if strut.italic { 1 } else { 0 };
    // SAFETY: `raw` is a live `OH_Drawing_TypographyStyle` owned by `style`.
    unsafe {
        OH_Drawing_SetTypographyTextUseLineStyle(raw, true);
        OH_Drawing_SetTypographyTextLineStyleOnly(raw, false);
        OH_Drawing_SetTypographyTextLineStyleFontSize(raw, f64::from(strut.font_size.0));
        OH_Drawing_SetTypographyTextLineStyleFontWeight(raw, weight);
        OH_Drawing_SetTypographyTextLineStyleFontStyle(raw, slant);
        if strut.line_height.0 > 0.0 {
            OH_Drawing_SetTypographyTextLineStyleHalfLeading(raw, true);
            OH_Drawing_SetTypographyTextLineStyleFontHeight(
                raw,
                f64::from(strut.line_height.0) / f64::from(strut.font_size.0),
            );
        }
        if let Some(family) = strut.font_family {
            let family_name = family.name();
            let families = super::fonts::families(&family_name);
            let c_families: Vec<CString> = families
                .iter()
                .filter_map(|f| CString::new(*f).ok())
                .collect();
            if !c_families.is_empty() {
                let mut ptrs: Vec<*const c_char> = c_families.iter().map(|s| s.as_ptr()).collect();
                OH_Drawing_SetTypographyTextLineStyleFontFamilies(
                    raw,
                    ptrs.len() as c_int,
                    ptrs.as_mut_ptr(),
                );
            }
        }
    }
}

fn longest_line(typography: &Typography, indent: Option<Points>) -> f64 {
    if indent.is_some() {
        // SAFETY: `typography` is a live laid-out `OH_Drawing_Typography`.
        unsafe { OH_Drawing_TypographyGetLongestLineWithIndent(typography.as_ptr().cast()) }
    } else {
        typography.longest_line()
    }
}

#[derive(Clone, Copy)]
pub(crate) struct RawLine {
    pub(crate) start: u32,
    pub(crate) end: u32,
    pub(crate) x: Points,
    pub(crate) y: Points,
    pub(crate) width: Points,
    pub(crate) height: Points,
    pub(crate) ascender: Points,
    pub(crate) descender: Points,
    pub(crate) cap_height: Points,
    pub(crate) x_height: Points,
}

/// Engine-only layout ownership. The sink replaces this with `native` before
/// dispatching a batch, so paragraph destruction stays on the engine thread.
pub(crate) struct EngineText {
    pub(crate) native: Arc<NativeText>,
    paragraph: Arc<Mutex<Paragraph>>,
    lines: OnceLock<Vec<RawLine>>,
}

pub(crate) struct NativeText {
    pub(crate) source: Arc<AttributedText>,
    mask_source: Option<Arc<AttributedText>>,
    alignments: AttachmentAlignments,
    options: TextOptions,
    layout_width: f64,
    layout_size: (f32, f32),
    pub(crate) origin_y: f32,
    padding_top: f32,
    clip_rect_px: Option<[f32; 4]>,
    pub(crate) recording_size_px: (i32, i32),
    pub(crate) drawing: Mutex<Option<TextDrawing>>,
    glyph_mask: OnceLock<Option<Arc<Mutex<GlyphMask>>>>,
    pub(crate) scale: f32,
    pub(crate) text: Arc<str>,
    pub(crate) links: Vec<(nsh_core::TextLink, Vec<[f32; 4]>)>,
    pub(crate) attachments: Vec<Option<Point<Points>>>,
    pub(crate) selectable: bool,
    can_select: bool,
    budget: Arc<AtomicUsize>,
    selection: OnceLock<Option<(crate::text::selection::layout::Layout, Reservation)>>,
    pub(crate) selection_color: Option<Color>,
}

/// Opaque white glyph recording used as a `DstIn` alpha mask for
/// `backgroundClip: "text"`, independent of the text's own color.
pub(crate) struct GlyphMask(ohos_drawing_binding::RecordCmd);

// SAFETY: same as `TextDrawing` — completed Rosen recording owning its glyph
// blobs, never mutated concurrently (always accessed behind its `Mutex`).
unsafe impl Send for GlyphMask {}

impl GlyphMask {
    pub(crate) fn draw(&mut self, canvas: &Canvas) -> ohos_drawing_binding::Result<()> {
        self.0.draw_nested(canvas)
    }
}

impl NativeText {
    pub(crate) fn can_select(&self) -> bool {
        self.can_select
    }

    pub(crate) fn glyph_mask(
        &self,
        fonts: &Arc<Mutex<super::fonts::Fonts>>,
    ) -> Option<Arc<Mutex<GlyphMask>>> {
        let (width, height) = self.recording_size_px;
        if width <= 0 || height <= 0 {
            return None;
        }
        self.glyph_mask
            .get_or_init(|| {
                let source = self.mask_source.as_deref().unwrap_or(&self.source);
                let (mut paragraph, _, _) =
                    build_typography_inner(source, &self.alignments, &self.options, fonts, true);
                paragraph.layout(self.layout_width);
                let recording = ohos_drawing_binding::Recording::new(width, height).ok()?;
                let canvas = recording.canvas();
                canvas.save();
                if let Some([l, t, r, b]) = self.clip_rect_px {
                    let clip = ohos_drawing_binding::Rect::new(l, t, r, b);
                    canvas.clip_rect(&clip, ohos_drawing_binding::ClipOperation::Intersect, false);
                }
                canvas.scale(self.scale, self.scale);
                canvas.translate(0.0, self.padding_top);
                paragraph.paint(canvas, 0.0, 0.0);
                canvas.restore();
                recording
                    .finish()
                    .ok()
                    .map(|cmd| Arc::new(Mutex::new(GlyphMask(cmd))))
            })
            .clone()
    }

    pub(crate) fn selection_layout(
        &self,
        fonts: &Arc<Mutex<super::fonts::Fonts>>,
    ) -> Option<&crate::text::selection::layout::Layout> {
        if !self.can_select {
            return None;
        }
        self.selection
            .get_or_init(|| {
                if self
                    .text
                    .graphemes(true)
                    .take(crate::text::selection::layout::MAX_CLUSTERS + 1)
                    .count()
                    > crate::text::selection::layout::MAX_CLUSTERS
                {
                    return None;
                }
                let (mut paragraph, _backgrounds, _decorations) =
                    build_typography(&self.source, &self.alignments, &self.options, fonts);
                paragraph.layout(self.layout_width);
                let layout = crate::text::selection::layout::Layout::new(
                    self.text.clone(),
                    self.layout_size.0,
                    self.layout_size.1,
                    |range| {
                        paragraph
                            .range_boxes(range.start, range.end)
                            .into_iter()
                            .map(|r| crate::text::selection::layout::Region {
                                bounds: r.bounds,
                                rtl: r.rtl,
                            })
                            .collect()
                    },
                );
                let Some(layout) = layout else {
                    log::warn!("OHOS text selection cache limit; rendering without selection");
                    return None;
                };
                let bytes = layout.storage_bytes();
                if self
                    .budget
                    .try_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                        used.checked_add(bytes).filter(|n| *n <= SELECTION_BUDGET)
                    })
                    .is_ok()
                {
                    Some((
                        layout,
                        Reservation {
                            used: self.budget.clone(),
                            bytes,
                        },
                    ))
                } else {
                    log::warn!("OHOS text selection budget exhausted; rendering without selection");
                    None
                }
            })
            .as_ref()
            .map(|(layout, _)| layout)
    }
}

/// Native commands own their drawing resources. The mutable paragraph stays on the
/// engine thread; only this completed recording moves to the UI thread.
pub(crate) struct TextDrawing {
    backgrounds: Option<ohos_drawing_binding::RecordCmd>,
    commands: ohos_drawing_binding::RecordCmd,
    supports_tint: bool,
}

// SAFETY: a completed Rosen DrawCmdList owns the recorded paths, brushes and
// retained text blobs. No mutable paragraph or font collection is borrowed.
// The owner is transferred once through a Mutex, never shared concurrently;
// registered font buffers are kept alive until the commands are destroyed.
unsafe impl Send for TextDrawing {}

impl TextDrawing {
    pub(crate) fn draw_tinted(
        &mut self,
        canvas: &Canvas,
        tint: Option<u32>,
    ) -> ohos_drawing_binding::Result<()> {
        if let Some(backgrounds) = &mut self.backgrounds {
            backgrounds.draw_nested(canvas)?;
        }
        if let Some(color) = tint.filter(|_| self.supports_tint)
            && let Some(cf) = ohos_drawing_binding::ColorFilter::blend(
                color,
                ohos_drawing_binding::BlendMode::SrcIn,
            )
        {
            let mut filter = ohos_drawing_binding::Filter::new();
            filter.set_color_filter(Some(&cf));
            let mut brush = ohos_drawing_binding::Brush::new();
            brush.set_filter(Some(&filter));
            canvas.save_layer(None, Some(&brush));
            let result = self.commands.draw_nested(canvas);
            canvas.restore();
            return result;
        }
        self.commands.draw_nested(canvas)
    }
}

fn contains_color_emoji(text: &str) -> bool {
    text.chars().any(|ch| {
        let cp = ch as u32;
        matches!(
            cp,
            0x2600..=0x27BF | 0x1F000..=0x1FAFF | 0xFE0F
        )
    })
}

type BuiltTypography = (
    Typography,
    Vec<(u32, u32, nsh_core::TextBackground)>,
    Vec<crate::text::decoration::Decoration>,
);

fn build_typography(
    text: &AttributedText,
    alignments: &AttachmentAlignments,
    options: &TextOptions,
    fonts_arc: &Arc<Mutex<super::fonts::Fonts>>,
) -> BuiltTypography {
    build_typography_inner(text, alignments, options, fonts_arc, false)
}

fn build_typography_inner(
    text: &AttributedText,
    alignments: &AttachmentAlignments,
    options: &TextOptions,
    fonts_arc: &Arc<Mutex<super::fonts::Fonts>>,
    mask_only: bool,
) -> BuiltTypography {
    let rtl = text.writing_direction.unwrap_or(text.rtl);
    let mut style = TypographyStyle::new();
    apply_paragraph_strut(&mut style, text);
    style.set_text_align(match text.align {
        TextAlign::Auto => ohos_drawing_binding::TextAlign::Start,
        TextAlign::Left => ohos_drawing_binding::TextAlign::Left,
        TextAlign::Center => ohos_drawing_binding::TextAlign::Center,
        TextAlign::Right => ohos_drawing_binding::TextAlign::Right,
        TextAlign::Justify => ohos_drawing_binding::TextAlign::Justify,
    });
    style.set_text_direction(if rtl {
        TextDirection::Rtl
    } else {
        TextDirection::Ltr
    });
    if text.max_lines > 0 {
        style.set_max_lines(text.max_lines.min(i32::MAX as u32) as i32);
        use nsh_core::EllipsizeMode as E;
        use ohos_drawing_binding::EllipsisMode as N;
        if let Err(error) = style.set_ellipsis(
            if text.ellipsize == E::Clip { "" } else { "…" },
            match text.ellipsize {
                E::Head => N::Head,
                E::Middle => N::Middle,
                _ => N::Tail,
            },
        ) {
            log::warn!("OHOS text ellipsis: {error}");
        }
    }
    let mut fonts = fonts_arc.lock().expect("font collection");
    let mut builder = TypographyBuilder::new(&mut style, &mut fonts.collection);
    let mut metrics_probe: Option<Typography> = None;
    let single_plain_span = text.spans.len() == 1 && text.attachments.is_empty();
    let is_ascii = text.text.is_ascii();
    let utf16: Vec<u16> = if single_plain_span || is_ascii {
        Vec::new()
    } else {
        text.text.encode_utf16().collect()
    };
    let add_slice = |builder: &mut TypographyBuilder, start: usize, end: usize| {
        if single_plain_span {
            builder.add_text(&text.text);
        } else if is_ascii {
            let len = text.text.len();
            let s = start.min(len);
            let e = end.min(len).max(s);
            builder.add_text(&text.text[s..e]);
        } else {
            let len = utf16.len();
            let s = start.min(len);
            let e = end.min(len).max(s);
            builder.add_text(&String::from_utf16_lossy(&utf16[s..e]));
        }
    };
    let mut backgrounds = Vec::new();
    let mut decorations = Vec::new();
    for span in &text.spans {
        let hidden = span.style.hidden;
        if !mask_only
            && !hidden
            && let Some(bg) = span.style.background
            && span.start < span.end
        {
            backgrounds.push((span.start, span.end, bg));
        }
        let mut style = TextStyle::new();
        let custom_decoration = !mask_only
            && !hidden
            && (((span.style.decoration_thickness.is_some()
                || span.style.underline_offset.is_some())
                && (span.style.decoration.underline || span.style.decoration.line_through))
                || (span.style.decoration.underline && span.style.decoration.line_through));
        style.set_color(if hidden {
            0
        } else if mask_only {
            0xFFFF_FFFF
        } else {
            argb(span.style.color)
        });
        let mut decoration = ohos_drawing_binding::TextDecoration::NONE;
        if !mask_only && !hidden && span.style.decoration.underline && !custom_decoration {
            decoration |= ohos_drawing_binding::TextDecoration::UNDERLINE;
        }
        if !mask_only && !hidden && span.style.decoration.line_through && !custom_decoration {
            decoration |= ohos_drawing_binding::TextDecoration::LINE_THROUGH;
        }
        style.set_decoration(
            decoration,
            if mask_only || hidden {
                0
            } else {
                argb(span.style.decoration_color.unwrap_or(span.style.color))
            },
            match span.style.decoration_style {
                nsh_core::DecorationStyle::Solid => ohos_drawing_binding::DecorationPattern::Solid,
                nsh_core::DecorationStyle::Double => {
                    ohos_drawing_binding::DecorationPattern::Double
                }
                nsh_core::DecorationStyle::Dotted => {
                    ohos_drawing_binding::DecorationPattern::Dotted
                }
                nsh_core::DecorationStyle::Dashed => {
                    ohos_drawing_binding::DecorationPattern::Dashed
                }
                nsh_core::DecorationStyle::Wavy => ohos_drawing_binding::DecorationPattern::Wavy,
            },
        );
        if !mask_only
            && !hidden
            && let Some(shadow) = text.shadow
        {
            // Paragraph painting runs under `canvas.scale(scale, scale)`, so shadow blur
            // stays in logical points using the CSS `text-shadow` sigma (`radius * 0.5`).
            let sigma = f64::from(crate::render::composition::geometry::shadow_blur_sigma(
                shadow.radius.0,
                1.0,
            ));
            style.add_shadow(&ohos_drawing_binding::TextShadow::new(
                argb(shadow.color),
                &ohos_drawing_binding::Point::new(shadow.offset_x.0, shadow.offset_y.0),
                sigma,
            ));
        }
        style.set_font_size(span.style.font_size.0 as f64);
        if span.style.baseline_shift != Points::ZERO {
            // The paragraph is laid out in points and scaled when painted.
            // SAFETY: style owns this live OH_Drawing_TextStyle (API 12+).
            unsafe {
                OH_Drawing_TextStyleSetBaselineShift(
                    style.as_ptr().cast(),
                    super::layout_geometry::oh_drawing_baseline_shift(span.style.baseline_shift),
                );
            }
        }
        style.set_font_style(FontStyle::new(
            FontWeight::from_css(span.style.font_weight),
            FontWidth::Normal,
            if span.style.italic {
                FontSlant::Italic
            } else {
                FontSlant::Normal
            },
        ));
        style.set_letter_spacing(span.style.letter_spacing.0 as f64);
        for (tag, value) in span
            .style
            .font_feature_settings
            .effective(span.style.font_variant)
        {
            if let Ok(tag) = std::str::from_utf8(&tag) {
                style.add_font_feature(tag, value as i32);
            }
        }
        for (axis, value) in span.style.font_variation_settings.axes() {
            if let Ok(axis) = std::str::from_utf8(axis) {
                style.add_font_variation(axis, *value);
            }
        }
        if let Some(locale) = text.locale {
            style.set_locale(locale.as_str());
        }
        if let Some(family) = span.style.font_family {
            let family = family.name();
            let families = super::fonts::families(&family);
            if !families.is_empty() {
                style.set_font_families(&families);
            }
        }
        if span.style.line_height.0 > 0.0 && span.style.font_size.0 > 0.0 {
            style.set_half_leading(true);
            if let Err(error) = style
                .set_font_height(span.style.line_height.0 as f64 / span.style.font_size.0 as f64)
            {
                log::warn!("OHOS text line height: {error}");
            }
        }
        builder.push_text_style(&mut style);
        let mut start = span.start as usize;
        let mut span_font_extent: Option<FontExtent> = None;
        for attachment in text
            .attachments
            .iter()
            .filter(|a| a.index >= span.start && a.index < span.end)
        {
            let at = attachment.index as usize;
            add_slice(&mut builder, start, at);
            let align = alignments.get(attachment.index);
            let has_baseline = alignments.baseline(attachment.index).is_some();
            let placeholder = if align == VerticalAlign::Baseline
                && !has_baseline
                && alignments.shift(attachment.index) == Points::ZERO
            {
                ohos_drawing_binding::PlaceholderSpan {
                    width: attachment.width.0 as f64,
                    height: attachment.height.0 as f64,
                    alignment: ohos_drawing_binding::PlaceholderAlignment::AboveBaseline.into(),
                    baseline: ohos_drawing_binding::PlaceholderBaseline::Alphabetic.into(),
                    baselineOffset: 0.0,
                }
            } else {
                let extent = if align == VerticalAlign::Baseline {
                    FontExtent::default()
                } else {
                    *span_font_extent.get_or_insert_with(|| {
                        let probe = metrics_probe.get_or_insert_with(|| {
                            let mut probe_style = TypographyStyle::new();
                            let mut p =
                                TypographyBuilder::new(&mut probe_style, &mut fonts.collection)
                                    .build();
                            p.layout(1.0);
                            p
                        });
                        font_extent_from_metrics(probe.font_metrics(&style), span.style.font_size.0)
                    })
                };
                let ascent = alignments.ascent(attachment, extent);
                let baseline_offset = (ascent - attachment.height).0 as f64;
                ohos_drawing_binding::PlaceholderSpan {
                    width: attachment.width.0 as f64,
                    height: attachment.height.0 as f64,
                    alignment: ohos_drawing_binding::PlaceholderAlignment::OffsetAtBaseline.into(),
                    baseline: ohos_drawing_binding::PlaceholderBaseline::Alphabetic.into(),
                    baselineOffset: baseline_offset,
                }
            };
            if let Err(error) = builder.add_placeholder(&placeholder) {
                log::warn!("OHOS text attachment: {error}");
            }
            start = at + 1;
        }
        add_slice(&mut builder, start, span.end as usize);
        builder.pop_text_style();
        if custom_decoration {
            decorations.push(crate::text::decoration::Decoration::new(
                span.start, span.end, span.style, style,
            ));
        }
    }
    let typography = builder.build();
    if let Some(indent) = options.indent
        && indent.0.is_finite()
        && indent.0 > 0.0
    {
        let indents = [indent.0, 0.0];
        // SAFETY: `typography` is a live `OH_Drawing_Typography` and `indents` has 2 elements.
        unsafe {
            OH_Drawing_TypographySetIndents(
                typography.as_ptr().cast(),
                indents.len() as c_int,
                indents.as_ptr(),
            );
        }
    }
    (typography, backgrounds, decorations)
}

const SELECTION_BUDGET: usize = 256 << 20;
pub(crate) struct Reservation {
    used: Arc<AtomicUsize>,
    bytes: usize,
}
impl Drop for Reservation {
    fn drop(&mut self) {
        self.used.fetch_sub(self.bytes, Ordering::Relaxed);
    }
}
/// A paragraph snapshot is queried under a lock and never laid out again while
/// an engine layout owns it. Drawing crosses threads as recorded native commands.
struct Paragraph {
    native: Typography,
    width: Option<f64>,
}
// SAFETY: Typography owns its native paragraph and retained font providers. All
// native access is serialized by its Mutex; only the engine measures or queries
// it. EngineText retains this owner on the engine thread; the mount snapshot has
// no paragraph reference. Font buffers outlive the paragraph.
unsafe impl Send for Paragraph {}

impl Paragraph {
    fn fits(&self, width: f64, single_line_ltr: bool, indent: f64) -> bool {
        self.width == Some(width)
            || (single_line_ltr
                && self.width.is_some_and(|old| {
                    (self.native.max_intrinsic_width() + indent).ceil() <= old.min(width)
                })
                && self.native.line_count() <= 1)
    }
    fn lines(&self) -> Vec<RawLine> {
        let text_lines = self.native.text_lines();
        (0..self.native.line_count().min(i32::MAX as usize))
            .filter_map(|index| {
                let line = self.native.line_metrics(index as i32)?;
                let trailing = text_lines
                    .get(index)
                    .map_or(0.0, |l| l.trailing_space_width().max(0.0));
                Some(RawLine {
                    start: line.start_index as u32,
                    end: line.end_index as u32,
                    x: Points(line.x as f32),
                    y: Points(line.y as f32),
                    width: Points((line.width + trailing) as f32),
                    height: Points(line.height as f32),
                    ascender: Points(line.ascender as f32),
                    descender: Points(line.descender as f32),
                    cap_height: Points(line.cap_height as f32),
                    x_height: Points(line.x_height as f32),
                })
            })
            .collect()
    }
}

impl EngineText {
    fn lines(&self) -> &[RawLine] {
        self.lines
            .get_or_init(|| self.paragraph.lock().expect("text paragraph").lines())
    }
}

pub(crate) struct Prepared {
    paragraph: RefCell<Arc<Mutex<Paragraph>>>,
    source: Arc<AttributedText>,
    alignments: AttachmentAlignments,
    options: TextOptions,
    single_line_ltr: bool,
    has_attachments: bool,
    text: Arc<str>,
    no_wrap: bool,
    links: Vec<nsh_core::TextLink>,
    backgrounds: Vec<(u32, u32, nsh_core::TextBackground)>,
    decorations: Vec<crate::text::decoration::Decoration>,
    selectable: Option<Arc<str>>,
    selection_color: Option<Color>,
}

impl Prepared {
    fn layout(
        &self,
        engine: &OhosTextEngine,
        width: f64,
        measuring: bool,
    ) -> Arc<Mutex<Paragraph>> {
        // Measuring needs only dimensions: a complete line has the same size
        // for every alignment while it fits. Only final layout needs to move
        // centered/right-aligned glyphs to a new width (as StaticLayout does).
        let indent = self.options.indent.map_or(0.0, |i| f64::from(i.0.max(0.0)));
        let mut paragraph = self.paragraph.borrow_mut();
        if !paragraph.lock().expect("text paragraph").fits(
            width,
            measuring || self.single_line_ltr,
            indent,
        ) {
            // Mounted layouts retain their geometry, as CTFrame/StaticLayout do.
            // Rebuild only when a later constraint really changes that geometry.
            if Arc::strong_count(&paragraph) > 1 {
                *paragraph = engine
                    .prepare_with(&self.source, &self.alignments, &self.options)
                    .paragraph
                    .into_inner();
            }
            let mut owned = paragraph.lock().expect("text paragraph");
            owned.native.layout(width);
            owned.width = Some(width);
        }
        paragraph.clone()
    }
}

fn font_extent_from_metrics(metrics: Option<DrawingFontMetrics>, font_size: f32) -> FontExtent {
    if let Some(m) = metrics {
        let ascent = m.ascent.abs();
        let descent = m.descent.abs();
        if ascent.is_finite() && descent.is_finite() && (ascent > 0.0 || descent > 0.0) {
            let x_height = if m.x_height.is_finite() && m.x_height != 0.0 {
                m.x_height.abs()
            } else if ascent > 0.0 {
                ascent * 0.5
            } else {
                font_size * 0.5
            };
            return FontExtent::new(Points(ascent), Points(descent), Points(x_height));
        }
    }
    FontExtent::new(
        Points(font_size * 0.8),
        Points(font_size * 0.2),
        Points(font_size * 0.5),
    )
}

pub(crate) struct OhosTextEngine {
    fonts: Arc<Mutex<super::fonts::Fonts>>,
    scale: Arc<AtomicU32>,
    budget: Arc<AtomicUsize>,
}

impl OhosTextEngine {
    pub(crate) fn new(scale: Arc<AtomicU32>, fonts: Arc<Mutex<super::fonts::Fonts>>) -> Self {
        Self {
            fonts,
            scale,
            budget: Arc::default(),
        }
    }
}

impl OhosTextEngine {
    fn scale(&self) -> f32 {
        f32::from_bits(self.scale.load(Ordering::Relaxed))
    }
}

impl TextEngine for OhosTextEngine {
    type Prepared = Prepared;

    fn lines(&self, layout: &TextLayout) -> Vec<nsh_core::TextLine> {
        let Some(raster) = layout.0.downcast_ref::<EngineText>() else {
            return Vec::new();
        };
        if raster.lines().is_empty() {
            return Vec::new();
        }
        if raster.native.text.is_ascii() {
            let bytes = raster.native.text.as_bytes();
            return raster
                .lines()
                .iter()
                .map(|line| {
                    let start = (line.start as usize).min(bytes.len());
                    let end = (line.end as usize).min(bytes.len()).max(start);
                    nsh_core::TextLine {
                        text: raster.native.text[start..end].to_owned(),
                        start: line.start,
                        end: line.end,
                        x: line.x,
                        y: line.y,
                        width: line.width,
                        height: line.height,
                        ascender: line.ascender,
                        descender: line.descender,
                        cap_height: line.cap_height,
                        x_height: line.x_height,
                    }
                })
                .collect();
        }
        let utf16: Vec<u16> = raster.native.text.encode_utf16().collect();
        raster
            .lines()
            .iter()
            .map(|line| {
                let start = (line.start as usize).min(utf16.len());
                let end = (line.end as usize).min(utf16.len()).max(start);
                nsh_core::TextLine {
                    text: String::from_utf16_lossy(&utf16[start..end]),
                    start: line.start,
                    end: line.end,
                    x: line.x,
                    y: line.y,
                    width: line.width,
                    height: line.height,
                    ascender: line.ascender,
                    descender: line.descender,
                    cap_height: line.cap_height,
                    x_height: line.x_height,
                }
            })
            .collect()
    }
    fn attachments(&self, layout: &TextLayout) -> Vec<Option<Point<Points>>> {
        layout
            .0
            .downcast_ref::<EngineText>()
            .map_or_else(Vec::new, |raster| raster.native.attachments.clone())
    }
    fn register_font(&self, data: &[u8]) -> Result<(), String> {
        let data = nsh_core::font_data(data)?;
        let family = nsh_core::font_family(&data)?;
        if family.is_empty() || family.contains('\0') {
            return Err("font has no valid family name".into());
        }
        let mut fonts = self.fonts.lock().expect("font collection");
        if fonts
            .data
            .iter()
            .any(|existing| existing.as_ref() == data.as_ref())
        {
            return Ok(());
        }
        let mut bytes: Box<[u8]> = data.as_ref().into();
        fonts
            .collection
            .register_font_buffer(&family, &mut bytes)
            .map_err(|e| e.to_string())?;
        // Retain the boxed buffer in the process-wide `OnceLock` for the global
        // font collection's lifetime, even on SDKs that borrow the slice.
        fonts.data.push(bytes);
        fonts.generation = fonts.generation.wrapping_add(1);
        Ok(())
    }

    fn prepare(&self, text: &AttributedText) -> Prepared {
        self.prepare_with(
            text,
            &AttachmentAlignments::default(),
            &TextOptions::default(),
        )
    }

    fn prepare_aligned(
        &self,
        text: &AttributedText,
        alignments: &AttachmentAlignments,
    ) -> Prepared {
        self.prepare_with(text, alignments, &TextOptions::default())
    }

    fn prepare_with(
        &self,
        text: &AttributedText,
        alignments: &AttachmentAlignments,
        options: &TextOptions,
    ) -> Prepared {
        let rtl = text.writing_direction.unwrap_or(text.rtl);
        let (native, backgrounds, decorations) =
            build_typography(text, alignments, options, &self.fonts);
        let shared_text: Arc<str> = Arc::from(text.text.as_str());
        Prepared {
            paragraph: RefCell::new(Arc::new(Mutex::new(Paragraph {
                native,
                width: None,
            }))),
            source: Arc::new(text.clone()),
            alignments: alignments.clone(),
            options: *options,
            single_line_ltr: !rtl && matches!(text.align, TextAlign::Auto | TextAlign::Left),
            has_attachments: !text.attachments.is_empty(),
            selectable: (text.selectable != Some(false)).then(|| shared_text.clone()),
            text: shared_text,
            no_wrap: text.no_wrap,
            links: text.links.clone(),
            backgrounds,
            decorations,
            selection_color: text.selection_color,
        }
    }

    fn first_baseline(&self, prepared: &Prepared, width: Points) -> Option<Points> {
        let target = if prepared.no_wrap {
            1_000_000.0
        } else {
            width.0.max(0.0) as f64
        };
        let shared = prepared.layout(self, target, true);
        let owned = shared.lock().expect("text paragraph");
        let line = owned.native.line_metrics(0)?;
        let baseline = (line.y + line.ascender) as f32;
        (baseline.is_finite() && baseline >= 0.0).then_some(Points(baseline))
    }

    fn measure(&self, prepared: &Prepared, max_width: Option<Points>) -> Size<Points> {
        let width = if prepared.no_wrap { None } else { max_width };
        let target = width.map_or(1_000_000.0, |w| w.0).max(0.0) as f64;
        let shared = prepared.layout(self, target, true);
        let owned = shared.lock().expect("text paragraph");
        let paragraph = &owned.native;
        let base_width = longest_line(paragraph, prepared.options.indent);
        let line_width = if prepared.text.ends_with(char::is_whitespace) {
            owned
                .lines()
                .into_iter()
                .map(|line| {
                    if prepared.options.indent.is_some() {
                        f64::from(line.x.0.max(0.0) + line.width.0)
                    } else {
                        f64::from(line.width.0)
                    }
                })
                .fold(base_width, f64::max)
                .min(target)
        } else {
            base_width
        };
        Size::new(
            Points(line_width.ceil() as f32),
            Points(paragraph.height() as f32),
        )
    }

    fn layout(&self, prepared: &Prepared, size: Size<Points>) -> TextLayout {
        // One recording keeps one density even if a host update arrives mid-draw.
        let scale = self.scale();
        let size = crate::render::geometry::Size::from(size);
        let target = if prepared.no_wrap {
            1_000_000.0
        } else {
            size.width.max(0.0) as f64
        };
        let shared = prepared.layout(self, target, false);
        let mut owned = shared.lock().expect("text paragraph");
        // SAFETY: `owned.native` is a live laid-out `OH_Drawing_Typography`.
        let exceeded_max_lines =
            unsafe { OH_Drawing_TypographyDidExceedMaxLines(owned.native.as_ptr().cast()) };
        let mut trimmed_source: Option<Arc<AttributedText>> = None;
        let mut trimmed_paint = if exceeded_max_lines
            && prepared.source.max_lines > 0
            && prepared.source.ellipsize == nsh_core::EllipsizeMode::Tail
        {
            find_end_ellipsis_cut(&owned.native, &prepared.source.text)
                .and_then(|(line_start, cut)| {
                    super::layout_geometry::trim_end_ellipsis_source(
                        &prepared.source,
                        line_start,
                        cut,
                    )
                })
                .map(|trimmed| {
                    let (mut typo, bgs, decos) = build_typography(
                        &trimmed,
                        &prepared.alignments,
                        &prepared.options,
                        &self.fonts,
                    );
                    typo.layout(target);
                    trimmed_source = Some(Arc::new(trimmed));
                    (typo, bgs, decos)
                })
        } else {
            None
        };
        let base_lines = (!prepared.backgrounds.is_empty()).then(|| owned.lines());
        let lines = base_lines
            .as_ref()
            .map_or_else(OnceLock::new, |lines| OnceLock::from(lines.clone()));
        let (paint_paragraph, paint_backgrounds, paint_decorations, paint_bg_lines) =
            if let Some((typo, bgs, decos)) = &mut trimmed_paint {
                let bg_lines = (!bgs.is_empty()).then(|| {
                    let text_lines = typo.text_lines();
                    (0..typo.line_count().min(i32::MAX as usize))
                        .filter_map(|index| {
                            let line = typo.line_metrics(index as i32)?;
                            let trailing = text_lines
                                .get(index)
                                .map_or(0.0, |l| l.trailing_space_width().max(0.0));
                            Some(RawLine {
                                start: line.start_index as u32,
                                end: line.end_index as u32,
                                x: Points(line.x as f32),
                                y: Points(line.y as f32),
                                width: Points((line.width + trailing) as f32),
                                height: Points(line.height as f32),
                                ascender: Points(line.ascender as f32),
                                descender: Points(line.descender as f32),
                                cap_height: Points(line.cap_height as f32),
                                x_height: Points(line.x_height as f32),
                            })
                        })
                        .collect::<Vec<_>>()
                });
                (typo, bgs.as_slice(), decos.as_slice(), bg_lines)
            } else {
                (
                    &mut owned.native,
                    prepared.backgrounds.as_slice(),
                    prepared.decorations.as_slice(),
                    base_lines,
                )
            };
        let (mut deco_top, mut deco_bottom) = (0.0f32, size.height);
        for decoration in paint_decorations {
            if let Some((min, max)) = decoration.vertical_bounds(paint_paragraph, scale) {
                deco_top = deco_top.min(min);
                deco_bottom = deco_bottom.max(max);
            }
        }
        for span in &prepared.source.spans {
            let shift = span.style.baseline_shift.0;
            if shift > 0.0 {
                deco_top = deco_top.min(-shift - span.style.font_size.0 * 0.25);
            } else if shift < 0.0 {
                deco_bottom = deco_bottom
                    .max(paint_paragraph.height() as f32 - shift + span.style.font_size.0 * 0.25);
            }
        }
        let max_font_size = prepared
            .source
            .spans
            .iter()
            .map(|s| s.style.font_size.0)
            .fold(0.0f32, f32::max);
        let rec_box = super::layout_geometry::compute_recording_box(
            size.width,
            size.height,
            paint_paragraph.height() as f32,
            longest_line(paint_paragraph, prepared.options.indent) as f32,
            max_font_size,
            deco_top,
            deco_bottom,
            prepared.source.max_lines,
            prepared.source.ellipsize,
            exceeded_max_lines,
            scale,
        );
        let padding_top = rec_box.padding_top_pt;
        let width = rec_box.width_px;
        let height = rec_box.height_px;
        let can_select = size.width > 0.0
            && size.height > 0.0
            && width > 0
            && height > 0
            && prepared
                .selectable
                .as_ref()
                .is_some_and(|text| text.len() <= crate::text::selection::layout::MAX_TEXT_BYTES);
        let clip_rect_px = if rec_box.clip_width_px.is_some() || rec_box.clip_bottom_px.is_some() {
            Some([
                0.0,
                0.0,
                rec_box.clip_width_px.unwrap_or(width) as f32,
                rec_box.clip_bottom_px.unwrap_or(height) as f32,
            ])
        } else {
            None
        };
        let mut raster = NativeText {
            source: prepared.source.clone(),
            mask_source: trimmed_source,
            alignments: if prepared.has_attachments {
                prepared.alignments.clone()
            } else {
                AttachmentAlignments::default()
            },
            options: prepared.options,
            layout_width: target,
            layout_size: (size.width, size.height),
            origin_y: rec_box.origin_y_pt,
            padding_top,
            clip_rect_px,
            recording_size_px: (width, height),
            drawing: Mutex::new(None),
            glyph_mask: OnceLock::new(),
            scale,
            text: prepared.text.clone(),
            links: Vec::new(),
            attachments: Vec::new(),
            selectable: prepared.source.selectable == Some(true),
            can_select,
            budget: self.budget.clone(),
            selection: OnceLock::new(),
            selection_color: prepared.selection_color,
        };
        if !prepared.links.is_empty() {
            raster.links = prepared
                .links
                .iter()
                .map(|link| {
                    (
                        *link,
                        paint_paragraph.range_rectangles(link.start as usize, link.end as usize),
                    )
                })
                .collect();
        }
        if prepared.has_attachments {
            raster.attachments = paint_paragraph
                .placeholder_rectangles()
                .into_iter()
                .enumerate()
                .map(|(idx, rect)| {
                    let hidden =
                        prepared.source.attachments.get(idx).is_some_and(|att| {
                            prepared.source.spans.iter().any(|s| {
                                s.style.hidden && att.index >= s.start && att.index < s.end
                            })
                        });
                    (!hidden && rect[3] > rect[1] && rect[1] < size.height && rect[0] < size.width)
                        .then_some(Point::new(Points(rect[0]), Points(rect[1])))
                })
                .collect();
        }
        if width > 0 && height > 0 {
            let clip_rect = if rec_box.clip_width_px.is_some() || rec_box.clip_bottom_px.is_some() {
                Some(ohos_drawing_binding::Rect::new(
                    0.0,
                    0.0,
                    rec_box.clip_width_px.unwrap_or(width) as f32,
                    rec_box.clip_bottom_px.unwrap_or(height) as f32,
                ))
            } else {
                None
            };
            // Record span background boxes separately so SrcIn text color
            // transitions never turn background highlights into solid blocks.
            let recorded_backgrounds = if !paint_backgrounds.is_empty() {
                match ohos_drawing_binding::Recording::new(width, height) {
                    Ok(bg_recording) => {
                        let bg_canvas = bg_recording.canvas();
                        bg_canvas.save();
                        if let Some(clip) = &clip_rect {
                            bg_canvas.clip_rect(
                                clip,
                                ohos_drawing_binding::ClipOperation::Intersect,
                                false,
                            );
                        }
                        bg_canvas.scale(scale, scale);
                        bg_canvas.translate(0.0, padding_top);
                        for line in paint_bg_lines.as_ref().expect("background line geometry") {
                            let baseline = (line.y + line.ascender).0;
                            let mut raw_pieces = Vec::new();
                            for &(span_start, span_end, bg) in paint_backgrounds {
                                let start = span_start.max(line.start) as usize;
                                let end = span_end.min(line.end) as usize;
                                if start >= end {
                                    continue;
                                }
                                for rect in paint_paragraph.range_rectangles(start, end) {
                                    let width = rect[2] - rect[0];
                                    if width <= 0.0 {
                                        continue;
                                    }
                                    let ascent = (baseline - rect[1]).max(0.0);
                                    let descent = (rect[3] - baseline).max(0.0);
                                    raw_pieces.push((rect[0], rect[2], bg, ascent, descent));
                                }
                            }
                            if raw_pieces.is_empty() {
                                continue;
                            }
                            raw_pieces.sort_by(|a, b| a.0.total_cmp(&b.0));
                            let mut pieces = Vec::with_capacity(raw_pieces.len() * 2);
                            let mut prev_right: Option<f32> = None;
                            for (left, right, bg, ascent, descent) in raw_pieces {
                                if let Some(prev) = prev_right
                                    && left > prev + 0.5
                                {
                                    pieces.push(nsh_core::LinePiece {
                                        x: Points(prev),
                                        width: Points(left - prev),
                                        background: None,
                                        ascent: Points::ZERO,
                                        descent: Points::ZERO,
                                    });
                                }
                                prev_right = Some(prev_right.map_or(right, |p| p.max(right)));
                                pieces.push(nsh_core::LinePiece {
                                    x: Points(left),
                                    width: Points(right - left),
                                    background: Some(bg),
                                    ascent: Points(ascent),
                                    descent: Points(descent),
                                });
                            }
                            let line_right = size.width.max((line.x + line.width).0);
                            nsh_core::BackgroundBox::join(
                                pieces,
                                (Points(0.0), Points(line_right)),
                                |b| {
                                    let mut brush = ohos_drawing_binding::Brush::new();
                                    brush.set_anti_alias(true);
                                    brush.set_color(argb(b.background.color));
                                    bg_canvas.attach_brush(&brush);
                                    let r = b.radius();
                                    let top = baseline - b.ascent.0;
                                    let h = (b.ascent + b.descent).0;
                                    let rect = ohos_drawing_binding::Rect::new(
                                        b.x.0,
                                        top,
                                        b.x.0 + b.width.0,
                                        top + h,
                                    );
                                    if r.0 > 0.0 {
                                        let round_rect =
                                            ohos_drawing_binding::RoundRect::new(&rect, r.0, r.0);
                                        bg_canvas.draw_round_rect(&round_rect);
                                    } else {
                                        bg_canvas.draw_rect(&rect);
                                    }
                                    bg_canvas.detach_brush();
                                },
                            );
                        }
                        bg_canvas.restore();
                        bg_recording.finish().ok()
                    }
                    Err(error) => {
                        log::warn!("OHOS text background recording: {error}");
                        None
                    }
                }
            } else {
                None
            };
            let recording = match ohos_drawing_binding::Recording::new(width, height) {
                Ok(recording) => recording,
                Err(error) => {
                    log::warn!("OHOS text recording: {error}");
                    return TextLayout(Arc::new(EngineText {
                        native: Arc::new(raster),
                        paragraph: shared.clone(),
                        lines,
                    }));
                }
            };
            let canvas = recording.canvas();
            canvas.save();
            if let Some(clip) = &clip_rect {
                canvas.clip_rect(clip, ohos_drawing_binding::ClipOperation::Intersect, false);
            }
            canvas.scale(scale, scale);
            canvas.translate(0.0, padding_top);
            paint_paragraph.paint(canvas, 0.0, 0.0);
            for decoration in paint_decorations {
                decoration.draw(
                    canvas,
                    paint_paragraph,
                    scale,
                    size.width
                        .max(longest_line(paint_paragraph, prepared.options.indent) as f32),
                );
            }
            canvas.restore();
            let first_color = prepared.source.spans.first().map(|s| s.style.color);
            let single_color = prepared
                .source
                .spans
                .iter()
                .all(|s| Some(s.style.color) == first_color);
            let has_hidden = prepared.source.spans.iter().any(|s| s.style.hidden);
            let supports_tint = single_color
                && !has_hidden
                && prepared.source.shadow.is_none()
                && !contains_color_emoji(&prepared.source.text);
            match recording.finish() {
                Ok(commands) => {
                    *raster.drawing.get_mut().expect("new text drawing") = Some(TextDrawing {
                        backgrounds: recorded_backgrounds,
                        commands,
                        supports_tint,
                    });
                }
                Err(error) => log::warn!("OHOS text recording: {error}"),
            }
        }
        TextLayout(Arc::new(EngineText {
            native: Arc::new(raster),
            paragraph: shared.clone(),
            lines,
        }))
    }
}
