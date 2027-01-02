//! Pure request tracking, payload conversion, filter formatting, and
//! descriptor-reading helpers for HarmonyOS system UI services.

use std::collections::BTreeMap;

use nsh_core::{EventKind, EventPayload, PayloadValue};

#[derive(Clone, Copy, Debug)]
pub(crate) struct PasteTarget {
    pub(crate) node_id: u32,
    pub(crate) report_only: bool,
    #[allow(dead_code)]
    pub(crate) paste_max_size: Option<u64>,
    pub(crate) expected_edit_gen: u64,
}

pub(crate) struct Request<R> {
    pub(crate) route: std::sync::Weak<R>,
    pub(crate) kind: EventKind,
    pub(crate) id: u32,
    pub(crate) stream: bool,
    pub(crate) answer: bool,
    pub(crate) paste: Option<PasteTarget>,
}

impl<R> Clone for Request<R> {
    fn clone(&self) -> Self {
        Self {
            route: self.route.clone(),
            kind: self.kind,
            id: self.id,
            stream: self.stream,
            answer: self.answer,
            paste: self.paste,
        }
    }
}

impl<R> Request<R> {
    pub(crate) fn map_payload(&self, value: SystemEvent) -> Option<EventPayload> {
        let mut fields = Vec::new();
        if self.answer {
            fields.push(("id", PayloadValue::Number(f64::from(self.id))));
        }
        // Answer-less notification listeners still deliver press replies.
        value.append_fields(&mut fields);
        (!fields.is_empty()).then_some(EventPayload::Map(fields))
    }
}

pub(crate) fn insert_request<R>(
    requests: &mut BTreeMap<u32, Request<R>>,
    key: u32,
    request: Request<R>,
    live: impl Fn(&R) -> bool,
) -> Result<(), String> {
    requests.retain(|_, old| {
        !(request.stream
            && request.kind == EventKind::Notification
            && old.stream
            && old.kind == EventKind::Notification)
            && old.route.upgrade().is_some_and(|route| live(&route))
    });
    if requests.len() >= 256 {
        return Err("too many system requests".into());
    }
    requests.insert(key, request);
    Ok(())
}

/// Typed completion shared by clipboard, notification and system services.
#[derive(Clone, Debug, Default)]
pub(crate) struct SystemEvent {
    pub permission: Option<String>,
    pub shown: Option<bool>,
    pub opened: Option<bool>,
    pub pressed: Option<String>,
    pub has: Option<bool>,
    pub denied: Option<bool>,
    pub text: Option<String>,
    pub html: Option<String>,
    pub uri: Option<String>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub too_large: Option<f64>,
    pub files: Option<String>,
    pub error: Option<String>,
    pub code: Option<String>,
    pub phase: Option<String>,
}

impl SystemEvent {
    pub(crate) fn append_fields(self, fields: &mut Vec<(&'static str, PayloadValue)>) {
        for (name, value) in [
            ("permission", self.permission),
            ("pressed", self.pressed),
            ("text", self.text),
            ("html", self.html),
            ("uri", self.uri),
            ("files", self.files),
            ("error", self.error),
            ("code", self.code),
            ("phase", self.phase),
        ] {
            if let Some(value) = value {
                fields.push((name, PayloadValue::Str(value)));
            }
        }
        for (name, value) in [
            ("shown", self.shown),
            ("has", self.has),
            ("denied", self.denied),
            ("opened", self.opened),
        ] {
            if let Some(value) = value {
                fields.push((name, PayloadValue::Bool(value)));
            }
        }
        for (name, value) in [
            ("width", self.width),
            ("height", self.height),
            ("tooLarge", self.too_large),
        ] {
            if let Some(value) = value {
                fields.push((name, PayloadValue::Number(value)));
            }
        }
    }
}

#[cfg(unix)]
pub(crate) struct PickedDescriptor {
    pub fd: i32,
    pub name: String,
}

#[cfg(unix)]
pub(crate) struct PickedHandle {
    descriptor: std::os::fd::OwnedFd,
    name: String,
}

#[cfg(unix)]
impl PickedHandle {
    #[allow(dead_code)]
    pub(crate) fn into_file(self) -> std::fs::File {
        std::fs::File::from(self.descriptor)
    }

