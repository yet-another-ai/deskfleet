//! Pure multi-session share registry shared by the HarmonyOS runtime and host tests.
//!
//! `nsh-extra::share::set_backend` is process-wide, while HarmonyOS hosts
//! sessions per window (`Services`). This module tracks pending share sheets
//! partitioned by `host_session_id` so closing one window fails only shares
//! belonging to that window, while cancellation on drop/replacement suppresses
//! late ArkTS callbacks.

use std::{hash::Hash, path::PathBuf};

use rustc_hash::FxHashMap;

/// Terminal outcome parsed from `nshShareEvent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ShareResolution {
    /// The user finished sharing, optionally naming the chosen target ability.
    Shared { target: Option<String> },
    /// The user dismissed the share sheet without sharing.
    Dismissed,
    /// The platform cannot present a share sheet.
    Unavailable(String),
    /// Sharing failed for another reason.
    Failed(String),
}

impl ShareResolution {
    pub(crate) fn from_parts(
        phase: Option<&str>,
        text: Option<String>,
        error: Option<String>,
        code: Option<&str>,
    ) -> Self {
        let err = error.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        if phase == Some("unavailable")
            || matches!(
                code,
                Some("ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" | "unavailable")
            )
        {
            let message = err
                .or_else(|| text.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "this platform has no share sheet".into());
            return Self::Unavailable(message);
        }
        if let Some(err) = err {
            return Self::Failed(err);
        }
        match phase {
            Some("shared") => {
                let target = text.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
                Self::Shared { target }
            }
            Some("dismissed") | None => Self::Dismissed,
            Some(other) if other.trim().is_empty() => Self::Dismissed,
            Some(other) => Self::Failed(format!("share: unexpected share state `{other}`")),
        }
    }
}

/// Validates that every local file in a `ShareRequest` exists as a readable
/// regular file and converts its path to UTF-8 for HarmonyOS `fileUri`.
///
/// JS callers check files through `System::readable_file`, while Rust callers
/// of `nsh_extra::share::show` bypass JS validation and rely on this check.
pub(crate) fn validate_share_files(files: &[PathBuf]) -> Result<Vec<String>, String> {
    let mut paths = Vec::with_capacity(files.len());
    for path in files {
        let meta = std::fs::metadata(path)
            .map_err(|err| format!("share: cannot read `{}`: {err}", path.display()))?;
        if !meta.is_file() {
            return Err(format!("share: `{}` is not a regular file", path.display()));
        }
        let canonical = std::fs::canonicalize(path)
            .map_err(|err| format!("share: cannot read `{}`: {err}", path.display()))?;
        let raw = canonical
            .to_str()
            .ok_or_else(|| format!("share: `{}` is not valid UTF-8", path.display()))?;
        paths.push(raw.to_owned());
    }
    Ok(paths)
}

/// Platform-independent completion sink for host testing.
pub(crate) trait ShareReplyAdapter {
    fn complete(self, resolution: ShareResolution);
}

struct PendingEntry<S, O> {
    host_session_id: u32,
    owner: Option<O>,
    reply: S,
}

/// Pure multi-session pending share table shared by OHOS runtime and host tests.
pub(crate) struct ShareRegistry<S, O = u64> {
    next_key: u32,
    pending: FxHashMap<u32, PendingEntry<S, O>>,
    by_owner: FxHashMap<O, u32>,
}

impl<S, O> Default for ShareRegistry<S, O> {
    fn default() -> Self {
        Self {
            next_key: 1,
            pending: FxHashMap::default(),
            by_owner: FxHashMap::default(),
        }
    }
}

