//! Pure push payload parsing, error formatting, presentation mapping,
//! registration tracking, and background completion tracking shared by the
//! HarmonyOS runtime and host tests.

use rustc_hash::FxHashMap;

/// Default failure message when a push registration fails without details.
pub(crate) const DEFAULT_REGISTRATION_ERROR: &str = "push registration failed";

/// Failure message when a push provider resolves with an empty token.
pub(crate) const EMPTY_TOKEN_ERROR: &str = "push provider returned an empty token";

/// Maximum completed background results buffered when no live host session can
/// forward them immediately (e.g. cold-start pre-surface expiry).
const MAX_UNDELIVERED_COMPLETIONS: usize = 64;

/// Foreground presentation flags returned synchronously to ArkTS when a remote
/// notification arrives while the app is in front.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PushForegroundPresentation {
    pub(crate) banner: bool,
    pub(crate) list: bool,
    pub(crate) sound: bool,
    pub(crate) badge: bool,
}

impl Default for PushForegroundPresentation {
    fn default() -> Self {
        Self {
            banner: true,
            list: true,
            sound: true,
            badge: true,
        }
    }
}

/// Outcome of a background push delivery, matching `nsh_extra::push::BackgroundResult`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum PushBackgroundResult {
    NewData,
    #[default]
    NoData,
    Failed,
}

impl PushBackgroundResult {
    /// Wire representation sent back to ArkTS (`"newData"`, `"noData"`, `"failed"`).
    pub(crate) const fn as_wire_str(self) -> &'static str {
        match self {
            Self::NewData => "newData",
            Self::NoData => "noData",
            Self::Failed => "failed",
        }
    }
}

/// Parses an incoming push payload string into a [`nsh_core::JsonValue`],
/// falling back to [`nsh_core::JsonValue::String`] when the payload is not
/// valid JSON (and [`nsh_core::JsonValue::Null`] when omitted).
pub(crate) fn parse_push_payload(raw: Option<&str>) -> nsh_core::JsonValue {
    match raw {
        None => nsh_core::JsonValue::Null,
        Some(text) => serde_json::from_str::<nsh_core::JsonValue>(text)
            .unwrap_or_else(|_| nsh_core::JsonValue::String(text.to_owned())),
    }
}

/// Validates that a push device token is non-empty (not blank whitespace).
pub(crate) fn normalize_token(raw: Option<&str>) -> Result<String, &'static str> {
    match raw {
        Some(token) if !token.trim().is_empty() => Ok(token.to_owned()),
        _ => Err(EMPTY_TOKEN_ERROR),
    }
}

/// Formats an error from a push provider (`BusinessError` code and/or message)
/// into a clean diagnostic string.
pub(crate) fn format_push_error(code: Option<i64>, message: Option<&str>) -> String {
    let cleaned = message.map(str::trim).filter(|m| !m.is_empty());
    match (code, cleaned) {
        (Some(code), Some(msg)) => format!("{code}: {msg}"),
        (Some(code), None) => format!("code {code}"),
        (None, Some(msg)) => msg.to_owned(),
        (None, None) => DEFAULT_REGISTRATION_ERROR.to_owned(),
    }
}

/// Parsed wire event delivered from `NativePush.ets` (`nshPushEvent`).
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum PushWireEvent {
    Token(String),
    RegistrationError(String),
    Notification {
        id: String,
        thread_id: String,
        payload: nsh_core::JsonValue,
    },
    Background {
        id: String,
        thread_id: String,
        payload: nsh_core::JsonValue,
    },
}

impl PushWireEvent {
    pub(crate) fn from_parts(
        kind: &str,
        token: Option<&str>,
        id: Option<&str>,
        thread_id: Option<&str>,
        payload: Option<&str>,
        error: Option<&str>,
    ) -> Option<Self> {
        match kind {
            "token" => match normalize_token(token) {
                Ok(tok) => Some(Self::Token(tok)),
                Err(msg) => Some(Self::RegistrationError(msg.to_owned())),
            },
            "registration-error" | "error" => {
                Some(Self::RegistrationError(format_push_error(None, error)))
            }
            "notification" => Some(Self::Notification {
                id: id.unwrap_or_default().to_owned(),
                thread_id: thread_id.unwrap_or_default().to_owned(),
                payload: parse_push_payload(payload),
            }),
            "background" => Some(Self::Background {
                id: id.unwrap_or_default().to_owned(),
                thread_id: thread_id.unwrap_or_default().to_owned(),
                payload: parse_push_payload(payload),
            }),
            _ => None,
        }
    }
}