    #[allow(dead_code)]
    pub(crate) fn into_parts(self) -> (std::os::fd::OwnedFd, String) {
        (self.descriptor, self.name)
    }
}

#[cfg(unix)]
impl PickedDescriptor {
    pub(crate) fn retain(self) -> std::io::Result<PickedHandle> {
        if self.fd < 0 {
            return Err(std::io::Error::other("invalid picked descriptor"));
        }
        // SAFETY: the caller keeps `fd` alive until this synchronous call returns.
        let descriptor =
            unsafe { std::os::fd::BorrowedFd::borrow_raw(self.fd) }.try_clone_to_owned()?;
        Ok(PickedHandle {
            descriptor,
            name: self.name,
        })
    }
}

#[cfg(unix)]
const MAX_PICKED_IMAGE_BYTES: u64 = 64 << 20;

#[cfg(unix)]
const PICKED_READ_CHUNK: usize = 64 * 1024;

#[cfg(unix)]
fn read_bounded_file<R: std::io::Read>(
    reader: &mut R,
    name: String,
    limit: u64,
    modified: Option<std::time::SystemTime>,
    mut known_regular_size: impl FnMut(&R) -> Option<u64>,
) -> Option<nsh_core::picker::PickedFile> {
    if let Some(len) = known_regular_size(reader)
        && len > limit
    {
        log::warn!("OHOS picked {name} is too large ({len} > {limit} bytes)");
        let mut picked = nsh_core::picker::PickedFile::too_large(name, "", len);
        picked.last_modified = modified;
        return Some(picked);
    }

    let mut chunk = [0u8; PICKED_READ_CHUNK];
    let mut total: u64 = 0;
    let mut bytes: Option<Vec<u8>> = Some(Vec::new());
    let mut sniffed_mime: Option<&'static str> = None;

    loop {
        let n = match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err) => {
                log::warn!("OHOS picked {name} read failed: {err}");
                return None;
            }
        };
        let next_total = total.saturating_add(n as u64);
        if let Some(buf) = bytes.as_mut() {
            if next_total <= limit {
                buf.extend_from_slice(&chunk[..n]);
                total = next_total;
                continue;
            }
            sniffed_mime = if !buf.is_empty() {
                nsh_core::picker::sniff(buf).or_else(|| nsh_core::picker::sniff(&chunk[..n]))
            } else {
                nsh_core::picker::sniff(&chunk[..n])
            };
            bytes = None;
            total = next_total;
            if let Some(len) = known_regular_size(reader)
                && len > limit
            {
                total = len.max(total);
                break;
            }
        } else {
            total = next_total;
        }
    }

    let mut picked = match bytes {
        Some(data) => {
            let mut picked = nsh_core::picker::PickedFile::default();
            picked.name = name;
            picked.data = data.into();
            picked
        }
        None => nsh_core::picker::PickedFile::too_large(name, sniffed_mime.unwrap_or(""), total),
    };
    picked.last_modified = modified;
    Some(picked)
}

#[cfg(unix)]
pub(crate) fn read_picked_images_with(
    handles: Vec<PickedHandle>,
    request: &nsh_core::picker::PickRequest,
    mut prepare: impl FnMut(
        Vec<u8>,
        &str,
        &nsh_core::picker::PickRequest,
    ) -> Option<nsh_core::picker::PickedFile>,
) -> Vec<nsh_core::picker::PickedFile> {
    use std::{fs::File, io::Read as _};
    let limit = request.limit.clamp(1, nsh_core::picker::MAX_PICKED) as usize;
    let raw = handles
        .into_iter()
        .take(limit)
        .filter_map(|handle| {
            let file = File::from(handle.descriptor);
            let metadata = file.metadata().ok();
            if metadata
                .as_ref()
                .is_some_and(|m| m.is_file() && m.len() > MAX_PICKED_IMAGE_BYTES)
            {
                log::warn!(
                    "OHOS picked image {} is left out: larger than {MAX_PICKED_IMAGE_BYTES} bytes",
                    handle.name
                );
                return None;
            }
            let modified = metadata.and_then(|m| m.modified().ok());
            let mut bytes = Vec::new();
            if file
                .take(MAX_PICKED_IMAGE_BYTES + 1)
                .read_to_end(&mut bytes)
                .is_err()
                || bytes.len() as u64 > MAX_PICKED_IMAGE_BYTES
            {
                return None;
            }
            let mut picked = prepare(bytes, &handle.name, request)?;
            picked.last_modified = modified;
            Some(picked)
        })
        .collect();
    nsh_core::picker::finish(request, raw)
}

