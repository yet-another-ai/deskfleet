//! Controlled editor values, focus acknowledgements, and Unicode-safe edit
//! planning shared between the OHOS runtime and host unit tests.

use nsh_core::text_edit::{byte_to_utf16, char_len, clip_chars, pasted, utf16_to_byte};

#[derive(Default)]
pub(crate) struct State {
    pub(crate) text: String,
    pub(crate) count: u32,
    pub(crate) focus_gen: u64,
    pub(crate) edit_gen: u64,
    focused: bool,
    composing: bool,
    deferred: Option<(String, u32)>,
}

impl State {
    pub(crate) fn is_stale(&self, count: u32) -> bool {
        count != self.count
    }

    pub(crate) fn has_fresh_deferred(&self) -> bool {
        self.deferred
            .as_ref()
            .is_some_and(|(_, count)| !self.is_stale(*count))
    }

    pub(crate) fn controlled(&mut self, text: String, count: u32) -> bool {
        if self.is_stale(count) {
            return false;
        }
        if self.composing {
            self.deferred = Some((text, count));
            return false;
        }
        if self.text == text {
            return false;
        }
        self.text = text;
        self.edit_gen = self.edit_gen.wrapping_add(1);
        true
    }

    pub(crate) fn composition(&mut self, composing: bool) -> bool {
        self.composing = composing;
        if !composing && let Some((text, count)) = self.deferred.take() {
            return self.controlled(text, count);
        }
        false
    }

    pub(crate) fn changed(&mut self, text: String) -> Option<u32> {
        if self.text == text {
            return None;
        }
        let count = self.count.checked_add(1)?;
        self.text = text;
        self.count = count;
        self.edit_gen = self.edit_gen.wrapping_add(1);
        Some(count)
    }

    pub(crate) fn focus(&mut self, focused: bool) -> bool {
        let changed = self.focused != focused;
        if changed {
            self.focused = focused;
            self.focus_gen = self.focus_gen.wrapping_add(1);
        }
        changed
    }

    pub(crate) fn is_focused(&self) -> bool {
        self.focused
    }

    pub(crate) fn is_composing(&self) -> bool {
        self.composing
    }
}

/// Returns whether a synthetic Enter / NumpadEnter keystroke (`2054` / `2119`)
/// must be suppressed because an IME preedit composition is active.
#[allow(dead_code)]
pub(crate) fn should_suppress_synthetic_return(key_code: u32, composing: bool) -> bool {
    composing && matches!(key_code, 2054 | 2119)
}

/// Result of planning a Unicode-aware insertion or replacement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PlannedEdit {
    pub(crate) text: String,
    pub(crate) clipped: String,
    pub(crate) caret: u32,
    pub(crate) changed: bool,
}

/// Plans replacing `[start_utf16, end_utf16]` in `current` with `inserted`
/// using `nsh_core::text_edit`'s Unicode scalar counting and grapheme-cluster
/// boundary clipping.
#[allow(clippy::too_many_arguments)]
pub(crate) fn plan_insert(
    current: &str,
    start_utf16: u32,
    end_utf16: u32,
    inserted: &str,
    max_length: Option<u32>,
    multiline: bool,
    normalize_paste: bool,
    digits_only: bool,
) -> PlannedEdit {
    let raw_start = utf16_to_byte(current, start_utf16);
    let raw_end = utf16_to_byte(current, end_utf16);
    let (start_b, end_b) = if raw_start <= raw_end {
        (raw_start, raw_end)
    } else {
        (raw_end, raw_start)
    };
    let normalized = if normalize_paste {
        pasted(inserted, multiline)
    } else {
        inserted.to_owned()
    };
    let filtered = if digits_only {
        normalized
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect::<String>()
    } else {
        normalized
    };
    let prefix = &current[..start_b];
    let suffix = &current[end_b..];
    let clipped = match max_length {
        Some(max) => {
            let kept = char_len(prefix) + char_len(suffix);
            let room = (max as usize).saturating_sub(kept);
            clip_chars(&filtered, room)
        }
        None => filtered.as_str(),
    };
    let mut text = String::with_capacity(prefix.len() + clipped.len() + suffix.len());
    text.push_str(prefix);
    text.push_str(clipped);
    text.push_str(suffix);
    let caret = byte_to_utf16(&text, start_b + clipped.len());
    let changed = text != current;
    PlannedEdit {
        text,
        clipped: clipped.to_owned(),
        caret,
        changed,
    }
}