impl<S: ShareReplyAdapter, O: Copy + Eq + Hash> ShareRegistry<S, O> {
    /// Registers a pending share for `(host_session_id, owner)`.
    ///
    /// If `owner` already has a pending share, it is displaced immediately
    /// (completing as [`ShareResolution::Dismissed`]) and its
    /// `(prev_host_session_id, prev_key)` is returned so the caller can dispatch
    /// `"share-cancel"` before sending the replacement `"share-show"`.
    pub(crate) fn insert(
        &mut self,
        host_session_id: u32,
        owner: Option<O>,
        reply: S,
    ) -> (u32, Option<(u32, u32)>) {
        let displaced = owner.and_then(|o| self.cancel_owner(o));
        let mut key = self.next_key;
        if key == 0 {
            key = 1;
        }
        while self.pending.contains_key(&key) {
            key = key.wrapping_add(1).max(1);
        }
        self.next_key = key.wrapping_add(1).max(1);
        self.pending.insert(
            key,
            PendingEntry {
                host_session_id,
                owner,
                reply,
            },
        );
        if let Some(owner) = owner {
            self.by_owner.insert(owner, key);
        }
        (key, displaced)
    }

    /// Delivers `resolution` to `key` only when it belongs to `host_session_id`.
    /// Mismatched session callbacks are ignored without disturbing the entry.
    pub(crate) fn deliver(
        &mut self,
        host_session_id: u32,
        key: u32,
        resolution: ShareResolution,
    ) -> bool {
        if !self
            .pending
            .get(&key)
            .is_some_and(|entry| entry.host_session_id == host_session_id)
        {
            return false;
        }
        let Some(entry) = self.pending.remove(&key) else {
            return false;
        };
        if let Some(owner) = entry.owner
            && self.by_owner.get(&owner) == Some(&key)
        {
            self.by_owner.remove(&owner);
        }
        entry.reply.complete(resolution);
        true
    }

    /// Removes `key` immediately so any subsequent late callbacks from ArkTS
    /// are ignored. Returns `true` if the entry was still pending.
    pub(crate) fn cancel(&mut self, key: u32) -> bool {
        let Some(entry) = self.pending.remove(&key) else {
            return false;
        };
        if let Some(owner) = entry.owner
            && self.by_owner.get(&owner) == Some(&key)
        {
            self.by_owner.remove(&owner);
        }
        true
    }

    /// Dismisses and removes any active share owned by `owner`, returning its
    /// `(host_session_id, key)` so the caller can cancel it in ArkTS.
    pub(crate) fn cancel_owner(&mut self, owner: O) -> Option<(u32, u32)> {
        let prev_key = self.by_owner.remove(&owner)?;
        let prev = self.pending.remove(&prev_key)?;
        let prev_host = prev.host_session_id;
        prev.reply.complete(ShareResolution::Dismissed);
        Some((prev_host, prev_key))
    }

    /// Completes only pending shares owned by `host_session_id`, leaving shares
    /// on other windows untouched.
    pub(crate) fn close_host_session(&mut self, host_session_id: u32) -> usize {
        let keys: Vec<u32> = self
            .pending
            .iter()
            .filter_map(|(&key, entry)| (entry.host_session_id == host_session_id).then_some(key))
            .collect();
        let count = keys.len();
        for key in keys {
            if let Some(entry) = self.pending.remove(&key) {
                if let Some(owner) = entry.owner
                    && self.by_owner.get(&owner) == Some(&key)
                {
                    self.by_owner.remove(&owner);
                }
                entry.reply.complete(ShareResolution::Failed(
                    "share: the share sheet went away".into(),
                ));
            }
        }
        count
    }