/// Tracks the host session owning an in-flight `push-register` command so
/// closing that session mid-registration retries on another push-capable
/// session or fails fast instead of hanging `Push.register()`.
#[derive(Debug, Default)]
pub(crate) struct PushRegistrationTracker {
    owner_session_id: Option<u32>,
}

impl PushRegistrationTracker {
    pub(crate) fn begin(&mut self, session_id: u32) {
        self.owner_session_id = Some(session_id);
    }

    pub(crate) fn settle(&mut self) {
        self.owner_session_id = None;
    }

    pub(crate) fn on_session_closed(&mut self, session_id: u32) -> bool {
        if self.owner_session_id == Some(session_id) {
            self.owner_session_id = None;
            true
        } else {
            false
        }
    }

    #[cfg(test)]
    pub(crate) fn owner(&self) -> Option<u32> {
        self.owner_session_id
    }
}

/// Tracks in-flight background push deliveries waiting for
/// `nsh_extra::push::BackgroundCompletion` to drop, plus a bounded buffer for
/// completions that settled while no host session was live.
pub(crate) struct PushCompletionRegistry {
    next_id: u32,
    pending: FxHashMap<u32, Option<u32>>,
    undelivered: Vec<(u32, &'static str)>,
}

impl Default for PushCompletionRegistry {
    fn default() -> Self {
        Self {
            next_id: 1,
            pending: FxHashMap::default(),
            undelivered: Vec::new(),
        }
    }
}

impl PushCompletionRegistry {
    /// Allocates a nonzero completion ID, recording the optional host session
    /// that was active when the delivery arrived.
    pub(crate) fn allocate(&mut self, host_session_id: Option<u32>) -> u32 {
        let mut id = self.next_id;
        if id == 0 {
            id = 1;
        }
        while self.pending.contains_key(&id) {
            id = id.wrapping_add(1).max(1);
        }
        self.next_id = id.wrapping_add(1).max(1);
        self.pending.insert(id, host_session_id);
        id
    }

    /// Completes `id` at most once, returning `(preferred_host_session_id, wire_result)`.
    pub(crate) fn complete(
        &mut self,
        id: u32,
        result: PushBackgroundResult,
    ) -> Option<(Option<u32>, &'static str)> {
        let host_session_id = self.pending.remove(&id)?;
        Some((host_session_id, result.as_wire_str()))
    }

    /// Buffers a completed background result when no live host session can
    /// deliver it immediately (e.g. cold-start expiry before surface binding).
    pub(crate) fn defer_delivery(&mut self, id: u32, result: &'static str) {
        if self.undelivered.iter().any(|(existing, _)| *existing == id) {
            return;
        }
        if self.undelivered.len() >= MAX_UNDELIVERED_COMPLETIONS {
            self.undelivered.remove(0);
        }
        self.undelivered.push((id, result));
    }

    /// Drains any buffered completed background results ready to forward to a
    /// newly available host session.
    pub(crate) fn take_undelivered(&mut self) -> Vec<(u32, &'static str)> {
        std::mem::take(&mut self.undelivered)
    }

    /// Clears session affinity for pending completions associated with a closed
    /// window so another active window can still deliver the completion callback.
    pub(crate) fn detach_host_session(&mut self, host_session_id: u32) -> usize {
        let mut detached = 0;
        for slot in self.pending.values_mut() {
            if *slot == Some(host_session_id) {
                *slot = None;
                detached += 1;
            }
        }
        detached
    }