/// Plans clamping a native candidate replacement (`previous -> candidate`) to
/// `max_length` Unicode scalars on grapheme boundaries, preserving existing
/// prefix/suffix text around the edited span.
pub(crate) fn plan_replace(
    previous: &str,
    candidate: &str,
    max_length: Option<u32>,
    multiline: bool,
    digits_only: bool,
) -> PlannedEdit {
    let Some(max) = max_length else {
        let caret = byte_to_utf16(candidate, candidate.len());
        return PlannedEdit {
            text: candidate.to_owned(),
            clipped: String::new(),
            caret,
            changed: candidate != previous,
        };
    };
    if char_len(candidate) <= max as usize {
        let caret = byte_to_utf16(candidate, candidate.len());
        return PlannedEdit {
            text: candidate.to_owned(),
            clipped: String::new(),
            caret,
            changed: candidate != previous,
        };
    }
    // Find longest common scalar prefix and suffix between `previous` and `candidate`.
    let mut prefix_b = 0usize;
    for (a, b) in previous.chars().zip(candidate.chars()) {
        if a != b {
            break;
        }
        prefix_b += a.len_utf8();
    }
    let prev_rest = &previous[prefix_b..];
    let cand_rest = &candidate[prefix_b..];
    let mut suffix_b = 0usize;
    for (a, b) in prev_rest.chars().rev().zip(cand_rest.chars().rev()) {
        if a != b {
            break;
        }
        suffix_b += a.len_utf8();
    }
    let start_utf16 = byte_to_utf16(previous, prefix_b);
    let end_utf16 = byte_to_utf16(previous, previous.len() - suffix_b);
    let inserted = &candidate[prefix_b..candidate.len() - suffix_b];
    plan_insert(
        previous,
        start_utf16,
        end_utf16,
        inserted,
        Some(max),
        multiline,
        false,
        digits_only,
    )
}

/// Selection offsets use UTF-16; never split a surrogate pair in a native command.
pub(crate) fn selection(text: &str, start: u32, end: u32) -> (i32, i32) {
    fn boundary(text: &str, wanted: u32) -> i32 {
        let mut units = 0_u32;
        for character in text.chars() {
            let next = units.saturating_add(character.len_utf16() as u32);
            if next > wanted {
                break;
            }
            units = next;
        }
        units.min(i32::MAX as u32) as i32
    }
    let start = boundary(text, start);
    (start, boundary(text, end).max(start))
}

/// Formats effective OpenType features (`fontFeatureSettings` merged with `fontVariant`)
/// into ArkUI `.fontFeature(...)` CSS syntax (`"tag" val, ...`), or `None` when default.
pub(crate) fn format_font_features(
    settings: nsh_core::FontFeatureSettings,
    variant: nsh_core::FontVariant,
) -> Option<String> {
    let mut out = String::new();
    for (tag, value) in settings.effective(variant) {
        if let Ok(tag_str) = std::str::from_utf8(&tag) {
            if !out.is_empty() {
                out.push_str(", ");
            }
            out.push('"');
            out.push_str(tag_str);
            out.push_str("\" ");
            out.push_str(&value.to_string());
        }
    }
    (!out.is_empty()).then_some(out)
}

/// Resolves `(auto_correct, capitalize_mode)` for an `<Input>`, suppressing auto-correct
/// and auto-capitalization when `InputConfig::visible_password()` holds (a plain-text
/// password field after a "show password" toggle).
pub(crate) fn resolve_input_typing_flags(config: &nsh_core::InputConfig) -> (bool, u32) {
    if config.visible_password() {
        return (false, 0);
    }
    let capitalize = match config.auto_capitalize {
        nsh_core::AutoCapitalize::None => 0,
        nsh_core::AutoCapitalize::Words => 1,
        nsh_core::AutoCapitalize::Sentences => 2,
        nsh_core::AutoCapitalize::Characters => 3,
    };
    (config.auto_correct, capitalize)
}

