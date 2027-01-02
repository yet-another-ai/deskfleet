//! Metadata stamp and bounded stamp table for local unbundled image files.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use nsh_core::image::MemoryCache;
use rustc_hash::FxHashMap;

pub(crate) const MAX_STAMPS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct FileStamp {
    pub(crate) len: u64,
    pub(crate) ino: u64,
    pub(crate) mtime_sec: i64,
    pub(crate) mtime_nsec: u32,
}

/// A `FileStamp` paired with a strictly monotonic generation id assigned by
/// [`StampTable`], ensuring that a removed-while-leased cache key is never
/// reused if a file is later restored with identical filesystem metadata.
pub(crate) type StampedFile = (FileStamp, u64);

pub(crate) fn file_cache_key(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

impl FileStamp {
    pub(crate) fn from_metadata(meta: &std::fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            Self {
                len: meta.len(),
                ino: meta.ino(),
                mtime_sec: meta.mtime(),
                mtime_nsec: u32::try_from(meta.mtime_nsec()).unwrap_or(0),
            }
        }
        #[cfg(not(unix))]
        {
            let (mtime_sec, mtime_nsec) = match meta.modified() {
                Ok(time) => match time.duration_since(std::time::UNIX_EPOCH) {
                    Ok(d) => (
                        i64::try_from(d.as_secs()).unwrap_or(i64::MAX),
                        d.subsec_nanos(),
                    ),
                    Err(e) => {
                        let d = e.duration();
                        let secs = i64::try_from(d.as_secs()).unwrap_or(i64::MAX);
                        if d.subsec_nanos() == 0 {
                            (-secs, 0)
                        } else {
                            (-secs - 1, 1_000_000_000 - d.subsec_nanos())
                        }
                    }
                },
                Err(_) => (0, 0),
            };
            Self {
                len: meta.len(),
                ino: 0,
                mtime_sec,
                mtime_nsec,
            }
        }
    }

    pub(crate) fn of_path(path: &Path) -> std::io::Result<Self> {
        std::fs::metadata(path).map(|meta| Self::from_metadata(&meta))
    }
}

struct StampEntry {
    state: Option<StampedFile>,
    seq: u64,
    tick: u64,
}

#[derive(Default)]
pub(crate) struct StampTable {
    entries: FxHashMap<PathBuf, StampEntry>,
    order: BTreeMap<u64, PathBuf>,
    tick: u64,
    next_stamp_id: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RetiredStamp {
    pub(crate) path_key: String,
    pub(crate) stamped: StampedFile,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RecordOutcome {
    Recorded {
        stamped: StampedFile,
        superseded: Option<RetiredStamp>,
    },
    Superseded,
}

impl StampTable {
    fn next_tick(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        self.tick
    }

    fn alloc_stamp_id(&mut self) -> u64 {
        self.next_stamp_id = self
            .next_stamp_id
            .checked_add(1)
            .expect("image file stamp id exhausted");
        self.next_stamp_id
    }

    fn evict_for_insert(&mut self) {
        while self.entries.len() >= MAX_STAMPS {
            let Some((_, oldest_path)) = self.order.pop_first() else {
                break;
            };
            self.entries.remove(&oldest_path);
        }
    }

    pub(crate) fn get(&mut self, path: &Path) -> Option<StampedFile> {
        let tick = self.next_tick();
        let entry = self.entries.get_mut(path)?;
        let old_tick = std::mem::replace(&mut entry.tick, tick);
        self.order.remove(&old_tick);
        self.order.insert(tick, path.to_path_buf());
        entry.state
    }

    pub(crate) fn record(&mut self, path: &Path, stamp: FileStamp, seq: u64) -> RecordOutcome {
        let tick = self.next_tick();
        if let Some(entry) = self.entries.get_mut(path) {
            if let Some((existing_stamp, existing_id)) = entry.state
                && existing_stamp == stamp
            {
                entry.seq = entry.seq.max(seq);
                let old_tick = std::mem::replace(&mut entry.tick, tick);
                self.order.remove(&old_tick);
                self.order.insert(tick, path.to_path_buf());
                return RecordOutcome::Recorded {
                    stamped: (stamp, existing_id),
                    superseded: None,
                };
            }
            if seq < entry.seq {
                return RecordOutcome::Superseded;
            }
            let stamp_id = self.alloc_stamp_id();
            let entry = self.entries.get_mut(path).expect("checked entry");
            let superseded = entry
                .state
                .replace((stamp, stamp_id))
                .map(|old| RetiredStamp {
                    path_key: file_cache_key(path),
                    stamped: old,
                });
            entry.seq = seq;
            let old_tick = std::mem::replace(&mut entry.tick, tick);
            self.order.remove(&old_tick);
            self.order.insert(tick, path.to_path_buf());
            return RecordOutcome::Recorded {
                stamped: (stamp, stamp_id),
                superseded,
            };
        }
        self.evict_for_insert();
        let stamp_id = self.alloc_stamp_id();
        self.order.insert(tick, path.to_path_buf());
        self.entries.insert(
            path.to_path_buf(),
            StampEntry {
                state: Some((stamp, stamp_id)),
                seq,
                tick,
            },
        );
        RecordOutcome::Recorded {
            stamped: (stamp, stamp_id),
            superseded: None,
        }
    }

    pub(crate) fn forget(&mut self, path: &Path, seq: u64) -> Option<RetiredStamp> {
        let tick = self.next_tick();
        if let Some(entry) = self.entries.get_mut(path) {
            if seq < entry.seq {
                return None;
            }
            entry.seq = seq;
            let old_tick = std::mem::replace(&mut entry.tick, tick);
            self.order.remove(&old_tick);
            self.order.insert(tick, path.to_path_buf());
            return entry.state.take().map(|old| RetiredStamp {
                path_key: file_cache_key(path),
                stamped: old,
            });
        }
        self.evict_for_insert();
        self.order.insert(tick, path.to_path_buf());
        self.entries.insert(
            path.to_path_buf(),
            StampEntry {
                state: None,
                seq,
                tick,
            },
        );
        None
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }
}

pub(crate) fn retire_stamp<V: Clone + Send + 'static>(
    cache: &MemoryCache<(String, Option<StampedFile>, bool), V>,
    retired: &RetiredStamp,
) {
    cache.remove(&(retired.path_key.clone(), Some(retired.stamped), true));
    cache.remove(&(retired.path_key.clone(), Some(retired.stamped), false));
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        sync::atomic::{AtomicU64, Ordering},
        time::{Duration, UNIX_EPOCH},
    };