#[cfg(unix)]
pub(crate) fn read_picked_files(
    handles: Vec<PickedHandle>,
    request: &nsh_core::picker::FilePickRequest,
) -> Vec<nsh_core::picker::PickedFile> {
    use std::fs::File;
    let max_count = request.limit.clamp(1, nsh_core::picker::MAX_PICKED) as usize;
    let size_limit = request.size_limit();
    let raw = handles
        .into_iter()
        .take(max_count)
        .filter_map(|handle| {
            let mut file = File::from(handle.descriptor);
            let metadata = file.metadata().ok();
            let modified = metadata.as_ref().and_then(|m| m.modified().ok());
            let initial_regular_len = metadata.as_ref().filter(|m| m.is_file()).map(|m| m.len());
            let mut first_check = true;
            read_bounded_file(&mut file, handle.name, size_limit, modified, |file| {
                if first_check {
                    first_check = false;
                    initial_regular_len
                } else {
                    file.metadata()
                        .ok()
                        .filter(|m| m.is_file())
                        .map(|m| m.len())
                }
            })
        })
        .collect();
    nsh_core::picker::finish_files(request, raw)
}

#[cfg(unix)]
pub(crate) fn retain_picked_fd(fd: i32, name: String) -> std::io::Result<PickedHandle> {
    PickedDescriptor { fd, name }.retain()
}

#[cfg(unix)]
pub(crate) fn read_picked_with(
    handles: Vec<PickedHandle>,
    request: &nsh_core::picker::Pick,
    prepare: impl Fn(
        Vec<u8>,
        &str,
        &nsh_core::picker::PickRequest,
    ) -> Option<nsh_core::picker::PickedFile>,
) -> Vec<nsh_core::picker::PickedFile> {
    use nsh_core::picker::Pick;
    match request {
        Pick::Images(r) => read_picked_images_with(handles, r, prepare),
        Pick::Files(r) => read_picked_files(handles, r),
    }
}

const MAX_OHOS_FILTER_ITEMS: usize = 100;
const MAX_OHOS_SUFFIX_LEN: usize = 255;

fn sanitize_ohos_suffix(ext: &str) -> Option<String> {
    let clean = ext.trim().trim_start_matches('.');
    if clean.is_empty()
        || clean.contains('|')
        || clean.contains(',')
        || clean.chars().any(char::is_whitespace)
    {
        return None;
    }
    let dotted = format!(".{clean}");
    (dotted.len() <= MAX_OHOS_SUFFIX_LEN).then_some(dotted)
}

/// Formats `FileFilter` entries for HarmonyOS `DocumentSelectOptions.fileSuffixFilters`
/// (`"Description|.ext1,.ext2"`), enforcing the SDK's 100-element array cap and
/// individual suffix validity (`<= 255` bytes, deduplicated).
pub(crate) fn format_ohos_open_filters(
    filters: &[nsh_core::file_dialog::FileFilter],
) -> Vec<String> {
    let mut out = Vec::new();
    for filter in filters {
        if out.len() >= MAX_OHOS_FILTER_ITEMS {
            break;
        }
        let mut suffixes: Vec<String> = Vec::new();
        for ext in &filter.extensions {
            if let Some(dotted) = sanitize_ohos_suffix(ext)
                && !suffixes.contains(&dotted)
            {
                suffixes.push(dotted);
            }
        }
        if suffixes.is_empty() {
            continue;
        }
        let joined = suffixes.join(",");
        let name = filter.name.replace('|', " ");
        let trimmed = name.trim();
        if trimmed.is_empty() {
            out.push(joined);
        } else {
            out.push(format!("{trimmed}|{joined}"));
        }
    }
    out
}

