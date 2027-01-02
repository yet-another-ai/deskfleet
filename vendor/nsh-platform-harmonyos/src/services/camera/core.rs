//! Pure camera capture registry, single-capture lock, temp-file RAII cleanup,
//! and bounded photo reader shared by the HarmonyOS runtime and host tests.

use std::{
    fs::{self, File},
    future::Future,
    io::{self, Read as _},
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, Waker},
    time::{SystemTime, UNIX_EPOCH},
};

use rustc_hash::FxHashMap;

/// Maximum captured photo size read into memory before preparation (64 MiB).
pub(crate) const MAX_CAMERA_IMAGE_BYTES: usize = 64 << 20;

/// Single-capture lock ensuring at most one system camera picker runs at a time.
pub(crate) struct CaptureLock(AtomicBool);

impl CaptureLock {
    pub(crate) const fn new() -> Self {
        Self(AtomicBool::new(false))
    }

    /// Acquires the lock, returning `None` if another photo is already being taken.
    pub(crate) fn begin(&self) -> Option<Taking<'_>> {
        (!self.0.swap(true, Ordering::AcqRel)).then(|| Taking(self))
    }

    #[cfg(test)]
    pub(crate) fn is_locked(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// RAII guard holding [`CaptureLock`] until the capture resolves or is dropped.
pub(crate) struct Taking<'a>(&'a CaptureLock);

impl Drop for Taking<'_> {
    fn drop(&mut self) {
        self.0.0.store(false, Ordering::Release);
    }
}

/// Temporary sandbox output file passed as `saveUri` to `@ohos.multimedia.cameraPicker`.
///
/// Unconditionally deletes the file when dropped — whether capture succeeded,
/// was cancelled, failed, or the host session closed.
pub(crate) struct TempOutputFile {
    path: PathBuf,
}

impl TempOutputFile {
    /// Removes stale `capture-*.jpg` files left in `${cache_dir}/nsh-camera`
    /// if the process was terminated while the system camera picker was open.
    pub(crate) fn clear_stale(cache_dir: &Path) {
        let Ok(entries) = fs::read_dir(cache_dir.join("nsh-camera")) else {
            return;
        };
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|ft| ft.is_file())
                && entry
                    .file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("capture-") && n.ends_with(".jpg"))
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    /// Creates an empty writable `${cache_dir}/nsh-camera/capture-{key}.jpg`.
    pub(crate) fn create(cache_dir: &Path, key: u32) -> io::Result<Self> {
        if cache_dir.as_os_str().is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "HarmonyOS cache directory is unavailable",
            ));
        }
        let dir = cache_dir.join("nsh-camera");
        fs::create_dir_all(&dir)?;
        let path = dir.join(format!("capture-{key}.jpg"));
        let _file = File::create(&path)?;
        Ok(Self { path })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn path_string(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }
}

impl Drop for TempOutputFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Wire event delivered from ArkTS `NativeCamera.ets` via `nshCameraEvent`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CameraWireEvent<F> {
    Captured(Option<F>),
    Cancelled,
    Denied,
    Unavailable,
    Failed(String),
}

impl<F> CameraWireEvent<F> {
    pub(crate) fn from_parts(phase: &str, file: Option<F>, error: Option<String>) -> Option<Self> {
        match phase {
            "captured" => Some(Self::Captured(file)),
            "cancelled" => Some(Self::Cancelled),
            "denied" => Some(Self::Denied),
            "unavailable" => Some(Self::Unavailable),
            "failed" => Some(Self::Failed(
                error
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "the camera failed to take a photo".into()),
            )),
            _ => None,
        }
    }
}

/// Outcome delivered to an awaiting `PhotoFuture`.
///
/// On `Captured`, capture resources (`TempOutputFile` + `Taking`) transfer to the
/// future and then to the photo preparation worker so the temp file stays valid
/// while being read. On all non-capture outcomes, the registry drops resources
/// immediately before waking the future so even an unpolled future never leaks
/// the lock or temp file.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CameraOutcome<F, R> {
    Captured { file: Option<F>, resources: R },
    Cancelled,
    Denied,
    Unavailable,
    Failed(String),
}