    use nsh_core::image::Budget;

    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "nsh-ohos-file-stamp-{tag}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn file_stamp_detects_length_mtime_nanos_and_atomic_rename_inode() {
        let dir = temp_dir("changes");
        let path = dir.join("img.png");
        fs::write(&path, b"1234").unwrap();
        let stamp_initial = FileStamp::of_path(&path).unwrap();

        // 1. Byte length change.
        fs::write(&path, b"123456").unwrap();
        let stamp_len = FileStamp::of_path(&path).unwrap();
        assert_ne!(stamp_initial, stamp_len);
        assert_eq!(stamp_len.len, 6);

        // 2. Same byte length, mtime nanosecond change.
        let t1 = UNIX_EPOCH + Duration::new(1_700_000_000, 100_000_000);
        let t2 = UNIX_EPOCH + Duration::new(1_700_000_000, 200_000_000);
        let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_modified(t1).unwrap();
        drop(f);
        let stamp_t1 = FileStamp::of_path(&path).unwrap();
        let f = fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_modified(t2).unwrap();
        drop(f);
        let stamp_t2 = FileStamp::of_path(&path).unwrap();
        assert_eq!(stamp_t1.len, stamp_t2.len);
        assert_eq!(stamp_t1.mtime_sec, stamp_t2.mtime_sec);
        assert_ne!(stamp_t1, stamp_t2);