    #[cfg(test)]
    pub(crate) fn active_count(&self) -> usize {
        self.pending.len()
    }
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        sync::{Arc, Mutex},
    };

    use super::*;

    #[derive(Clone, Default)]
    struct RecordedReply(Arc<Mutex<Vec<ShareResolution>>>);

    impl RecordedReply {
        fn results(&self) -> Vec<ShareResolution> {
            self.0.lock().unwrap().clone()
        }
    }

    impl ShareReplyAdapter for RecordedReply {
        fn complete(self, resolution: ShareResolution) {
            self.0.lock().unwrap().push(resolution);
        }
    }

    #[test]
    fn delivers_shared_dismissed_and_errors_and_suppresses_late_events() {
        let mut reg: ShareRegistry<RecordedReply, u64> = ShareRegistry::default();

        let shared = RecordedReply::default();
        let (k1, displaced) = reg.insert(1, Some(100), shared.clone());
        assert_eq!(displaced, None);
        // Mismatched host session must be ignored without disturbing the entry.
        assert!(!reg.deliver(999, k1, ShareResolution::Dismissed));
        assert!(shared.results().is_empty());
        assert!(reg.deliver(
            1,
            k1,
            ShareResolution::from_parts(
                Some("shared"),
                Some("  com.example#entry#ShareAbility  ".into()),
                None,
                None,
            )
        ));
        // Late duplicate event is suppressed.
        assert!(!reg.deliver(1, k1, ShareResolution::Dismissed));
        assert_eq!(
            shared.results(),
            vec![ShareResolution::Shared {
                target: Some("com.example#entry#ShareAbility".into()),
            }]
        );

        let shared_empty = RecordedReply::default();
        let (k2, _) = reg.insert(1, None, shared_empty.clone());
        assert!(reg.deliver(
            1,
            k2,
            ShareResolution::from_parts(Some("shared"), Some("   ".into()), None, None)
        ));
        assert_eq!(
            shared_empty.results(),
            vec![ShareResolution::Shared { target: None }]
        );

        let dismissed = RecordedReply::default();
        let (k3, _) = reg.insert(1, None, dismissed.clone());
        assert!(reg.deliver(
            1,
            k3,
            ShareResolution::from_parts(Some("dismissed"), None, None, None)
        ));
        assert_eq!(dismissed.results(), vec![ShareResolution::Dismissed]);

        let unavail = RecordedReply::default();
        let (k4, _) = reg.insert(1, None, unavail.clone());
        assert!(reg.deliver(
            1,
            k4,
            ShareResolution::from_parts(
                None,
                None,
                Some("no share sheet".into()),
                Some("ERR_FEATURE_UNAVAILABLE_ON_PLATFORM"),
            )
        ));
        assert_eq!(
            unavail.results(),
            vec![ShareResolution::Unavailable("no share sheet".into())]
        );

        let failed = RecordedReply::default();
        let (k5, _) = reg.insert(1, None, failed.clone());
        assert!(reg.deliver(
            1,
            k5,
            ShareResolution::from_parts(
                Some("shared"),
                Some("ignored".into()),
                Some("IPC data is oversized".into()),
                Some("ERR_NSH_HOST_ERROR"),
            )
        ));
        assert_eq!(
            failed.results(),
            vec![ShareResolution::Failed("IPC data is oversized".into())]
        );
        assert_eq!(reg.active_count(), 0);
    }

    #[test]
    fn replacement_by_same_owner_displaces_prior_share_immediately() {
        let mut reg: ShareRegistry<RecordedReply, u64> = ShareRegistry::default();
        let first = RecordedReply::default();
        let second = RecordedReply::default();
        let other_engine = RecordedReply::default();

        let (k1, displaced1) = reg.insert(10, Some(1), first.clone());
        assert_eq!(displaced1, None);
        let (k_other, displaced_other) = reg.insert(10, Some(2), other_engine.clone());
        assert_eq!(displaced_other, None);

        // Same engine starts a new share before the previous future drops:
        // returns `(10, k1)` so the caller dispatches `share-cancel` before `share-show`.
        let (k2, displaced2) = reg.insert(10, Some(1), second.clone());
        assert_eq!(displaced2, Some((10, k1)));
        assert_eq!(first.results(), vec![ShareResolution::Dismissed]);
        // Subsequent drop of `k1` or late ArkTS callback for `k1` is a no-op.
        assert!(!reg.cancel(k1));
        assert!(!reg.deliver(10, k1, ShareResolution::Shared { target: None }));
        // The replacement share and the other engine's share remain active.
        assert!(reg.deliver(
            10,
            k2,
            ShareResolution::Shared {
                target: Some("Mail".into()),
            }
        ));
        assert!(reg.deliver(10, k_other, ShareResolution::Dismissed));
        assert_eq!(
            second.results(),
            vec![ShareResolution::Shared {
                target: Some("Mail".into()),
            }]
        );
        assert_eq!(other_engine.results(), vec![ShareResolution::Dismissed]);
        assert_eq!(reg.active_count(), 0);
    }

    #[test]
    fn cancellation_is_idempotent_and_isolates_host_sessions() {
        let mut reg: ShareRegistry<RecordedReply, u64> = ShareRegistry::default();
        let win_a1 = RecordedReply::default();
        let win_a2 = RecordedReply::default();
        let win_b = RecordedReply::default();

        let (ka1, _) = reg.insert(10, Some(1), win_a1.clone());
        let (ka2, _) = reg.insert(10, Some(2), win_a2.clone());
        let (kb, _) = reg.insert(20, Some(3), win_b.clone());

        // Dropping/replacing ka1 cancels it immediately and ignores late replies.
        assert!(reg.cancel(ka1));
        assert!(!reg.cancel(ka1));
        assert!(!reg.deliver(10, ka1, ShareResolution::Dismissed));
        assert!(win_a1.results().is_empty());

        // Closing window 10 fails only ka2; window 20's share stays live.
        assert_eq!(reg.close_host_session(10), 1);
        assert_eq!(
            win_a2.results(),
            vec![ShareResolution::Failed(
                "share: the share sheet went away".into()
            )]
        );
        assert!(win_b.results().is_empty());
        assert!(!reg.deliver(10, ka2, ShareResolution::Dismissed));

        assert!(reg.deliver(
            20,
            kb,
            ShareResolution::Shared {
                target: Some("SystemShare_CopyToPasteboard".into()),
            }
        ));
        assert_eq!(
            win_b.results(),
            vec![ShareResolution::Shared {
                target: Some("SystemShare_CopyToPasteboard".into()),
            }]
        );
        assert_eq!(reg.active_count(), 0);
    }

    #[test]
    fn parses_unavailable_and_unexpected_phases() {
        assert_eq!(
            ShareResolution::from_parts(Some("unavailable"), None, None, None),
            ShareResolution::Unavailable("this platform has no share sheet".into())
        );
        // Custom provider returning `{ phase: "unavailable", error: "..." }` preserves Unavailable.
        assert_eq!(
            ShareResolution::from_parts(
                Some("unavailable"),
                None,
                Some("share disabled by MDM".into()),
                None,
            ),
            ShareResolution::Unavailable("share disabled by MDM".into())
        );
        assert_eq!(
            ShareResolution::from_parts(None, None, Some("disabled".into()), Some("unavailable")),
            ShareResolution::Unavailable("disabled".into())
        );
        assert_eq!(
            ShareResolution::from_parts(None, None, None, None),
            ShareResolution::Dismissed
        );
        assert_eq!(
            ShareResolution::from_parts(Some("mystery"), None, None, None),
            ShareResolution::Failed("share: unexpected share state `mystery`".into())
        );
    }

    #[test]
    fn validates_share_files_for_regular_missing_and_directory_paths() {
        let dir = std::env::temp_dir().join(format!(
            "nsh-share-files-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.txt");
        fs::write(&file, b"hello").unwrap();

        let expected_canonical = fs::canonicalize(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(validate_share_files(&[]).unwrap(), Vec::<String>::new());
        assert_eq!(
            validate_share_files(std::slice::from_ref(&file)).unwrap(),
            vec![expected_canonical.clone()]
        );
        let uncanonical = dir.join(".").join("note.txt");
        assert_eq!(
            validate_share_files(&[uncanonical]).unwrap(),
            vec![expected_canonical]
        );

        let missing = dir.join("missing.txt");
        let missing_err = validate_share_files(&[missing]).unwrap_err();
        assert!(missing_err.contains("cannot read"), "{missing_err}");

        let dir_err = validate_share_files(std::slice::from_ref(&dir)).unwrap_err();
        assert!(dir_err.contains("not a regular file"), "{dir_err}");

        let _ = fs::remove_dir_all(&dir);
    }
}