/// Formats `FileFilter` entries for HarmonyOS `DocumentSaveOptions.fileSuffixChoices`
/// (one `"Description|.ext"` option per suffix), capped to 100 elements with validated
/// individual suffixes (`<= 255` bytes, deduplicated).
pub(crate) fn format_ohos_save_choices(
    filters: &[nsh_core::file_dialog::FileFilter],
) -> Vec<String> {
    let mut out = Vec::new();
    for filter in filters {
        let name = filter.name.replace('|', " ");
        let trimmed = name.trim();
        let mut seen: Vec<String> = Vec::new();
        for ext in &filter.extensions {
            if out.len() >= MAX_OHOS_FILTER_ITEMS {
                return out;
            }
            let Some(dotted) = sanitize_ohos_suffix(ext) else {
                continue;
            };
            if seen.contains(&dotted) {
                continue;
            }
            seen.push(dotted.clone());
            if trimmed.is_empty() {
                out.push(dotted);
            } else {
                out.push(format!("{trimmed}|{dotted}"));
            }
        }
    }
    out
}

/// Validates that a file path passed to `open_path`, `reveal_path`, or `move_to_trash`
/// is absolute (or already a `file://` URI) and exists on disk when given as a filesystem path.
pub(crate) fn validate_existing_file_request_path(path: &std::path::Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    if raw.is_empty() {
        return Err("path must not be empty".into());
    }
    if raw.contains("://") {
        return Ok(());
    }
    if !path.is_absolute() {
        return Err(format!("path must be absolute: {}", path.display()));
    }
    if !path.exists() {
        return Err(format!("path does not exist: {}", path.display()));
    }
    Ok(())
}

/// Parses the JSON array of chosen paths returned by `NativeSystem.ets` file dialogs.
pub(crate) fn parse_file_request_paths(files: Option<&str>) -> Vec<std::path::PathBuf> {
    let Some(raw) = files.filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let Ok(list) = serde_json::from_str::<Vec<String>>(raw) else {
        return Vec::new();
    };
    list.into_iter()
        .filter(|path| !path.is_empty())
        .map(std::path::PathBuf::from)
        .collect()
}