        // 3. Atomic rename with identical length and identical mtime changes inode on Unix.
        let tmp = dir.join("img.png.tmp");
        fs::write(&tmp, b"abcdef").unwrap();
        let f = fs::OpenOptions::new().write(true).open(&tmp).unwrap();
        f.set_modified(t2).unwrap();
        drop(f);
        fs::rename(&tmp, &path).unwrap();
        let stamp_renamed = FileStamp::of_path(&path).unwrap();
        assert_eq!(stamp_renamed.len, stamp_t2.len);
        assert_eq!(stamp_renamed.mtime_sec, stamp_t2.mtime_sec);
        #[cfg(unix)]
        {
            assert_ne!(stamp_renamed.ino, stamp_t2.ino);
            assert_ne!(stamp_renamed, stamp_t2);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stamp_table_retires_superseded_entries_and_respects_sequence_and_cap() {
        let budget = Budget::new(1024 * 1024);
        let cache = MemoryCache::<(String, Option<StampedFile>, bool), u32>::new(&budget);
        let mut table = StampTable::default();
        let path = PathBuf::from("/tmp/example.png");
        let path_key = file_cache_key(&path);

        let s1 = FileStamp {
            len: 10,
            ino: 1,
            mtime_sec: 100,
            mtime_nsec: 0,
        };
        let s2 = FileStamp {
            len: 12,
            ino: 2,
            mtime_sec: 100,
            mtime_nsec: 500,
        };

        let stamped1 = match table.record(&path, s1, 1) {
            RecordOutcome::Recorded {
                stamped,
                superseded: None,
            } => stamped,
            other => panic!("expected initial record for s1, got {other:?}"),
        };
        assert_eq!(stamped1.0, s1);
        let _lease_view_1 = cache.insert((path_key.clone(), Some(stamped1), true), 1, 64);
        let _lease_info_1 = cache.insert((path_key.clone(), Some(stamped1), false), 1, 64);
        assert!(cache.contains(&(path_key.clone(), Some(stamped1), true)));
        assert!(cache.contains(&(path_key.clone(), Some(stamped1), false)));

        // Re-recording the same stamp preserves its stamp_id.
        assert_eq!(
            table.record(&path, s1, 1),
            RecordOutcome::Recorded {
                stamped: stamped1,
                superseded: None,
            }
        );

        // Newer observation supersedes `s1`, allocates a new stamp_id, and retires old keys.
        let stamped2 = match table.record(&path, s2, 2) {
            RecordOutcome::Recorded {
                stamped,
                superseded: Some(old),
            } => {
                assert_eq!(old.stamped, stamped1);
                retire_stamp(&cache, &old);
                stamped
            }
            other => panic!("expected superseded s1, got {other:?}"),
        };
        assert_eq!(stamped2.0, s2);
        assert_ne!(stamped2.1, stamped1.1);
        assert!(!cache.contains(&(path_key.clone(), Some(stamped1), true)));
        assert!(!cache.contains(&(path_key.clone(), Some(stamped1), false)));
        let _lease_view_2 = cache.insert((path_key.clone(), Some(stamped2), true), 2, 64);
        assert_eq!(table.get(&path), Some(stamped2));

        // Stale older observation cannot roll back `s2`.
        assert_eq!(table.record(&path, s1, 1), RecordOutcome::Superseded);
        assert_eq!(table.get(&path), Some(stamped2));
        assert!(cache.contains(&(path_key.clone(), Some(stamped2), true)));

        // Forgetting with older seq is ignored; forgetting with newer seq removes and retires,
        // and keeps a tombstone so older decodes cannot resurrect the forgotten entry.
        assert_eq!(table.forget(&path, 1), None);
        let forgotten = table.forget(&path, 3).expect("forgets current stamp");
        assert_eq!(forgotten.stamped, stamped2);
        retire_stamp(&cache, &forgotten);
        assert_eq!(table.get(&path), None);
        assert!(!cache.contains(&(path_key.clone(), Some(stamped2), true)));
        assert_eq!(table.record(&path, s1, 2), RecordOutcome::Superseded);
        assert_eq!(table.get(&path), None);

        // Bounded capacity evicts oldest entries past MAX_STAMPS.
        let mut bounded = StampTable::default();
        for i in 0..(MAX_STAMPS + 16) {
            let p = PathBuf::from(format!("/tmp/file-{i}.png"));
            let stamp = FileStamp {
                len: i as u64,
                ino: i as u64,
                mtime_sec: 1,
                mtime_nsec: 0,
            };
            let _ = bounded.record(&p, stamp, (i + 1) as u64);
        }
        assert_eq!(bounded.len(), MAX_STAMPS);
        assert_eq!(bounded.get(Path::new("/tmp/file-0.png")), None);
        assert!(
            bounded
                .get(Path::new(&format!("/tmp/file-{}.png", MAX_STAMPS + 15)))
                .is_some()
        );
    }

    #[test]
    fn restoring_file_with_identical_stamp_while_old_lease_lives_never_underflows_leases() {
        let budget = Budget::new(1024 * 1024);
        let cache = MemoryCache::<(String, Option<StampedFile>, bool), u32>::new(&budget);
        let mut table = StampTable::default();
        let path = PathBuf::from("/tmp/restored.png");
        let path_key = file_cache_key(&path);
        let s1 = FileStamp {
            len: 512,
            ino: 42,
            mtime_sec: 1_700_000_000,
            mtime_nsec: 123_456,
        };

        // 1. Insert `(s1, id1)` and keep `lease1` alive (e.g. a view still displaying it).
        let stamped1 = match table.record(&path, s1, 1) {
            RecordOutcome::Recorded { stamped, .. } => stamped,
            RecordOutcome::Superseded => unreachable!(),
        };
        let lease1 = cache.insert((path_key.clone(), Some(stamped1), true), 1, 128);
        assert_eq!(budget.used(), 128);

        // 2. File is temporarily renamed away / replaced by an unreadable or oversized entry.
        let retired = table.forget(&path, 2).expect("forgets s1");
        retire_stamp(&cache, &retired);
        assert!(!cache.contains(&(path_key.clone(), Some(stamped1), true)));
        assert_eq!(budget.used(), 0);

        // 3. File is restored with the exact same `FileStamp` `s1`; gets fresh `id2 != id1`.
        let stamped2 = match table.record(&path, s1, 3) {
            RecordOutcome::Recorded { stamped, .. } => stamped,
            RecordOutcome::Superseded => unreachable!(),
        };
        assert_eq!(stamped2.0, s1);
        assert_ne!(stamped2.1, stamped1.1);
        let lease2 = cache.insert((path_key.clone(), Some(stamped2), true), 2, 256);
        assert_eq!(budget.used(), 256);

        // 4. Dropping the old `lease1` must NOT decrement `stamped2`'s lease count or budget.
        drop(lease1);
        assert!(cache.contains(&(path_key.clone(), Some(stamped2), true)));
        assert_eq!(budget.used(), 256);

        // 5. Dropping `lease2` releases `stamped2` cleanly with zero underflow and intact budget.
        drop(lease2);
        assert!(cache.contains(&(path_key.clone(), Some(stamped2), true)));
        assert_eq!(budget.used(), 256);
        cache.clear();
        assert_eq!(budget.used(), 0);
    }
}