    #[cfg(test)]
    pub(crate) fn pending_count(&self) -> usize {
        self.pending.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_json_payloads_and_falls_back_to_string_or_null() {
        assert_eq!(parse_push_payload(None), nsh_core::JsonValue::Null);
        assert_eq!(
            parse_push_payload(Some(r#"{"notification":{"title":"Hi"},"count":3}"#)),
            serde_json::json!({"notification": {"title": "Hi"}, "count": 3})
        );
        assert_eq!(
            parse_push_payload(Some("plain text payload")),
            nsh_core::JsonValue::String("plain text payload".into())
        );
        assert_eq!(
            parse_push_payload(Some("")),
            nsh_core::JsonValue::String(String::new())
        );
        assert_eq!(
            parse_push_payload(Some("[1, true, \"ok\"]")),
            serde_json::json!([1, true, "ok"])
        );
    }

    #[test]
    fn formats_business_errors_and_normalizes_tokens() {
        assert_eq!(
            format_push_error(Some(1000900012), Some("Push rights are not activated.")),
            "1000900012: Push rights are not activated."
        );
        assert_eq!(
            format_push_error(Some(1000900011), Some("   ")),
            "code 1000900011"
        );
        assert_eq!(
            format_push_error(None, Some("  network offline  ")),
            "network offline"
        );
        assert_eq!(format_push_error(None, None), "push registration failed");

        assert_eq!(normalize_token(Some("abc123")), Ok("abc123".into()));
        assert_eq!(normalize_token(Some("")), Err(EMPTY_TOKEN_ERROR));
        assert_eq!(normalize_token(Some("   ")), Err(EMPTY_TOKEN_ERROR));
        assert_eq!(normalize_token(None), Err(EMPTY_TOKEN_ERROR));
    }

    #[test]
    fn parses_wire_events_for_token_error_notification_and_background() {
        assert_eq!(
            PushWireEvent::from_parts("token", Some("tok-1"), None, None, None, None),
            Some(PushWireEvent::Token("tok-1".into()))
        );
        assert_eq!(
            PushWireEvent::from_parts("token", Some("  "), None, None, None, None),
            Some(PushWireEvent::RegistrationError(EMPTY_TOKEN_ERROR.into()))
        );
        assert_eq!(
            PushWireEvent::from_parts(
                "registration-error",
                None,
                None,
                None,
                None,
                Some("1000900008: Failed to connect")
            ),
            Some(PushWireEvent::RegistrationError(
                "1000900008: Failed to connect".into()
            ))
        );
        assert_eq!(
            PushWireEvent::from_parts(
                "notification",
                None,
                Some("42"),
                Some("chat-9"),
                Some(r#"{"body":"hello"}"#),
                None
            ),
            Some(PushWireEvent::Notification {
                id: "42".into(),
                thread_id: "chat-9".into(),
                payload: serde_json::json!({"body": "hello"}),
            })
        );
        assert_eq!(
            PushWireEvent::from_parts(
                "background",
                None,
                None,
                Some("sync"),
                Some("not-json"),
                None
            ),
            Some(PushWireEvent::Background {
                id: String::new(),
                thread_id: "sync".into(),
                payload: nsh_core::JsonValue::String("not-json".into()),
            })
        );
        assert_eq!(
            PushWireEvent::from_parts("unknown", None, None, None, None, None),
            None
        );
    }

    #[test]
    fn tracks_background_completions_idempotently_and_buffers_undelivered() {
        let mut reg = PushCompletionRegistry::default();
        let a = reg.allocate(Some(10));
        let b = reg.allocate(Some(20));
        let c = reg.allocate(None);
        assert_ne!(a, 0);
        assert_ne!(a, b);
        assert_ne!(b, c);
        assert_eq!(reg.pending_count(), 3);

        assert_eq!(reg.detach_host_session(10), 1);
        assert_eq!(reg.detach_host_session(10), 0);
        assert_eq!(
            reg.complete(a, PushBackgroundResult::NewData),
            Some((None, "newData"))
        );
        // Second completion for the same ID is a no-op.
        assert_eq!(reg.complete(a, PushBackgroundResult::Failed), None);

        // Undelivered completions are buffered deduplicated and drained in order.
        reg.defer_delivery(a, "newData");
        reg.defer_delivery(a, "failed");
        assert_eq!(
            reg.complete(b, PushBackgroundResult::Failed),
            Some((Some(20), "failed"))
        );
        reg.defer_delivery(b, "failed");
        assert_eq!(reg.take_undelivered(), vec![(a, "newData"), (b, "failed")]);
        assert!(reg.take_undelivered().is_empty());

        assert_eq!(
            reg.complete(c, PushBackgroundResult::NoData),
            Some((None, "noData"))
        );
        assert_eq!(reg.pending_count(), 0);
    }

    #[test]
    fn registration_tracker_detects_closing_owner_session_only() {
        let mut tracker = PushRegistrationTracker::default();
        assert_eq!(tracker.owner(), None);
        assert!(!tracker.on_session_closed(1));

        tracker.begin(7);
        assert_eq!(tracker.owner(), Some(7));
        assert!(!tracker.on_session_closed(8));
        assert_eq!(tracker.owner(), Some(7));

        assert!(tracker.on_session_closed(7));
        assert_eq!(tracker.owner(), None);
        assert!(!tracker.on_session_closed(7));

        tracker.begin(9);
        tracker.settle();
        assert_eq!(tracker.owner(), None);
        assert!(!tracker.on_session_closed(9));
    }

    #[test]
    fn default_foreground_presentation_shows_all_channels() {
        let p = PushForegroundPresentation::default();
        assert!(p.banner && p.list && p.sound && p.badge);
    }
}