/// Converts a `NativeClipboard` reply into the `EventKind::Clipboard` payload.
/// User dismissal or read errors resolve as `denied: true` instead of surfacing
/// as an uncaught host error overlay.
pub(crate) fn clipboard_payload(id: u32, value: SystemEvent) -> nsh_core::EventPayload {
    if value.error.is_some() || value.denied == Some(true) {
        return EventPayload::Map(vec![
            ("id", PayloadValue::Number(f64::from(id))),
            ("has", PayloadValue::Bool(false)),
            ("denied", PayloadValue::Bool(true)),
        ]);
    }
    let mut fields = vec![("id", PayloadValue::Number(f64::from(id)))];
    value.append_fields(&mut fields);
    EventPayload::Map(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn read_picked(
        handles: Vec<PickedHandle>,
        request: &nsh_core::picker::Pick,
    ) -> Vec<nsh_core::picker::PickedFile> {
        read_picked_with(handles, request, |bytes, name, _| {
            Some(nsh_core::picker::PickedFile::new(name, "", bytes.into()))
        })
    }

    #[test]
    fn answer_less_notification_listener_delivers_presses_and_skips_empty_replies() {
        let request = Request::<()> {
            route: std::sync::Weak::new(),
            kind: EventKind::Notification,
            id: 0,
            stream: true,
            answer: false,
            paste: None,
        };
        let payload = request.map_payload(SystemEvent {
            pressed: Some("reminder".into()),
            ..Default::default()
        });
        let Some(EventPayload::Map(fields)) = payload else {
            panic!("notification press was dropped");
        };
        assert!(matches!(
            fields.as_slice(),
            [("pressed", PayloadValue::Str(name))] if name == "reminder"
        ));
        assert!(request.map_payload(SystemEvent::default()).is_none());
        let payload = request.map_payload(SystemEvent {
            error: Some("failed".into()),
            ..Default::default()
        });
        assert!(matches!(payload, Some(EventPayload::Map(_))));
    }

    #[cfg(unix)]
    #[test]
    fn retained_descriptor_survives_sdk_close_and_keeps_original_name() {
        use std::{fs::File, os::fd::AsRawFd};
        let path = std::env::temp_dir().join(format!("nsh-picked-{}", std::process::id()));
        std::fs::write(&path, b"picked bytes").unwrap();
        let source = File::open(&path).unwrap();
        let handle = PickedDescriptor {
            fd: source.as_raw_fd(),
            name: "photo.jpg".into(),
        }
        .retain()
        .unwrap();
        drop(source);
        std::fs::remove_file(path).unwrap();
        let files = read_picked(
            vec![handle],
            &nsh_core::picker::Pick::Images(Default::default()),
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "photo.jpg");
        assert_eq!(&*files[0].data, b"picked bytes");
    }

    #[cfg(unix)]
    #[test]
    fn picked_files_preserve_arbitrary_names_and_infer_mime() {
        use std::{fs::File, os::fd::AsRawFd};
        let path = std::env::temp_dir().join(format!("nsh-picked-doc-{}", std::process::id()));
        std::fs::write(&path, b"{\"ok\":true}").unwrap();
        let source = File::open(&path).unwrap();
        let handle = PickedDescriptor {
            fd: source.as_raw_fd(),
            name: "folder/config.json".into(),
        }
        .retain()
        .unwrap();
        drop(source);
        std::fs::remove_file(path).unwrap();
        let files = read_picked(
            vec![handle],
            &nsh_core::picker::Pick::Files(Default::default()),
        );
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].name, "config.json");
        assert_eq!(files[0].mime, "application/json");
        assert_eq!(&*files[0].data, b"{\"ok\":true}");
    }

    #[test]
    fn three_hundred_notification_listens_replace_the_previous_route() {
        let owner = std::sync::Arc::new(());
        let mut requests = BTreeMap::new();
        for key in 1..=300 {
            insert_request(
                &mut requests,
                key,
                Request {
                    route: std::sync::Arc::downgrade(&owner),
                    kind: EventKind::Notification,
                    id: 0,
                    stream: true,
                    answer: false,
                    paste: None,
                },
                |_| true,
            )
            .unwrap();
            assert_eq!(requests.len(), 1);
            assert!(requests.contains_key(&key));
        }
    }

    #[test]
    fn replacing_listener_preserves_other_pending_requests() {
        let owner = std::sync::Arc::new(());
        let mut requests = BTreeMap::new();
        for (key, kind, stream) in [
            (1, EventKind::Clipboard, true),
            (2, EventKind::Notification, false),
            (3, EventKind::Notification, true),
            (4, EventKind::Notification, true),
        ] {
            insert_request(
                &mut requests,
                key,
                Request {
                    route: std::sync::Arc::downgrade(&owner),
                    kind,
                    id: key,
                    stream,
                    answer: true,
                    paste: None,
                },
                |_| true,
            )
            .unwrap();
        }
        assert_eq!(requests.keys().copied().collect::<Vec<_>>(), vec![1, 2, 4]);
    }

    #[test]
    fn file_dialog_filters_and_paths_format_for_ohos_picker() {
        use nsh_core::file_dialog::FileFilter;
        let filters = [
            FileFilter::new("Markdown", ["md", "markdown"]),
            FileFilter::new("", ["txt"]),
        ];
        assert_eq!(
            format_ohos_open_filters(&filters),
            vec!["Markdown|.md,.markdown", ".txt"]
        );
        assert_eq!(
            format_ohos_save_choices(&filters),
            vec!["Markdown|.md", "Markdown|.markdown", ".txt"]
        );
        assert_eq!(
            parse_file_request_paths(Some(r#"["/storage/docs/a.md","/storage/docs/b.txt"]"#)),
            vec![
                std::path::PathBuf::from("/storage/docs/a.md"),
                std::path::PathBuf::from("/storage/docs/b.txt"),
            ]
        );
        assert!(parse_file_request_paths(Some("[]")).is_empty());
        assert!(parse_file_request_paths(None).is_empty());
    }

    #[test]
    fn ohos_open_filters_enforce_sdk_array_cap_and_suffix_validity() {
        use nsh_core::file_dialog::FileFilter;

        // Multi-suffix groups with descriptive labels (>100 chars total) are kept intact as one
        // option rather than artificially split or stripped; HarmonyOS caps array length at 100.
        let audio = FileFilter::new(
            "Audio Files (MP3, FLAC, WAV, AAC, M4A, OGG, OPUS, ALAC, AIFF, WMA, DSD, DSF, DFF)",
            [
                "mp3", "flac", "wav", "aac", "m4a", "ogg", "opus", "alac", "aiff", "wma", "dsd",
                "dsf", "dff", "mp3",
            ],
        );
        assert_eq!(
            format_ohos_open_filters(&[audio]),
            vec![
                "Audio Files (MP3, FLAC, WAV, AAC, M4A, OGG, OPUS, ALAC, AIFF, WMA, DSD, DSF, DFF)|.mp3,.flac,.wav,.aac,.m4a,.ogg,.opus,.alac,.aiff,.wma,.dsd,.dsf,.dff"
            ]
        );

        // Individual suffixes > 255 bytes or containing delimiters/whitespace are rejected;
        // valid suffixes (including 254-char extension -> 255 bytes with dot) are preserved.
        let mut custom = FileFilter::new("Pipe|Label", ["ok"]);
        custom.extensions = vec![
            ".flac".into(),
            "flac".into(),
            "bad|ext".into(),
            "bad,ext".into(),
            "bad ext".into(),
            "a".repeat(254),
            "b".repeat(255),
        ];
        assert_eq!(
            format_ohos_open_filters(&[custom.clone()]),
            vec![format!("Pipe Label|.flac,.{}", "a".repeat(254))]
        );
        assert_eq!(
            format_ohos_save_choices(&[custom]),
            vec![
                "Pipe Label|.flac".to_owned(),
                format!("Pipe Label|.{}", "a".repeat(254))
            ]
        );

        // More than 100 filters is capped at 100 array entries.
        let overflow: Vec<FileFilter> = (0..125)
            .map(|i| FileFilter::new(format!("Type {i}"), [format!("t{i}")]))
            .collect();
        let capped = format_ohos_open_filters(&overflow);
        assert_eq!(capped.len(), MAX_OHOS_FILTER_ITEMS);
        assert_eq!(
            format_ohos_save_choices(&overflow).len(),
            MAX_OHOS_FILTER_ITEMS
        );
    }

    #[test]
    fn file_request_path_validation_rejects_relative_and_missing_paths() {
        let temp_dir = std::env::temp_dir();
        assert!(validate_existing_file_request_path(&temp_dir).is_ok());
        assert!(
            validate_existing_file_request_path(std::path::Path::new(
                "file://docs/storage/Users/currentUser/Documents/a.txt"
            ))
            .is_ok()
        );
        assert!(validate_existing_file_request_path(std::path::Path::new("note.md")).is_err());
        assert!(
            validate_existing_file_request_path(std::path::Path::new(
                "/nonexistent-nsh-path-12345/note.md"
            ))
            .is_err()
        );
    }

    #[test]
    fn clipboard_payload_maps_cancelled_and_error_replies_to_denied() {
        let cancelled = clipboard_payload(
            11,
            SystemEvent {
                has: Some(false),
                denied: Some(true),
                ..Default::default()
            },
        );
        let EventPayload::Map(fields) = cancelled else {
            panic!("expected Map payload");
        };
        assert_eq!(
            fields,
            vec![
                ("id", PayloadValue::Number(11.0)),
                ("has", PayloadValue::Bool(false)),
                ("denied", PayloadValue::Bool(true)),
            ]
        );

        let failed = clipboard_payload(
            12,
            SystemEvent {
                error: Some("paste cancelled".into()),
                ..Default::default()
            },
        );
        let EventPayload::Map(fields) = failed else {
            panic!("expected Map payload");
        };
        assert_eq!(
            fields,
            vec![
                ("id", PayloadValue::Number(12.0)),
                ("has", PayloadValue::Bool(false)),
                ("denied", PayloadValue::Bool(true)),
            ]
        );

        let ok = clipboard_payload(
            13,
            SystemEvent {
                has: Some(true),
                text: Some("hello".into()),
                ..Default::default()
            },
        );
        let EventPayload::Map(fields) = ok else {
            panic!("expected Map payload");
        };
        assert!(fields.contains(&("id", PayloadValue::Number(13.0))));
        assert!(fields.contains(&("has", PayloadValue::Bool(true))));
        assert!(fields.contains(&("text", PayloadValue::Str("hello".into()))));
        assert!(!fields.iter().any(|(key, _)| *key == "denied"));
    }

    #[cfg(unix)]
    #[test]
    fn file_picker_enforces_size_limit_returns_too_large_and_preserves_order() {
        use std::{fs::File, os::fd::AsRawFd};
        let dir = std::env::temp_dir().join(format!("nsh-picked-limits-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let make_handle = |file_name: &str, len: u64, sparse: bool| -> PickedHandle {
            let path = dir.join(file_name);
            let file = File::create(&path).unwrap();
            if sparse {
                file.set_len(len).unwrap();
            } else {
                std::fs::write(&path, vec![b'a'; len as usize]).unwrap();
            }
            let opened = File::open(&path).unwrap();
            PickedDescriptor {
                fd: opened.as_raw_fd(),
                name: file_name.to_owned(),
            }
            .retain()
            .unwrap()
        };

        // Limit = 16 bytes: 15 -> Read, 16 -> Read, 17 -> TooLarge, 512 MiB + 1 sparse -> TooLarge.
        let mut req = nsh_core::picker::FilePickRequest::default();
        req.limit = 10;
        req.max_size = Some(16);
        let handles = vec![
            make_handle("below.txt", 15, false),
            make_handle("exact.txt", 16, false),
            make_handle("over.json", 17, false),
            make_handle(
                "huge.bin",
                nsh_core::picker::MAX_PICKED_FILE_BYTES + 1,
                true,
            ),
        ];
        let picked = read_picked(handles, &nsh_core::picker::Pick::Files(req));
        assert_eq!(picked.len(), 4);
        assert_eq!(picked[0].name, "below.txt");
        assert_eq!(picked[0].status, nsh_core::picker::PickedStatus::Read);
        assert_eq!(picked[0].data.len(), 15);
        assert_eq!(picked[1].name, "exact.txt");
        assert_eq!(picked[1].status, nsh_core::picker::PickedStatus::Read);
        assert_eq!(picked[1].data.len(), 16);
        assert_eq!(picked[2].name, "over.json");
        assert_eq!(picked[2].status, nsh_core::picker::PickedStatus::TooLarge);
        assert!(picked[2].data.is_empty());
        assert_eq!(picked[2].len, 17);
        assert_eq!(picked[2].mime, "application/json");
        assert!(picked[2].last_modified.is_some());
        assert_eq!(picked[3].name, "huge.bin");
        assert_eq!(picked[3].status, nsh_core::picker::PickedStatus::TooLarge);
        assert!(picked[3].data.is_empty());
        assert_eq!(picked[3].len, nsh_core::picker::MAX_PICKED_FILE_BYTES + 1);

        // Default limit (512 MiB): sparse 512 MiB + 1 file is returned as TooLarge, never dropped.
        let huge = make_handle(
            "sparse-over-hard-limit.pdf",
            nsh_core::picker::MAX_PICKED_FILE_BYTES + 1,
            true,
        );
        let picked_default = read_picked(
            vec![huge],
            &nsh_core::picker::Pick::Files(Default::default()),
        );
        assert_eq!(picked_default.len(), 1);
        assert_eq!(
            picked_default[0].status,
            nsh_core::picker::PickedStatus::TooLarge
        );
        assert_eq!(picked_default[0].mime, "application/pdf");
        assert_eq!(
            picked_default[0].len,
            nsh_core::picker::MAX_PICKED_FILE_BYTES + 1
        );

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn known_oversized_file_performs_zero_reads_and_unknown_stream_bounds_buffer() {
        struct CountingReader {
            data: Vec<u8>,
            pos: usize,
            reads: usize,
        }
        impl std::io::Read for CountingReader {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.reads += 1;
                let n = buf.len().min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }

        // Known-size regular file larger than limit must execute 0 read() calls.
        let mut known = CountingReader {
            data: vec![b'x'; 200],
            pos: 0,
            reads: 0,
        };
        let oversized = read_bounded_file(&mut known, "big.bin".into(), 64, None, |_| Some(200))
            .expect("oversized entry");
        assert_eq!(known.reads, 0);
        assert_eq!(oversized.status, nsh_core::picker::PickedStatus::TooLarge);
        assert_eq!(oversized.len, 200);
        assert!(oversized.data.is_empty());

        // Unknown-size stream (e.g. pipe) exceeding limit releases bytes and counts exact length.
        let mut png_header = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        png_header.resize(256, 0);
        let mut stream = CountingReader {
            data: png_header,
            pos: 0,
            reads: 0,
        };
        let streamed_over =
            read_bounded_file(&mut stream, "unnamed".into(), 64, None, |_| None).unwrap();
        assert!(stream.reads > 0);
        assert_eq!(
            streamed_over.status,
            nsh_core::picker::PickedStatus::TooLarge
        );
        assert_eq!(streamed_over.len, 256);
        assert_eq!(streamed_over.mime, "image/png");
        assert!(streamed_over.data.is_empty());

        // Zero size limit accepts empty files and marks 1-byte files tooLarge.
        let mut empty = CountingReader {
            data: Vec::new(),
            pos: 0,
            reads: 0,
        };
        let ok_empty =
            read_bounded_file(&mut empty, "empty.txt".into(), 0, None, |_| None).unwrap();
        assert_eq!(ok_empty.status, nsh_core::picker::PickedStatus::Read);
        assert!(ok_empty.data.is_empty());
        let mut one_byte = CountingReader {
            data: vec![b'1'],
            pos: 0,
            reads: 0,
        };
        let over_zero =
            read_bounded_file(&mut one_byte, "one.txt".into(), 0, None, |_| None).unwrap();
        assert_eq!(over_zero.status, nsh_core::picker::PickedStatus::TooLarge);
        assert_eq!(over_zero.len, 1);
    }

    #[cfg(unix)]
    #[test]
    fn image_picker_passes_request_to_preparer_and_preserves_modified_and_order() {
        use nsh_core::geometry::{DevicePixels, Percentage};
        use std::{fs::File, os::fd::AsRawFd};
        let dir = std::env::temp_dir().join(format!("nsh-picked-img-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let make = |name: &str, bytes: &[u8]| {
            let p = dir.join(name);
            std::fs::write(&p, bytes).unwrap();
            let f = File::open(&p).unwrap();
            PickedDescriptor {
                fd: f.as_raw_fd(),
                name: name.to_owned(),
            }
            .retain()
            .unwrap()
        };
        let mut req = nsh_core::picker::PickRequest::default();
        req.limit = 4;
        req.max_dimension = Some(DevicePixels(4));
        req.quality = Some(Percentage(0.8));
        let handles = vec![make("a.png", b"png-a"), make("b.heic", b"heic-b")];
        let mut seen = Vec::new();
        let out = read_picked_images_with(handles, &req, |bytes, name, passed| {
            seen.push((
                name.to_owned(),
                bytes.len(),
                passed.max_dimension,
                passed.quality,
            ));
            let mut f = nsh_core::picker::PickedFile::new(
                nsh_core::picker::file_name(name, "image/jpeg"),
                "image/jpeg",
                b"reencoded".to_vec().into(),
            );
            f.size = nsh_core::Size::new(DevicePixels(4), DevicePixels(1));
            Some(f)
        });
        assert_eq!(seen.len(), 2);
        assert_eq!(
            seen[0],
            (
                "a.png".into(),
                5,
                Some(DevicePixels(4)),
                Some(Percentage(0.8))
            )
        );
        assert_eq!(
            seen[1],
            (
                "b.heic".into(),
                6,
                Some(DevicePixels(4)),
                Some(Percentage(0.8))
            )
        );
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "a.jpg");
        assert_eq!(out[1].name, "b.jpg");
        assert_eq!(out[0].size.width.0, 4);
        assert_eq!(out[0].size.height.0, 1);
        assert!(out[0].last_modified.is_some());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