#[derive(serde::Deserialize)]
struct WirePastedFile {
    name: String,
    #[serde(default)]
    mime: String,
    #[serde(default)]
    size: u64,
    #[serde(default, rename = "tooLarge")]
    too_large: bool,
    #[serde(default)]
    data: Option<String>,
}

/// Closes any duplicated file descriptors carried in a `pasted_files_json` payload
/// when a paste event is dropped, stale, cancelled, or rejected before consumption.
#[allow(dead_code)]
pub(crate) fn close_pasted_files_fds(pasted_files_json: Option<&str>) {
    #[cfg(unix)]
    {
        use std::collections::BTreeSet;
        use std::os::fd::FromRawFd;
        if let Some(raw) = pasted_files_json.filter(|s| !s.is_empty())
            && let Ok(serde_json::Value::Array(items)) =
                serde_json::from_str::<serde_json::Value>(raw)
        {
            let mut seen = BTreeSet::new();
            for item in items {
                if let Some(raw_fd) = item.get("fd").and_then(serde_json::Value::as_i64)
                    && (0..=i64::from(i32::MAX)).contains(&raw_fd)
                {
                    let fd = raw_fd as i32;
                    if seen.insert(fd) {
                        // SAFETY: Each unique fd was duplicated exclusively for Rust by ArkTS
                        // (`fs.dup`) and has not yet been claimed by `populate_pasted_files`.
                        let file = unsafe { std::fs::File::from_raw_fd(fd) };
                        drop(file);
                    }
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = pasted_files_json;
}

/// RAII wrapper around `pasted_files_json` so queued paste payloads cannot leak
/// duplicated file descriptors if dropped before delivery.
#[allow(dead_code)]
#[derive(Default)]
pub(crate) struct PastedFilesPayload(Option<String>);

#[allow(dead_code)]
impl PastedFilesPayload {
    pub(crate) fn new(json: Option<String>) -> Self {
        Self(json.filter(|s| !s.is_empty()))
    }

    pub(crate) fn is_some(&self) -> bool {
        self.0.is_some()
    }

    pub(crate) fn take(&mut self) -> Option<String> {
        self.0.take()
    }
}

impl Drop for PastedFilesPayload {
    fn drop(&mut self) {
        if let Some(raw) = self.0.take() {
            close_pasted_files_fds(Some(&raw));
        }
    }
}

pub(crate) fn infer_paste_mime(name: &str) -> &'static str {
    let mime = nsh_core::platform::file_mime_type(name);
    if mime.is_empty() {
        "application/octet-stream"
    } else {
        mime
    }
}

pub(crate) fn file_uri_to_local_path(uri: &str) -> Option<std::path::PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let raw_path = if rest.starts_with('/') {
        rest
    } else {
        let idx = rest.find('/')?;
        let authority = &rest[..idx];
        if !authority.eq_ignore_ascii_case("localhost") {
            return None;
        }
        &rest[idx..]
    };
    let clean = raw_path.split(['?', '#']).next().unwrap_or(raw_path);
    let decoded = percent_encoding::percent_decode_str(clean)
        .decode_utf8()
        .ok()?;
    if !decoded.starts_with('/') {
        return None;
    }
    Some(std::path::PathBuf::from(decoded.as_ref()))
}

fn read_file_within_limit(
    mut file: std::fs::File,
    size_hint: u64,
    paste_max_size: Option<u64>,
) -> Option<Result<Vec<u8>, u64>> {
    use std::io::Read;

    if let Some(limit) = paste_max_size
        && size_hint > limit
    {
        return Some(Err(size_hint));
    }
    let Ok(cap) = usize::try_from(size_hint) else {
        return Some(Err(size_hint));
    };
    let mut bytes = Vec::new();
    if bytes.try_reserve_exact(cap).is_err() {
        return Some(Err(size_hint));
    }
    if let Some(limit) = paste_max_size {
        let read_cap = limit.saturating_add(1);
        if file.take(read_cap).read_to_end(&mut bytes).is_err() {
            return None;
        }
        if bytes.len() as u64 > limit {
            return Some(Err(bytes.len() as u64));
        }
    } else if file.read_to_end(&mut bytes).is_err() {
        return None;
    }
    Some(Ok(bytes))
}

fn push_opened_pasted_file(
    files: &mut Vec<nsh_core::PastedFile>,
    too_large_out: &mut Vec<nsh_core::PastedFile>,
    file: std::fs::File,
    name: String,
    mime: String,
    too_large: bool,
    paste_max_size: Option<u64>,
) {
    let Ok(meta) = file.metadata() else {
        return;
    };
    if !meta.file_type().is_file() {
        return;
    }
    let len = meta.len();
    if too_large {
        too_large_out.push(nsh_core::PastedFile::too_large(name, mime, len));
        return;
    }
    match read_file_within_limit(file, len, paste_max_size) {
        Some(Ok(bytes)) => files.push(nsh_core::PastedFile::new(name, mime, bytes)),
        Some(Err(actual)) => {
            too_large_out.push(nsh_core::PastedFile::too_large(name, mime, actual))
        }
        None => {}
    }
}

/// Populates `paste.files` and `paste.too_large` from ArkTS FileKit descriptors
/// (`pasted_files_json`, preferring dup'd file descriptors over Base64) or by
/// reading local `file://` URIs in `paste.uris`, honoring `paste_max_size` (`#4638`)
/// strictly per file (`None` accepts files of any size that fit in memory).
pub(crate) fn populate_pasted_files(
    paste: &mut nsh_core::PasteEvent,
    pasted_files_json: Option<&str>,
    paste_max_size: Option<u64>,
) {
    if let Some(raw) = pasted_files_json.filter(|s| !s.is_empty())
        && let Ok(serde_json::Value::Array(raw_items)) =
            serde_json::from_str::<serde_json::Value>(raw)
    {
        #[cfg(unix)]
        let mut owned_files = {
            use std::collections::{BTreeMap, BTreeSet};
            use std::os::fd::FromRawFd;
            let mut seen = BTreeSet::new();
            let mut map = BTreeMap::new();
            for (idx, val) in raw_items.iter().enumerate() {
                if let Some(raw_fd) = val.get("fd").and_then(serde_json::Value::as_i64)
                    && (0..=i64::from(i32::MAX)).contains(&raw_fd)
                    && seen.insert(raw_fd as i32)
                {
                    // SAFETY: Each unique fd was duplicated exclusively for Rust via `fs.dup`.
                    map.insert(idx, unsafe { std::fs::File::from_raw_fd(raw_fd as i32) });
                }
            }
            map
        };

        for (idx, raw_val) in raw_items.into_iter().enumerate() {
            #[cfg(unix)]
            let owned_file = owned_files.remove(&idx);
            #[cfg(not(unix))]
            let _ = idx;
            let Ok(item) = serde_json::from_value::<WirePastedFile>(raw_val) else {
                continue;
            };
            let mime = if item.mime.is_empty() {
                infer_paste_mime(&item.name).to_owned()
            } else {
                item.mime
            };
            #[cfg(unix)]
            if let Some(file) = owned_file {
                push_opened_pasted_file(
                    &mut paste.files,
                    &mut paste.too_large,
                    file,
                    item.name,
                    mime,
                    item.too_large,
                    paste_max_size,
                );
                continue;
            }
            if item.too_large || paste_max_size.is_some_and(|max| item.size > max) {
                paste
                    .too_large
                    .push(nsh_core::PastedFile::too_large(item.name, mime, item.size));
                continue;
            }
            if let Some(b64) = item.data.as_deref()
                && let Ok(bytes) =
                    base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64.trim())
            {
                if paste_max_size.is_some_and(|max| bytes.len() as u64 > max) {
                    paste.too_large.push(nsh_core::PastedFile::too_large(
                        item.name,
                        mime,
                        bytes.len() as u64,
                    ));
                } else {
                    paste
                        .files
                        .push(nsh_core::PastedFile::new(item.name, mime, bytes));
                }
            }
        }
        return;
    }

    for uri in &paste.uris {
        let Some(path) = file_uri_to_local_path(uri) else {
            continue;
        };
        #[cfg(unix)]
        let Ok(file) = ({
            use std::os::unix::fs::OpenOptionsExt;
            #[cfg(any(
                target_os = "macos",
                target_os = "ios",
                target_os = "freebsd",
                target_os = "openbsd",
                target_os = "netbsd",
                target_os = "dragonfly",
            ))]
            const O_NONBLOCK: i32 = 0x0004;
            #[cfg(not(any(
                target_os = "macos",
                target_os = "ios",
                target_os = "freebsd",
                target_os = "openbsd",
                target_os = "netbsd",
                target_os = "dragonfly",
            )))]
            const O_NONBLOCK: i32 = 0o4000;
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(O_NONBLOCK)
                .open(&path)
        }) else {
            continue;
        };
        #[cfg(not(unix))]
        let Ok(file) = std::fs::metadata(&path)
            .ok()
            .filter(|m| m.file_type().is_file())
            .ok_or(())
            .and_then(|_| std::fs::File::open(&path).map_err(|_| ()))
        else {
            continue;
        };
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_owned();
        let mime = infer_paste_mime(&name).to_owned();
        push_opened_pasted_file(
            &mut paste.files,
            &mut paste.too_large,
            file,
            name,
            mime,
            false,
            paste_max_size,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn controlled_values_require_the_current_native_count() {
        let mut state = State::default();
        assert_eq!(state.changed("native".into()), Some(1));
        assert!(!state.controlled("stale".into(), 0));
        assert_eq!(state.text, "native");
        assert!(state.controlled("accepted".into(), 1));
        assert_eq!(state.count, 1);
        assert_eq!(state.changed("accepted".into()), None);
    }

    #[test]
    fn composition_holds_controlled_values_and_rejects_stale_deferred_edits() {
        let mut state = State::default();
        state.changed("preedit".into());
        state.composition(true);
        assert!(!state.controlled("PREEDIT".into(), 1));
        assert_eq!(state.text, "preedit");
        assert!(state.composition(false));
        assert_eq!(state.text, "PREEDIT");
        state.composition(true);
        assert!(!state.controlled("old".into(), 1));
        state.changed("committed".into());
        assert!(!state.composition(false));
        assert_eq!(state.text, "committed");
        state.composition(true);
        state.controlled("obsolete".into(), 2);
        state.controlled("committed".into(), 2);
        assert!(!state.composition(false));
        assert_eq!(state.text, "committed");
    }

    #[test]
    fn blur_clears_composition_and_releases_deferred_controlled_value() {
        let mut state = State::default();
        assert_eq!(state.changed("ni".into()), Some(1));
        assert!(state.focus(true));
        state.composition(true);
        assert!(!state.controlled("cleared".into(), 1));
        assert_eq!(state.text, "ni");
        // Blurring while IME preedit is active ends composition and flushes deferred value.
        assert!(state.composition(false));
        assert!(state.focus(false));
        assert_eq!(state.text, "cleared");
        assert!(state.controlled("next".into(), 1));
        assert_eq!(state.text, "next");
    }

    #[test]
    fn focus_is_deduplicated() {
        let mut state = State::default();
        assert!(state.focus(true));
        assert!(!state.focus(true));
        assert!(state.focus(false));
        assert!(!state.focus(false));
    }

    #[test]
    fn selection_preserves_non_bmp_utf16_boundaries() {
        assert_eq!(selection("a😀b", 1, 3), (1, 3));
        assert_eq!(selection("a😀b", 2, 4), (1, 4));
        assert_eq!(selection("a😀b", 99, 100), (4, 4));
    }

    #[test]
    fn plan_insert_counts_unicode_scalars_and_preserves_grapheme_clusters() {
        // Empty box with maxLength=1 accepts a full astral emoji (2 UTF-16 code units).
        let emoji = plan_insert("", 0, 0, "😀", Some(1), false, false, false);
        assert_eq!(emoji.text, "😀");
        assert_eq!(emoji.clipped, "😀");
        assert_eq!(emoji.caret, 2);
        assert!(emoji.changed);

        // Empty box with maxLength=1 accepts a full CJK Extension B ideograph.
        let ext_b = plan_insert("", 0, 0, "𠀀", Some(1), false, false, false);
        assert_eq!(ext_b.text, "𠀀");
        assert_eq!(ext_b.caret, 2);

        // Multi-scalar clusters (combining mark, skin-tone emoji, ZWJ family) are
        // dropped as a whole rather than split when they do not fit.
        let combining = plan_insert("", 0, 0, "e\u{0301}", Some(1), false, false, false);
        assert_eq!(combining.text, "");
        assert!(!combining.changed);

        let skin_tone = plan_insert("", 0, 0, "👍🏽", Some(1), false, false, false);
        assert_eq!(skin_tone.text, "");
        assert!(!skin_tone.changed);

        let zwj = plan_insert("a", 1, 1, "👨‍👩‍👧‍👦", Some(3), false, false, false);
        assert_eq!(zwj.text, "a");
        assert!(!zwj.changed);

        // Replacing an existing emoji selection computes room from remaining text.
        let replaced = plan_insert("a😀b", 1, 3, "🚀✨", Some(3), false, false, false);
        assert_eq!(replaced.text, "a🚀b");
        assert_eq!(replaced.clipped, "🚀");
        assert_eq!(replaced.caret, 3);

        // Single-line paste normalizes CRLF/LF into spaces before clipping.
        let single_paste = plan_insert("", 0, 0, "hi\r\nthere\n", Some(8), false, true, false);
        assert_eq!(single_paste.text, "hi there");
        assert_eq!(single_paste.caret, 8);

        // Multiline paste preserves `\n`.
        let multi_paste = plan_insert("", 0, 0, "hi\r\nthere", Some(8), true, true, false);
        assert_eq!(multi_paste.text, "hi\nthere");
    }

    #[test]
    fn plan_replace_clips_native_ime_commit_at_grapheme_boundary() {
        let planned = plan_replace("a", "a你好世界", Some(3), false, false);
        assert_eq!(planned.text, "a你好");
        assert_eq!(planned.clipped, "你好");
        assert_eq!(planned.caret, 3);
        assert!(planned.changed);

        // Inserting into the middle preserves the trailing text.
        let mid = plan_replace("ab", "a😀🚀b", Some(3), false, false);
        assert_eq!(mid.text, "a😀b");
        assert_eq!(mid.caret, 3);

        // Already within scalar limit even if UTF-16 code units exceed maxLength.
        let ok_astral = plan_replace("", "😀", Some(1), false, false);
        assert_eq!(ok_astral.text, "😀");
        assert_eq!(ok_astral.caret, 2);
    }

    #[test]
    fn stale_controlled_count_is_distinguished_from_same_count_noop() {
        let mut state = State::default();
        assert_eq!(state.changed("a".into()), Some(1));
        assert_eq!(state.changed("ab".into()), Some(2));
        // Outdated count from an earlier render is stale (drops same-batch SetSelection).
        assert!(state.is_stale(1));
        assert!(!state.controlled("a".into(), 1));
        // Current count is fresh even when text is unchanged or composing defers the update.
        assert!(!state.is_stale(2));
        assert!(!state.controlled("ab".into(), 2));
        state.composition(true);
        assert!(!state.has_fresh_deferred());
        assert!(!state.is_stale(2));
        assert!(!state.controlled("abc".into(), 2));
        assert!(state.has_fresh_deferred());
        assert!(state.composition(false));
        assert!(!state.has_fresh_deferred());
        assert_eq!(state.text, "abc");
    }

    #[test]
    fn formats_effective_font_features_and_suppresses_visible_password_suggestions() {
        let explicit =
            nsh_core::FontFeatureSettings::parse("\"liga\" 0, \"ss01\" 1").expect("valid features");
        let css = format_font_features(
            explicit,
            nsh_core::FontVariant(nsh_core::FontVariant::TABULAR_NUMS),
        )
        .expect("non-empty feature css");
        assert!(css.contains("\"liga\" 0"), "css={css}");
        assert!(css.contains("\"ss01\" 1"), "css={css}");
        assert!(css.contains("\"tnum\" 1"), "css={css}");
        assert_eq!(
            format_font_features(
                nsh_core::FontFeatureSettings::default(),
                nsh_core::FontVariant::default()
            ),
            None
        );

        let mut cfg = nsh_core::InputConfig {
            auto_correct: true,
            auto_capitalize: nsh_core::AutoCapitalize::Sentences,
            ..nsh_core::InputConfig::default()
        };
        assert_eq!(resolve_input_typing_flags(&cfg), (true, 2));
        cfg.auto_fill = nsh_core::AutoFill::Password;
        cfg.secure = false;
        assert!(cfg.visible_password());
        assert_eq!(resolve_input_typing_flags(&cfg), (false, 0));
    }

    #[test]
    fn pasted_files_preserve_names_mimes_and_max_size_from_json_and_local_uris() {
        let dir = std::env::temp_dir().join(format!("nsh-paste-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let csv_path = dir.join("notes 1.csv");
        std::fs::write(&csv_path, b"col1,col2\n1,2\n").unwrap();
        let uri = format!("file://{}", csv_path.to_str().unwrap().replace(' ', "%20"));

        let mut paste = nsh_core::PasteEvent::new(String::new());
        paste.uris = vec![uri.clone()];
        populate_pasted_files(&mut paste, None, None);
        assert_eq!(paste.files.len(), 1);
        assert_eq!(paste.files[0].name, "notes 1.csv");
        assert_eq!(paste.files[0].mime, "text/csv");
        assert_eq!(paste.files[0].data, b"col1,col2\n1,2\n");
        assert!(paste.too_large.is_empty());

        // Exceeding pasteMaxSize records `too_large` without reading file bytes.
        let mut limited = nsh_core::PasteEvent::new(String::new());
        limited.uris = vec![uri];
        populate_pasted_files(&mut limited, None, Some(4));
        assert!(limited.files.is_empty());
        assert_eq!(limited.too_large.len(), 1);
        assert_eq!(limited.too_large[0].name, "notes 1.csv");
        assert_eq!(limited.too_large[0].mime, "text/csv");
        assert_eq!(limited.too_large[0].len, 14);

        // Preloaded JSON from ArkTS FileKit (`file://docs/...`) preserves name, MIME, and bytes.
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, b"hello");
        let json = serde_json::json!([
            { "name": "doc.md", "mime": "text/markdown", "size": 5, "data": b64 },
            { "name": "huge.pdf", "mime": "application/pdf", "size": 9999, "tooLarge": true }
        ])
        .to_string();
        let mut from_arkts = nsh_core::PasteEvent::new(String::new());
        from_arkts.uris = vec![
            "file://docs/storage/Users/currentUser/doc.md".into(),
            "file://docs/storage/Users/currentUser/huge.pdf".into(),
        ];
        populate_pasted_files(&mut from_arkts, Some(&json), Some(100));
        assert_eq!(from_arkts.files.len(), 1);
        assert_eq!(from_arkts.files[0].name, "doc.md");
        assert_eq!(from_arkts.files[0].mime, "text/markdown");
        assert_eq!(from_arkts.files[0].data, b"hello");
        assert_eq!(from_arkts.too_large.len(), 1);
        assert_eq!(from_arkts.too_large[0].name, "huge.pdf");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn paste_helpers_enforce_local_uri_authority_mime_and_return_suppression() {
        assert_eq!(infer_paste_mime("photo.png"), "image/png");
        assert_eq!(
            infer_paste_mime("unknown.nshbin"),
            "application/octet-stream"
        );
        assert_eq!(
            file_uri_to_local_path("file:///tmp/a%20b.txt"),
            Some(std::path::PathBuf::from("/tmp/a b.txt"))
        );
        assert_eq!(
            file_uri_to_local_path("file://LOCALHOST/tmp/a.txt"),
            Some(std::path::PathBuf::from("/tmp/a.txt"))
        );
        assert_eq!(file_uri_to_local_path("file://docs/storage/a.txt"), None);
        assert!(should_suppress_synthetic_return(2054, true));
        assert!(should_suppress_synthetic_return(2119, true));
        assert!(!should_suppress_synthetic_return(2117, true));
        assert!(!should_suppress_synthetic_return(2119, false));
    }
}