struct OnceState<T> {
    value: Option<T>,
    closed: bool,
    waker: Option<Waker>,
}

/// Sending half of a single-shot future channel.
pub(crate) struct CameraSender<T>(Arc<Mutex<OnceState<T>>>);

impl<T> CameraSender<T> {
    pub(crate) fn send(self, value: T) {
        let waker = {
            let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
            state.value = Some(value);
            state.waker.take()
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

impl<T> Drop for CameraSender<T> {
    fn drop(&mut self) {
        let waker = {
            let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if state.value.is_none() {
                state.closed = true;
                state.waker.take()
            } else {
                None
            }
        };
        if let Some(waker) = waker {
            waker.wake();
        }
    }
}

/// Receiving half of a single-shot future channel.
pub(crate) struct CameraReceiver<T> {
    state: Arc<Mutex<OnceState<T>>>,
    on_closed: Option<fn() -> T>,
}

impl<T> Unpin for CameraReceiver<T> {}

impl<T> CameraReceiver<T> {
    pub(crate) fn channel(on_closed: fn() -> T) -> (CameraSender<T>, Self) {
        let state = Arc::new(Mutex::new(OnceState {
            value: None,
            closed: false,
            waker: None,
        }));
        (
            CameraSender(state.clone()),
            Self {
                state,
                on_closed: Some(on_closed),
            },
        )
    }
}

impl<T> Future for CameraReceiver<T> {
    type Output = T;

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Self::Output> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(value) = state.value.take() {
            return Poll::Ready(value);
        }
        if state.closed {
            drop(state);
            return Poll::Ready(self
                .on_closed
                .take()
                .expect("CameraReceiver polled after completion")(
            ));
        }
        state.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

/// Owned in-flight capture entry removed from [`CameraRegistry`] before resolving
/// or dropping resources so the registry mutex is never held across `wake()` or I/O.
pub(crate) struct PendingCapture<F, R> {
    host_session_id: u32,
    sender: Option<CameraSender<CameraOutcome<F, R>>>,
    resources: R,
}

impl<F, R> PendingCapture<F, R> {
    /// Resolves the capture outside the registry lock, transferring `resources`
    /// only on `Captured` and releasing them immediately on every other path
    /// (including when the awaiting future was already dropped).
    pub(crate) fn deliver(self, event: CameraWireEvent<F>) {
        let Self {
            sender, resources, ..
        } = self;
        match (sender, event) {
            (Some(sender), CameraWireEvent::Captured(file)) => {
                sender.send(CameraOutcome::Captured { file, resources });
            }
            (Some(sender), CameraWireEvent::Cancelled) => {
                drop(resources);
                sender.send(CameraOutcome::Cancelled);
            }
            (Some(sender), CameraWireEvent::Denied) => {
                drop(resources);
                sender.send(CameraOutcome::Denied);
            }
            (Some(sender), CameraWireEvent::Unavailable) => {
                drop(resources);
                sender.send(CameraOutcome::Unavailable);
            }
            (Some(sender), CameraWireEvent::Failed(message)) => {
                drop(resources);
                sender.send(CameraOutcome::Failed(message));
            }
            (None, _late_event) => {
                // Caller already dropped PhotoFuture; release resources now that
                // ArkTS confirmed cancellation or finished the open picker.
                drop(resources);
            }
        }
    }

    /// Fails the capture due to window teardown outside the registry lock,
    /// immediately releasing `resources` even if the caller never polls its future.
    pub(crate) fn close_session(self) {
        let Self {
            sender, resources, ..
        } = self;
        drop(resources);
        if let Some(sender) = sender {
            sender.send(CameraOutcome::Failed(
                "the HarmonyOS window closed before the photo completed".into(),
            ));
        }
    }
}

/// Multi-window pending camera capture registry partitioned by `host_session_id`.
///
/// All methods only mutate the map and return owned senders/entries so callers
/// drop the registry mutex before waking futures or dropping resources.
pub(crate) struct CameraRegistry<F, R> {
    next_key: u32,
    pending: FxHashMap<u32, PendingCapture<F, R>>,
}

impl<F, R> Default for CameraRegistry<F, R> {
    fn default() -> Self {
        Self {
            next_key: 1,
            pending: FxHashMap::default(),
        }
    }
}

impl<F, R> CameraRegistry<F, R> {
    /// Reserves the next non-zero key not currently present in the registry.
    pub(crate) fn allocate_key(&mut self) -> u32 {
        let mut key = self.next_key;
        if key == 0 {
            key = 1;
        }
        while self.pending.contains_key(&key) {
            key = key.wrapping_add(1).max(1);
        }
        self.next_key = key.wrapping_add(1).max(1);
        key
    }

    /// Inserts an active capture owning `resources` under `key`.
    pub(crate) fn insert(
        &mut self,
        key: u32,
        host_session_id: u32,
        resources: R,
    ) -> CameraReceiver<CameraOutcome<F, R>> {
        let (sender, receiver) = CameraReceiver::channel(|| {
            CameraOutcome::Failed("the camera capture was interrupted".into())
        });
        self.pending.insert(
            key,
            PendingCapture {
                host_session_id,
                sender: Some(sender),
                resources,
            },
        );
        receiver
    }

    /// Removes and returns the pending capture for `key`.
    pub(crate) fn take(&mut self, key: u32) -> Option<PendingCapture<F, R>> {
        self.pending.remove(&key)
    }

    /// Marks `key` cancelled by detaching its awaiting sender while retaining its
    /// `resources` in the registry until ArkTS confirms cancellation/completion or
    /// the host session closes. Returns `(still_active, detached_sender)` so the
    /// caller drops `detached_sender` after releasing the registry lock.
    pub(crate) fn mark_cancelled(
        &mut self,
        key: u32,
    ) -> (bool, Option<CameraSender<CameraOutcome<F, R>>>) {
        let Some(entry) = self.pending.get_mut(&key) else {
            return (false, None);
        };
        (true, entry.sender.take())
    }

    /// Removes and returns all pending captures owned by `host_session_id`, leaving
    /// other windows untouched.
    pub(crate) fn drain_host_session(&mut self, host_session_id: u32) -> Vec<PendingCapture<F, R>> {
        let keys: Vec<u32> = self
            .pending
            .iter()
            .filter_map(|(&key, entry)| (entry.host_session_id == host_session_id).then_some(key))
            .collect();
        keys.into_iter()
            .filter_map(|key| self.pending.remove(&key))
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn active_count(&self) -> usize {
        self.pending.len()
    }
}

/// The name a photo taken now gets, matching iOS and Android:
/// `IMG_<seconds since 1970>.jpg`.
pub(crate) fn photo_name() -> String {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    format!("IMG_{seconds}.jpg")
}

/// Why reading a captured photo file failed before image preparation.
#[derive(Debug)]
pub(crate) enum PhotoReadError {
    Empty,
    TooLarge,
    Io(io::Error),
}

/// Reads up to `max_bytes` from `file`, capturing its `modified` timestamp.
pub(crate) fn read_photo_file(
    file: File,
    max_bytes: usize,
) -> Result<(Vec<u8>, Option<SystemTime>), PhotoReadError> {
    let metadata = file.metadata().ok();
    if metadata
        .as_ref()
        .is_some_and(|m| m.is_file() && m.len() > max_bytes as u64)
    {
        return Err(PhotoReadError::TooLarge);
    }
    let modified = metadata.and_then(|m| m.modified().ok());
    let mut bytes = Vec::new();
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(PhotoReadError::Io)?;
    if bytes.is_empty() {
        return Err(PhotoReadError::Empty);
    }
    if bytes.len() > max_bytes {
        return Err(PhotoReadError::TooLarge);
    }
    Ok((bytes, modified))
}

#[cfg(test)]
mod tests {
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        task::{Wake, Waker},
    };

    use super::*;

    struct CountWake(AtomicUsize);
    impl Wake for CountWake {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn poll_once<F: Future + Unpin>(fut: &mut F, hits: &Arc<CountWake>) -> Poll<F::Output> {
        let waker = Waker::from(hits.clone());
        let mut cx = Context::from_waker(&waker);
        Pin::new(fut).poll(&mut cx)
    }

    #[test]
    fn capture_lock_enforces_single_capture_and_releases_on_drop() {
        let lock = CaptureLock::new();
        assert!(!lock.is_locked());
        let guard = lock.begin().expect("first capture should succeed");
        assert!(lock.is_locked());
        assert!(
            lock.begin().is_none(),
            "2nd concurrent capture must be rejected"
        );
        assert!(
            lock.is_locked(),
            "rejected 2nd capture must not unlock the 1st capture"
        );
        assert!(
            lock.begin().is_none(),
            "3rd concurrent capture after rejected 2nd must also be rejected"
        );
        assert!(lock.is_locked());
        drop(guard);
        assert!(!lock.is_locked());
        let second = lock.begin().expect("capture after drop should succeed");
        assert!(lock.is_locked());
        drop(second);
        assert!(!lock.is_locked());
    }

    #[test]
    fn temp_output_file_creates_under_nsh_camera_and_deletes_on_drop() {
        let root = std::env::temp_dir().join(format!("nsh-camera-temp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        assert!(TempOutputFile::create(Path::new(""), 1).is_err());

        let expected = root.join("nsh-camera").join("capture-7.jpg");
        {
            let temp = TempOutputFile::create(&root, 7).unwrap();
            assert_eq!(temp.path(), expected.as_path());
            assert_eq!(temp.path_string(), expected.to_string_lossy());
            assert!(expected.is_file());
            assert_eq!(fs::metadata(&expected).unwrap().len(), 0);
            fs::write(&expected, b"jpeg-bytes").unwrap();
        }
        assert!(
            !expected.exists(),
            "TempOutputFile::drop must unconditionally delete the file"
        );

        let stale_dir = root.join("nsh-camera");
        fs::create_dir_all(&stale_dir).unwrap();
        let stale_a = stale_dir.join("capture-1.jpg");
        let stale_b = stale_dir.join("capture-99.jpg");
        let keep_other = stale_dir.join("keep.txt");
        fs::write(&stale_a, b"old-exif-a").unwrap();
        fs::write(&stale_b, b"old-exif-b").unwrap();
        fs::write(&keep_other, b"keep").unwrap();
        TempOutputFile::clear_stale(&root);
        assert!(!stale_a.exists() && !stale_b.exists());
        assert!(keep_other.exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn camera_registry_delivers_events_handles_cancellation_and_isolates_sessions() {
        let hits = Arc::new(CountWake(AtomicUsize::new(0)));
        let root = std::env::temp_dir().join(format!("nsh-camera-reg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let lock = CaptureLock::new();
        let lock_b = CaptureLock::new();
        let mut reg: CameraRegistry<u32, (TempOutputFile, Taking<'_>)> = CameraRegistry::default();

        // 1. Captured delivery transfers resources to the caller and ignores late events.
        let k1 = reg.allocate_key();
        let t1 = TempOutputFile::create(&root, k1).unwrap();
        let p1 = t1.path().to_path_buf();
        let mut rx1 = reg.insert(k1, 10, (t1, lock.begin().unwrap()));
        assert!(matches!(poll_once(&mut rx1, &hits), Poll::Pending));
        assert!(p1.exists());
        assert!(lock.is_locked());
        reg.take(k1)
            .unwrap()
            .deliver(CameraWireEvent::Captured(Some(42)));
        assert_eq!(hits.0.load(Ordering::SeqCst), 1);
        assert!(
            p1.exists(),
            "temp file must stay alive until worker reads it"
        );
        assert!(lock.is_locked());
        let Poll::Ready(CameraOutcome::Captured { file, resources }) = poll_once(&mut rx1, &hits)
        else {
            panic!("expected Captured");
        };
        assert_eq!(file, Some(42));
        drop(resources);
        assert!(!p1.exists());
        assert!(!lock.is_locked());
        assert!(reg.take(k1).is_none());
        assert_eq!(reg.active_count(), 0);

        // 2. Cancelled / Denied / Unavailable / Failed immediately release resources even before poll.
        for (phase, err, check) in [
            (
                "cancelled",
                None,
                Box::new(|o: CameraOutcome<u32, (TempOutputFile, Taking<'_>)>| {
                    matches!(o, CameraOutcome::Cancelled)
                })
                    as Box<dyn Fn(CameraOutcome<u32, (TempOutputFile, Taking<'_>)>) -> bool>,
            ),
            (
                "denied",
                None,
                Box::new(|o| matches!(o, CameraOutcome::Denied)),
            ),
            (
                "unavailable",
                None,
                Box::new(|o| matches!(o, CameraOutcome::Unavailable)),
            ),
            (
                "failed",
                Some("picker crashed".into()),
                Box::new(|o| matches!(o, CameraOutcome::Failed(ref m) if m == "picker crashed")),
            ),
            (
                "failed",
                None,
                Box::new(|o| {
                    matches!(
                        o,
                        CameraOutcome::Failed(ref m) if m == "the camera failed to take a photo"
                    )
                }),
            ),
        ] {
            let wire = CameraWireEvent::<u32>::from_parts(phase, None, err).unwrap();
            let k = reg.allocate_key();
            let t = TempOutputFile::create(&root, k).unwrap();
            let p = t.path().to_path_buf();
            let mut rx = reg.insert(k, 10, (t, lock.begin().unwrap()));
            reg.take(k).unwrap().deliver(wire);
            assert!(
                !p.exists() && !lock.is_locked(),
                "non-capture delivery must free temp file and lock before future is polled"
            );
            let Poll::Ready(outcome) = poll_once(&mut rx, &hits) else {
                panic!("expected ready outcome");
            };
            assert!(check(outcome));
        }
        assert!(CameraWireEvent::<u32>::from_parts("unknown", None, None).is_none());

        // 3. Dropped PhotoFuture (mark_cancelled) retains resources while open picker finishes,
        //    then frees both temp file and lock once ArkTS confirms cancellation/completion.
        let k_drop = reg.allocate_key();
        let t_drop = TempOutputFile::create(&root, k_drop).unwrap();
        let p_drop = t_drop.path().to_path_buf();
        let rx_drop = reg.insert(k_drop, 10, (t_drop, lock.begin().unwrap()));
        drop(rx_drop);
        let (still_active, detached) = reg.mark_cancelled(k_drop);
        drop(detached);
        assert!(still_active);
        assert!(p_drop.exists(), "open picker's saveUri must remain valid");
        assert!(
            lock.is_locked(),
            "lock must stay held until ArkTS confirms cancel/completion"
        );
        reg.take(k_drop)
            .unwrap()
            .deliver(CameraWireEvent::Cancelled);
        assert!(!p_drop.exists());
        assert!(!lock.is_locked());
        assert_eq!(reg.active_count(), 0);

        // 4. Unpolled PhotoFuture + session close releases temp file and lock immediately
        //    while isolating other windows' captures.
        let ka = reg.allocate_key();
        let ta = TempOutputFile::create(&root, ka).unwrap();
        let pa = ta.path().to_path_buf();
        let mut rxa = reg.insert(ka, 100, (ta, lock.begin().unwrap()));
        let kb = reg.allocate_key();
        let tb = TempOutputFile::create(&root, kb).unwrap();
        let pb = tb.path().to_path_buf();
        let mut rxb = reg.insert(kb, 200, (tb, lock_b.begin().unwrap()));

        let closed = reg.drain_host_session(100);
        assert_eq!(closed.len(), 1);
        for entry in closed {
            entry.close_session();
        }
        // Without polling `rxa` at all, window 100's lock and temp file are already released!
        assert!(!pa.exists());
        assert!(!lock.is_locked());
        // Window 200 is completely untouched.
        assert!(pb.exists());
        assert!(lock_b.is_locked());
        assert!(matches!(
            poll_once(&mut rxa, &hits),
            Poll::Ready(CameraOutcome::Failed(msg)) if msg.contains("closed")
        ));
        assert!(matches!(poll_once(&mut rxb, &hits), Poll::Pending));
        assert!(reg.take(ka).is_none());
        reg.take(kb).unwrap().deliver(CameraWireEvent::Cancelled);
        assert!(!pb.exists());
        assert!(!lock_b.is_locked());
        assert!(matches!(
            poll_once(&mut rxb, &hits),
            Poll::Ready(CameraOutcome::Cancelled)
        ));
        assert_eq!(reg.active_count(), 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reentrant_waker_locking_registry_does_not_deadlock() {
        struct ReentrantWake {
            reg: Arc<Mutex<CameraRegistry<u32, ()>>>,
            key: u32,
            hits: AtomicUsize,
        }
        impl Wake for ReentrantWake {
            fn wake(self: Arc<Self>) {
                // Simulates a synchronous executor dropping PhotoFuture inside wake(),
                // which re-enters REGISTRY.lock().
                let (_active, detached) = self.reg.lock().unwrap().mark_cancelled(self.key);
                drop(detached);
                self.hits.fetch_add(1, Ordering::SeqCst);
            }
        }

        let reg = Arc::new(Mutex::new(CameraRegistry::<u32, ()>::default()));

        // Reentrant wake during deliver.
        let (k1, mut rx1) = {
            let mut guard = reg.lock().unwrap();
            let k = guard.allocate_key();
            let rx = guard.insert(k, 1, ());
            (k, rx)
        };
        let wake1 = Arc::new(ReentrantWake {
            reg: reg.clone(),
            key: k1,
            hits: AtomicUsize::new(0),
        });
        let waker1 = Waker::from(wake1.clone());
        let mut cx1 = Context::from_waker(&waker1);
        assert_eq!(Pin::new(&mut rx1).poll(&mut cx1), Poll::Pending);

        let entry = reg.lock().unwrap().take(k1).unwrap();
        entry.deliver(CameraWireEvent::Cancelled);
        assert_eq!(wake1.hits.load(Ordering::SeqCst), 1);
        assert_eq!(
            Pin::new(&mut rx1).poll(&mut cx1),
            Poll::Ready(CameraOutcome::Cancelled)
        );

        // Reentrant wake during session teardown.
        let (k2, mut rx2) = {
            let mut guard = reg.lock().unwrap();
            let k = guard.allocate_key();
            let rx = guard.insert(k, 2, ());
            (k, rx)
        };
        let wake2 = Arc::new(ReentrantWake {
            reg: reg.clone(),
            key: k2,
            hits: AtomicUsize::new(0),
        });
        let waker2 = Waker::from(wake2.clone());
        let mut cx2 = Context::from_waker(&waker2);
        assert_eq!(Pin::new(&mut rx2).poll(&mut cx2), Poll::Pending);

        let closed = reg.lock().unwrap().drain_host_session(2);
        for entry in closed {
            entry.close_session();
        }
        assert_eq!(wake2.hits.load(Ordering::SeqCst), 1);
        assert!(matches!(
            Pin::new(&mut rx2).poll(&mut cx2),
            Poll::Ready(CameraOutcome::Failed(_))
        ));
    }

    #[test]
    fn photo_name_and_bounded_reader_validate_size_and_empty_files() {
        let name = photo_name();
        assert!(name.starts_with("IMG_"), "{name}");
        assert!(name.ends_with(".jpg"), "{name}");
        let digits = &name[4..name.len() - 4];
        assert!(!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()));

        let root = std::env::temp_dir().join(format!("nsh-camera-read-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();

        let empty_path = root.join("empty.jpg");
        File::create(&empty_path).unwrap();
        assert!(matches!(
            read_photo_file(File::open(&empty_path).unwrap(), 1024),
            Err(PhotoReadError::Empty)
        ));

        let ok_path = root.join("ok.jpg");
        fs::write(&ok_path, b"hello-jpeg").unwrap();
        let (bytes, modified) = read_photo_file(File::open(&ok_path).unwrap(), 1024).unwrap();
        assert_eq!(bytes, b"hello-jpeg");
        assert!(modified.is_some());

        let big_path = root.join("big.jpg");
        fs::write(&big_path, vec![0xFFu8; 32]).unwrap();
        assert!(matches!(
            read_photo_file(File::open(&big_path).unwrap(), 16),
            Err(PhotoReadError::TooLarge)
        ));

        let _ = fs::remove_dir_all(&root);
    }
}
