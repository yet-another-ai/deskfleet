//! Image IO stays off the UI thread. Native ArkUI decodes and presents validated
//! encoded data; all HTTP redirects pass the shared Rust capability policy.
//! Pixel buffers (`ImageSrc::rgba`) skip IO and decode: they become PixelMaps
//! as they are, and never enter the caches.

use std::{
    cell::{Cell, RefCell},
    path::{Path, PathBuf},
    rc::{Rc, Weak as UiWeak},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use nsh_core::{
    EventKind, EventPayload, ImageData, ImageOptions, ImageSource, PayloadValue, ResizeMode,
    image::{
        DiskCache, Lease, MemoryCache, budget,
        loader::{self, Context, Location, Priority, Ticket},
    },
};
use nsh_engine::{Access, Assets};
use ohos_arkui_binding::{
    component::{
        attribute::{ArkUICommonAttribute, ArkUIEvent},
        built_in_component::Image,
    },
    types::{
        advanced::LengthMetricUnit, attribute::ArkUINodeAttributeType as A,
        event::NodeEventType as E,
    },
};
use rustc_hash::FxHashMap;

use crate::{
    app::runtime::Dispatcher,
    media::file_stamp::{
        FileStamp, RecordOutcome, StampTable, StampedFile, file_cache_key, retire_stamp,
    },
    render::{
        geometry::Size,
        node::{NativeNode, Node, Result, callback},
    },
    services::executor::Executor,
};

const MAX_DATA: usize = 16 << 20;
const MAX_IMAGE_PIXELS: u64 = 16_777_216;
const MAX_ANIMATED_IMAGE_PIXELS: u64 = 67_108_864;

#[derive(Clone, Copy)]
pub(crate) enum Target {
    View {
        id: u32,
        generation: u64,
        placeholder: bool,
    },
    Info(u32),
    Canvas {
        id: u32,
        generation: u64,
        index: usize,
    },
    OffscreenCanvas {
        id: u32,
        index: usize,
    },
    VideoPoster {
        id: u32,
        generation: u64,
    },
}
pub(crate) struct Ready {
    pub(crate) target: Target,
    pub(crate) data: std::result::Result<Arc<Data>, String>,
    pub(crate) refresh: bool,
}
pub(crate) struct Progress {
    pub(crate) target: Target,
    pub(crate) loaded: u64,
    pub(crate) total: u64,
}
pub(crate) enum LoadResult {
    Ready {
        data: std::result::Result<Arc<Data>, String>,
        refresh_job: Option<Arc<AtomicBool>>,
    },
    Pending(Arc<AtomicBool>),
}
pub(crate) struct Decoded {
    bytes: Arc<[u8]>,
    svg: Option<nsh_core::svg::Raster>,
    /// A pixel buffer (`ImageSrc::rgba`): shown as it is, never encoded.
    rgba: Option<ImageData>,
    frames: Option<Mutex<PixelFrames>>,
    width: u32,
    height: u32,
}
pub(crate) struct Data {
    decoded: Arc<Decoded>,
    file_stamp: Option<FileStamp>,
    _lease: Lease,
}
impl Data {
    pub(crate) fn file_stamp(&self) -> Option<FileStamp> {
        self.file_stamp
    }
}
impl std::ops::Deref for Data {
    type Target = Decoded;
    fn deref(&self) -> &Decoded {
        &self.decoded
    }
}
type CacheKey = (String, Option<StampedFile>, bool);

struct Loading {
    request: crate::media::request::Request<Target>,
    ticket: Mutex<Option<Ticket>>,
}
impl std::ops::Deref for Loading {
    type Target = crate::media::request::Request<Target>;
    fn deref(&self) -> &Self::Target {
        &self.request
    }
}
struct FileWaiter {
    target: Target,
    cancelled: Arc<AtomicBool>,
    refresh: bool,
    recheck_remaining: u8,
}
struct FileLoading {
    waiters: Mutex<Vec<FileWaiter>>,
    stopped: AtomicBool,
}
impl FileLoading {
    fn new(waiters: Vec<FileWaiter>) -> Self {
        Self {
            waiters: Mutex::new(waiters),
            stopped: AtomicBool::new(false),
        }
    }
    fn join(&self, incoming: &mut Vec<FileWaiter>) -> std::result::Result<bool, &'static str> {
        let mut waiters = self.waiters.lock().expect("file image waiters");
        if self.stopped.load(Ordering::Relaxed) {
            return Ok(false);
        }
        if waiters.len().saturating_add(incoming.len()) > 4096 {
            return Err("image request exceeds 4096 consumers");
        }
        waiters.append(incoming);
        Ok(true)
    }
    fn cancelled(&self) -> bool {
        if self.stopped.load(Ordering::Relaxed) {
            return true;
        }
        let waiters = self.waiters.lock().expect("file image waiters");
        let cancelled = waiters
            .iter()
            .all(|waiter| waiter.cancelled.load(Ordering::Relaxed));
        if cancelled {
            self.stopped.store(true, Ordering::Relaxed);
        }
        cancelled
    }
}
fn is_refreshable(target: Target) -> bool {
    matches!(
        target,
        Target::View { .. } | Target::VideoPoster { .. } | Target::Canvas { .. }
    )
}
pub(crate) struct Loader {
    context: Mutex<Context>,
    dispatcher: Weak<Dispatcher>,
    cache: MemoryCache<CacheKey, Arc<Decoded>>,
    pending: Mutex<FxHashMap<(String, bool), Arc<Loading>>>,
    pending_files: Mutex<FxHashMap<(String, FileStamp, bool), Arc<FileLoading>>>,
    stamps: Mutex<StampTable>,
    file_seq: AtomicU64,
}
impl Data {
    pub(crate) fn decoded_bytes(&self) -> usize {
        if let Some(svg) = &self.svg {
            svg.pixels.len()
        } else {
            self.width as usize * self.height as usize * 4
        }
    }
    pub(crate) fn bitmap(&self) -> std::result::Result<ohos_drawing_binding::Bitmap, String> {
        if let Some(rgba) = &self.rgba {
            let (width, height, pixels) = rgba.rgba().expect("rgba data keeps its pixels");
            let mut bitmap = ohos_drawing_binding::Bitmap::new(
                width,
                height,
                ohos_drawing_binding::BitmapFormat::default(),
            );
            let output = bitmap.pixels_mut();
            if output.len() != pixels.len() {
                return Err("image bitmap allocation failed".into());
            }
            // Drawing bitmaps are premultiplied; a pixel buffer is straight.
            for (dst, src) in output
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(pixels.as_chunks::<4>().0)
            {
                let a = u16::from(src[3]);
                if a == 255 {
                    dst.copy_from_slice(src);
                } else {
                    dst[0] = (u16::from(src[0]) * a / 255) as u8;
                    dst[1] = (u16::from(src[1]) * a / 255) as u8;
                    dst[2] = (u16::from(src[2]) * a / 255) as u8;
                    dst[3] = src[3];
                }
            }
            return Ok(bitmap);
        }
        if let Some(svg) = &self.svg {
            let mut bitmap = ohos_drawing_binding::Bitmap::new(
                svg.width,
                svg.height,
                ohos_drawing_binding::BitmapFormat::default(),
            );
            let output = bitmap.pixels_mut();
            if output.len() != svg.pixels.len() {
                return Err("image bitmap allocation failed".into());
            }
            output.copy_from_slice(&svg.pixels);
            return Ok(bitmap);
        }
        use ohos_image_native_binding::{DecodingOptions, ImageSource, types::PixelFormat};
        let source = ImageSource::create_from_data(&self.bytes).map_err(|e| e.to_string())?;
        let raw_info = source.image_info(0).map_err(|e| e.to_string())?;
        let raw_width = raw_info.width().map_err(|e| e.to_string())?;
        let raw_height = raw_info.height().map_err(|e| e.to_string())?;
        let orientation = crate::extensions::read_exif_orientation(&source, &self.bytes);
        let mut options = DecodingOptions::new().map_err(|e| e.to_string())?;
        options
            .set_pixel_format(PixelFormat::Rgba8888)
            .map_err(|e| e.to_string())?;
        let mut pixels = source
            .create_pixelmap(&mut options)
            .map_err(|e| e.to_string())?;
        if orientation != crate::extensions::ExifOrientation::Normal {
            let dec_info = pixels.image_info().map_err(|e| e.to_string())?;
            let dec_w = dec_info.width().unwrap_or(raw_width);
            let dec_h = dec_info.height().unwrap_or(raw_height);
            crate::extensions::apply_orientation(
                &mut pixels,
                orientation,
                raw_width,
                raw_height,
                dec_w,
                dec_h,
            )
            .map_err(|e| e.to_string())?;
        }
        let mut bitmap = ohos_drawing_binding::Bitmap::new(
            self.width,
            self.height,
            ohos_drawing_binding::BitmapFormat::default(),
        );
        let output = bitmap.pixels_mut();
        if output.len() != self.width as usize * self.height as usize * 4 {
            return Err("image bitmap allocation failed".into());
        }
        let read = pixels.read_pixels(output).map_err(|e| e.to_string())?;
        if read != output.len() {
            return Err("image decoder returned incomplete pixels".into());
        }
        Ok(bitmap)
    }
}
impl Loader {
    pub(crate) fn new(
        assets: Arc<dyn Assets>,
        access: Access,
        media_files: Arc<nsh_core::access::MediaFiles>,
        dispatcher: Weak<Dispatcher>,
    ) -> Arc<Self> {
        let access = Arc::new(access);
        Arc::new(Self {
            context: Mutex::new(Context {
                read_asset: Some(Arc::new(move |uri| assets.read(uri))),
                access,
                media_files,
                transport: Some(transport()),
                ..Default::default()
            }),
            dispatcher,
            cache: MemoryCache::new(budget()),
            pending: Mutex::default(),
            pending_files: Mutex::default(),
            stamps: Mutex::default(),
            file_seq: AtomicU64::new(0),
        })
    }
    pub(crate) fn set_disk_cache(&self, cache: Option<DiskCache>) {
        self.context.lock().expect("image context").disk = cache;
    }
    fn next_file_seq(&self) -> u64 {
        self.file_seq.fetch_add(1, Ordering::Relaxed) + 1
    }
    pub(crate) fn load_or_cached(
        self: &Arc<Self>,
        target: Target,
        uri: String,
        inline: Option<ImageData>,
    ) -> LoadResult {
        // A pixel buffer needs no read or decode, and never enters the
        // caches: every buffer is a new image, shown as it is.
        if let Some(data) = inline.as_ref().filter(|data| data.rgba().is_some()) {
            let (width, height, _) = data.rgba().expect("rgba data keeps its pixels");
            let result = if u64::from(width) * u64::from(height) > MAX_IMAGE_PIXELS {
                Err("image dimensions exceed 16 megapixels".into())
            } else {
                Ok(Arc::new(Data {
                    decoded: Arc::new(Decoded {
                        bytes: Vec::new().into(),
                        svg: None,
                        rgba: Some(data.clone()),
                        frames: None,
                        width,
                        height,
                    }),
                    file_stamp: None,
                    _lease: Lease::none(),
                }))
            };
            return LoadResult::Ready {
                data: result,
                refresh_job: None,
            };
        }
        let context = self.context.lock().expect("image context").clone();
        let uri = if inline.is_none() {
            match context
                .access
                .media_url(&uri, None, Some(&context.media_files))
            {
                Some(resolved) => resolved.into_owned(),
                None => {
                    return LoadResult::Ready {
                        data: Err("image URL is not granted by capabilities".into()),
                        refresh_job: None,
                    };
                }
            }
        } else {
            uri
        };
        let is_view = matches!(target, Target::View { .. } | Target::VideoPoster { .. });
        let location = inline
            .map(|bytes| Location::Memory(uri.clone().into(), bytes))
            .or_else(|| context.resolve(&uri));
        let Some(location) = location else {
            return LoadResult::Ready {
                data: Err("unsupported image URI".into()),
                refresh_job: None,
            };
        };
        if let Location::File(path) = location {
            let path_key = file_cache_key(&path);
            if is_view {
                let hit = {
                    let mut stamps = self.stamps.lock().expect("image file stamps");
                    stamps.get(&path).and_then(|stamped| {
                        self.cache
                            .get(&(path_key, Some(stamped), is_view))
                            .map(|(decoded, lease)| (stamped, decoded, lease))
                    })
                };
                if let Some((stamped, decoded, lease)) = hit {
                    let refresh_cancel = Arc::new(AtomicBool::new(false));
                    let refresh_job = self
                        .spawn_file_load(
                            path,
                            is_view,
                            context,
                            Some(stamped.0),
                            vec![FileWaiter {
                                target,
                                cancelled: refresh_cancel.clone(),
                                refresh: true,
                                recheck_remaining: 1,
                            }],
                        )
                        .is_ok()
                        .then_some(refresh_cancel);
                    return LoadResult::Ready {
                        data: Ok(Arc::new(Data {
                            decoded,
                            file_stamp: Some(stamped.0),
                            _lease: lease,
                        })),
                        refresh_job,
                    };
                }
            }
            let cancelled = Arc::new(AtomicBool::new(false));
            let recheck_remaining = if is_refreshable(target) { 2 } else { 0 };
            return match self.spawn_file_load(
                path,
                is_view,
                context,
                None,
                vec![FileWaiter {
                    target,
                    cancelled: cancelled.clone(),
                    refresh: false,
                    recheck_remaining,
                }],
            ) {
                Ok(()) => LoadResult::Pending(cancelled),
                Err(error) => LoadResult::Ready {
                    data: Err(error),
                    refresh_job: None,
                },
            };
        }
        let cache_key = (uri.clone(), None, is_view);
        let key = (uri, is_view);
        if let Some((decoded, lease)) = self.cache.get(&cache_key) {
            return LoadResult::Ready {
                data: Ok(Arc::new(Data {
                    decoded,
                    file_stamp: None,
                    _lease: lease,
                })),
                refresh_job: None,
            };
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let request = {
            let mut pending = self.pending.lock().expect("pending images");
            if let Some((decoded, lease)) = self.cache.get(&cache_key) {
                return LoadResult::Ready {
                    data: Ok(Arc::new(Data {
                        decoded,
                        file_stamp: None,
                        _lease: lease,
                    })),
                    refresh_job: None,
                };
            }
            if let Some(request) = pending.get(&key) {
                match request.join(target, &cancelled) {
                    Ok(true) => return LoadResult::Pending(cancelled),
                    Ok(false) => {}
                    Err(error) => {
                        return LoadResult::Ready {
                            data: Err(error.into()),
                            refresh_job: None,
                        };
                    }
                }
            }
            let request = Arc::new(Loading {
                request: crate::media::request::Request::new(target, cancelled.clone()),
                ticket: Mutex::default(),
            });
            pending.insert(key.clone(), request.clone());
            request
        };
        let decode_key = key.clone();
        let decode_cache_key = cache_key;
        let progress_loader = self.clone();
        let progress_request = request.clone();
        let progress = Arc::new(move |loaded, total| {
            if progress_request.cancelled() {
                progress_request.ticket.lock().expect("image ticket").take();
                // Also retire the platform's waiters: a cancelled shared read has no completion.
                progress_loader.finish(&key, &progress_request, Err("cancelled".into()));
                return;
            }
            if let Some(dispatcher) = progress_loader.dispatcher.upgrade() {
                for waiter in progress_request
                    .waiters
                    .lock()
                    .expect("image waiters")
                    .iter()
                {
                    if !waiter.cancelled.load(Ordering::Relaxed) {
                        dispatcher.image_progress(Progress {
                            target: waiter.target,
                            loaded,
                            total,
                        });
                    }
                }
            }
        });
        let decode_loader = self.clone();
        let decode_request = request.clone();

        let ticket = loader::loader().read(
            location,
            &context,
            Priority::Normal,
            Some(progress),
            Box::new(move |bytes| {
                loader::loader()
                    .decode(Priority::Normal, move || {
                        let result = bytes.and_then(|bytes| {
                            decode_loader.decode(&decode_cache_key, bytes, &decode_request)
                        });
                        decode_loader.finish(&decode_key, &decode_request, result);
                    })
                    .detach();
            }),
        );
        *request.ticket.lock().expect("image ticket") = Some(ticket);
        LoadResult::Pending(cancelled)
    }
    pub(crate) fn load(
        self: &Arc<Self>,
        target: Target,
        uri: String,
        inline: Option<ImageData>,
    ) -> Arc<AtomicBool> {
        match self.load_or_cached(target, uri, inline) {
            LoadResult::Ready { data, refresh_job } => {
                if let Some(dispatcher) = self.dispatcher.upgrade() {
                    dispatcher.image(Ready {
                        target,
                        data,
                        refresh: false,
                    });
                }
                refresh_job.unwrap_or_else(|| Arc::new(AtomicBool::new(false)))
            }
            LoadResult::Pending(cancelled) => cancelled,
        }
    }
    pub(crate) fn revalidate_canvas_file(
        self: &Arc<Self>,
        target: Target,
        uri: String,
        current_stamp: Option<FileStamp>,
    ) -> Option<Arc<AtomicBool>> {
        let context = self.context.lock().expect("image context").clone();
        let resolved = context
            .access
            .media_url(&uri, None, Some(&context.media_files))?
            .into_owned();
        let Location::File(path) = context.resolve(&resolved)? else {
            return None;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        self.spawn_file_load(
            path,
            false,
            context,
            current_stamp,
            vec![FileWaiter {
                target,
                cancelled: cancel.clone(),
                refresh: true,
                recheck_remaining: 1,
            }],
        )
        .is_ok()
        .then_some(cancel)
    }
    fn forget_and_retire(&self, path: &Path, obs_seq: u64) {
        let mut stamps = self.stamps.lock().expect("image file stamps");
        if let Some(old) = stamps.forget(path, obs_seq) {
            retire_stamp(&self.cache, &old);
        }
    }
    fn cached_file_for_stamp(
        &self,
        path: &Path,
        path_key: &str,
        stamp: FileStamp,
        is_view: bool,
    ) -> Option<(Arc<Decoded>, Lease)> {
        let mut stamps = self.stamps.lock().expect("image file stamps");
        let stamped = stamps.get(path).filter(|&(known, _)| known == stamp)?;
        self.cache
            .get(&(path_key.to_owned(), Some(stamped), is_view))
    }
    fn read_consistent_file(
        &self,
        path: &Path,
        access: &nsh_engine::Access,
        media_files: &nsh_core::access::MediaFiles,
        initial_stamp: FileStamp,
        initial_seq: u64,
        cancelled: impl Fn() -> bool,
    ) -> std::result::Result<(ImageData, FileStamp, u64), (String, u64)> {
        let mut stamp = initial_stamp;
        let mut seq = initial_seq;
        for attempt in 0..=2 {
            if cancelled() {
                return Err(("cancelled".into(), seq));
            }
            if stamp.len > MAX_DATA as u64 {
                return Err(("image exceeds 16 MiB".into(), seq));
            }
            if access.is_unrestricted() {
                use std::io::Read as _;
                let file = std::fs::File::open(path)
                    .map_err(|e| (format!("{}: {e}", path.display()), seq))?;
                let before = file
                    .metadata()
                    .map(|m| FileStamp::from_metadata(&m))
                    .map_err(|e| (format!("{}: {e}", path.display()), seq))?;
                if before != stamp {
                    stamp = before;
                    seq = self.next_file_seq();
                }
                if stamp.len > MAX_DATA as u64 {
                    return Err(("image exceeds 16 MiB".into(), seq));
                }
                let mut bytes = Vec::new();
                (&file)
                    .take((MAX_DATA as u64) + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|e| (format!("{}: {e}", path.display()), seq))?;
                if bytes.len() > MAX_DATA {
                    return Err(("image exceeds 16 MiB".into(), seq));
                }
                if cancelled() {
                    return Err(("cancelled".into(), seq));
                }
                // Re-stat the same open fd (via path fallback if needed) so in-place writes
                // during read_to_end are retried cleanly, while atomic renames cannot alias
                // a different inode to the bytes read from this fd.
                let after = file
                    .metadata()
                    .map(|m| FileStamp::from_metadata(&m))
                    .map_err(|e| (format!("{}: {e}", path.display()), seq))?;
                if after == stamp {
                    return Ok((ImageData::from(bytes), stamp, seq));
                }
                if attempt < 2 {
                    stamp = after;
                    seq = self.next_file_seq();
                } else {
                    return Ok((ImageData::from(bytes), stamp, seq));
                }
            } else {
                let bytes = loader::read_file(path, media_files)
                    .map_err(|e| (format!("{}: {e}", path.display()), seq))?;
                if cancelled() {
                    return Err(("cancelled".into(), seq));
                }
                let after = FileStamp::of_path(path)
                    .map_err(|e| (format!("{}: {e}", path.display()), seq))?;
                if after == stamp {
                    return Ok((bytes, stamp, seq));
                }
                if attempt < 2 {
                    stamp = after;
                    seq = self.next_file_seq();
                } else {
                    // Keep the stamp that matches the read attempt so post-decode
                    // revalidation detects `after != stamp` and refreshes cleanly.
                    return Ok((bytes, stamp, seq));
                }
            }
        }
        unreachable!()
    }
    fn dispatch_file_waiters(
        &self,
        waiters: &[FileWaiter],
        result: &std::result::Result<Arc<Data>, String>,
    ) {
        let Some(dispatcher) = self.dispatcher.upgrade() else {
            return;
        };
        for waiter in waiters {
            if waiter.cancelled.load(Ordering::Relaxed) {
                continue;
            }
            if waiter.refresh && result.is_err() {
                continue;
            }
            dispatcher.image(Ready {
                target: waiter.target,
                data: result.clone(),
                refresh: waiter.refresh,
            });
        }
    }
    fn record_and_cache(
        &self,
        path: &Path,
        stamp: FileStamp,
        obs_seq: u64,
        is_view: bool,
        decoded: Arc<Decoded>,
        cost: usize,
    ) -> Arc<Data> {
        let mut stamps = self.stamps.lock().expect("image file stamps");
        match stamps.record(path, stamp, obs_seq) {
            RecordOutcome::Recorded {
                stamped,
                superseded,
            } => {
                if let Some(old) = superseded {
                    retire_stamp(&self.cache, &old);
                }
                let lease = self.cache.insert(
                    (file_cache_key(path), Some(stamped), is_view),
                    decoded.clone(),
                    cost,
                );
                drop(stamps);
                Arc::new(Data {
                    decoded,
                    file_stamp: Some(stamp),
                    _lease: lease,
                })
            }
            RecordOutcome::Superseded => Arc::new(Data {
                decoded,
                file_stamp: Some(stamp),
                _lease: Lease::none(),
            }),
        }
    }
    fn spawn_file_load(
        self: &Arc<Self>,
        path: PathBuf,
        is_view: bool,
        context: Context,
        expected_stamp: Option<FileStamp>,
        waiters: Vec<FileWaiter>,
    ) -> std::result::Result<(), String> {
        let loader = self.clone();
        let mut waiters = waiters;
        Executor::io()?.submit(move || {
            if waiters
                .iter()
                .all(|waiter| waiter.cancelled.load(Ordering::Relaxed))
            {
                return;
            }
            let obs_seq = loader.next_file_seq();
            let now_stamp = match FileStamp::of_path(&path) {
                Ok(stamp) => stamp,
                Err(error) => {
                    loader.forget_and_retire(&path, obs_seq);
                    loader.dispatch_file_waiters(
                        &waiters,
                        &Err(format!("{}: {error}", path.display())),
                    );
                    return;
                }
            };
            if expected_stamp == Some(now_stamp) {
                return;
            }
            if now_stamp.len > MAX_DATA as u64 {
                loader.forget_and_retire(&path, obs_seq);
                loader.dispatch_file_waiters(&waiters, &Err("image exceeds 16 MiB".into()));
                return;
            }
            let path_key = file_cache_key(&path);
            if let Some((decoded, lease)) =
                loader.cached_file_for_stamp(&path, &path_key, now_stamp, is_view)
            {
                let data = Ok(Arc::new(Data {
                    decoded,
                    file_stamp: Some(now_stamp),
                    _lease: lease,
                }));
                loader.dispatch_file_waiters(&waiters, &data);
                return;
            }
            let pending_key = (path_key.clone(), now_stamp, is_view);
            let request = {
                let mut pending = loader.pending_files.lock().expect("pending file images");
                if let Some((decoded, lease)) =
                    loader.cached_file_for_stamp(&path, &path_key, now_stamp, is_view)
                {
                    drop(pending);
                    let data = Ok(Arc::new(Data {
                        decoded,
                        file_stamp: Some(now_stamp),
                        _lease: lease,
                    }));
                    loader.dispatch_file_waiters(&waiters, &data);
                    return;
                }
                if let Some(existing) = pending.get(&pending_key) {
                    match existing.join(&mut waiters) {
                        Ok(true) => return,
                        Ok(false) => {}
                        Err(error) => {
                            drop(pending);
                            loader.dispatch_file_waiters(&waiters, &Err(error.into()));
                            return;
                        }
                    }
                }
                let request = Arc::new(FileLoading::new(waiters));
                pending.insert(pending_key.clone(), request.clone());
                request
            };
            if request.cancelled() {
                loader.finish_file(&pending_key, &request, Err("cancelled".into()), None);
                return;
            }
            let read_result = loader.read_consistent_file(
                &path,
                &context.access,
                &context.media_files,
                now_stamp,
                obs_seq,
                || request.cancelled(),
            );
            let decode_loader = loader.clone();
            let decode_request = request.clone();
            loader::loader()
                .decode(Priority::Normal, move || {
                    let (mut active_stamp, mut active_seq, mut decoded_result) = match read_result {
                        Ok((bytes, stamp, seq)) => (
                            stamp,
                            seq,
                            decode_loader
                                .decode_bytes(bytes, is_view, || decode_request.cancelled()),
                        ),
                        Err((error, seq)) => (now_stamp, seq, Err(error)),
                    };
                    if decoded_result.is_err()
                        && !decode_request.cancelled()
                        && let Ok(later_stamp) = FileStamp::of_path(&path)
                        && later_stamp != active_stamp
                        && later_stamp.len <= MAX_DATA as u64
                    {
                        let retry_seq = decode_loader.next_file_seq();
                        if let Ok((retry_bytes, retry_stamp, final_seq)) = decode_loader
                            .read_consistent_file(
                                &path,
                                &context.access,
                                &context.media_files,
                                later_stamp,
                                retry_seq,
                                || decode_request.cancelled(),
                            )
                            && let Ok(retry_decoded) =
                                decode_loader.decode_bytes(retry_bytes, is_view, || {
                                    decode_request.cancelled()
                                })
                        {
                            active_stamp = retry_stamp;
                            active_seq = final_seq;
                            decoded_result = Ok(retry_decoded);
                        }
                    }
                    let result = match decoded_result {
                        Ok((decoded, cost)) => Ok(decode_loader.record_and_cache(
                            &path,
                            active_stamp,
                            active_seq,
                            is_view,
                            decoded,
                            cost,
                        )),
                        Err(error) => {
                            if !decode_request.cancelled() {
                                decode_loader.forget_and_retire(&path, active_seq);
                            }
                            Err(error)
                        }
                    };
                    let post_check =
                        result
                            .is_ok()
                            .then_some((path, is_view, context, active_stamp));
                    decode_loader.finish_file(&pending_key, &decode_request, result, post_check);
                })
                .detach();
        })
    }
    fn finish_file(
        self: &Arc<Self>,
        key: &(String, FileStamp, bool),
        request: &Arc<FileLoading>,
        data: std::result::Result<Arc<Data>, String>,
        post_check: Option<(PathBuf, bool, Context, FileStamp)>,
    ) {
        let mut pending = self.pending_files.lock().expect("pending file images");
        if pending
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, request))
        {
            pending.remove(key);
        }
        let waiters = std::mem::take(&mut *request.waiters.lock().expect("file image waiters"));
        drop(pending);
        self.dispatch_file_waiters(&waiters, &data);
        if let Some((path, is_view, context, decoded_stamp)) = post_check {
            let next_waiters: Vec<FileWaiter> = waiters
                .into_iter()
                .filter(|w| {
                    !w.cancelled.load(Ordering::Relaxed)
                        && w.recheck_remaining > 0
                        && is_refreshable(w.target)
                })
                .map(|w| FileWaiter {
                    target: w.target,
                    cancelled: w.cancelled,
                    refresh: true,
                    recheck_remaining: w.recheck_remaining - 1,
                })
                .collect();
            if !next_waiters.is_empty() {
                let _ =
                    self.spawn_file_load(path, is_view, context, Some(decoded_stamp), next_waiters);
            }
        }
    }
    fn finish(
        &self,
        key: &(String, bool),
        request: &Arc<Loading>,
        data: std::result::Result<Arc<Data>, String>,
    ) {
        let mut pending = self.pending.lock().expect("pending images");
        if pending
            .get(key)
            .is_some_and(|current| Arc::ptr_eq(current, request))
        {
            pending.remove(key);
        }
        let waiters = std::mem::take(&mut *request.waiters.lock().expect("image waiters"));
        drop(pending);
        if let Some(dispatcher) = self.dispatcher.upgrade() {
            for waiter in waiters {
                if !waiter.cancelled.load(Ordering::Relaxed) {
                    dispatcher.image(Ready {
                        target: waiter.target,
                        data: data.clone(),
                        refresh: false,
                    });
                }
            }
        }
    }
    fn decode_bytes(
        &self,
        bytes: ImageData,
        is_view: bool,
        cancelled: impl Fn() -> bool,
    ) -> std::result::Result<(Arc<Decoded>, usize), String> {
        if cancelled() {
            return Err("cancelled".into());
        }
        if bytes.len() > MAX_DATA {
            return Err("image exceeds 16 MiB".into());
        }
        let (svg, frames, width, height) = if nsh_core::svg::sniff(&bytes) {
            let raster = nsh_core::svg::rasterize_oversampled(&bytes).map_err(|e| e.to_string())?;
            let reported = nsh_core::svg::reported_size(raster.size);
            (
                Some(raster),
                None,
                reported.width.0 as u32,
                reported.height.0 as u32,
            )
        } else {
            let source = ohos_image_native_binding::ImageSource::create_from_data(&bytes)
                .map_err(|e| e.to_string())?;
            let info = source.image_info(0).map_err(|e| e.to_string())?;
            let (raw_width, raw_height) = (
                info.width().map_err(|e| e.to_string())?,
                info.height().map_err(|e| e.to_string())?,
            );
            let orientation = crate::extensions::read_exif_orientation(&source, &bytes);
            let (width, height) = orientation.display_dimensions(raw_width, raw_height);
            let frames = u64::from(source.frame_count().unwrap_or(1).max(1));
            let static_multi = frames > 1 && is_non_animated_multi_image(&bytes);
            let effective_frames = if static_multi { 1 } else { frames };
            let frame_pixels = u64::from(width) * u64::from(height);
            if width == 0
                || height == 0
                || frame_pixels > MAX_IMAGE_PIXELS
                || frame_pixels.saturating_mul(effective_frames) > MAX_ANIMATED_IMAGE_PIXELS
            {
                return Err("image dimensions exceed 16 megapixels".into());
            }
            let pixels = if is_view {
                Some(Mutex::new(PixelFrames::decode(
                    &source,
                    frames,
                    static_multi,
                    orientation,
                    raw_width,
                    raw_height,
                )?))
            } else {
                None
            };
            (None, pixels, width, height)
        };
        if cancelled() {
            return Err("cancelled".into());
        }
        let frame_bytes = frames.as_ref().map_or(0, |frames| {
            let count = frames.lock().expect("decoded frames").pixels.len();
            (width as usize * height as usize * 4).saturating_mul(count)
        });
        let decoded = Arc::new(Decoded {
            bytes: bytes.to_vec().into(),
            svg,
            rgba: None,
            frames,
            width,
            height,
        });
        let cost = decoded.bytes.len().saturating_add(
            decoded
                .svg
                .as_ref()
                .map_or(frame_bytes, |svg| svg.pixels.len()),
        );
        Ok((decoded, cost))
    }
    fn decode(
        &self,
        key: &CacheKey,
        bytes: ImageData,
        request: &Loading,
    ) -> std::result::Result<Arc<Data>, String> {
        let (decoded, cost) = self.decode_bytes(bytes, key.2, || request.cancelled())?;
        let lease = self.cache.insert(key.clone(), decoded.clone(), cost);
        Ok(Arc::new(Data {
            decoded,
            file_stamp: None,
            _lease: lease,
        }))
    }
}

struct PixelFrames {
    pixels: Vec<ohos_image_native_binding::PixelMap>,
    durations: Vec<u32>,
}

// SAFETY: these are owned C ImageKit pixel maps, independent of any napi_env
// or graphics context. After decode only the UI borrows their read-only
// handles under the mutex. Each ArkUI descriptor stays on its UI thread.
unsafe impl Send for PixelFrames {}

fn is_non_animated_multi_image(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x00\x00\x01\x00")
        || bytes.starts_with(b"\x00\x00\x02\x00")
        || bytes.starts_with(b"II*\x00")
        || bytes.starts_with(b"MM\x00*")
}

impl PixelFrames {
    fn decode(
        source: &ohos_image_native_binding::ImageSource,
        count: u64,
        static_multi: bool,
        orientation: crate::extensions::ExifOrientation,
        raw_width: u32,
        raw_height: u32,
    ) -> std::result::Result<Self, String> {
        let mut options =
            ohos_image_native_binding::DecodingOptions::new().map_err(|e| e.to_string())?;
        let orient =
            |pixel: &mut ohos_image_native_binding::PixelMap| -> std::result::Result<(), String> {
                if orientation != crate::extensions::ExifOrientation::Normal {
                    let info = pixel.image_info().map_err(|e| e.to_string())?;
                    let dec_w = info.width().unwrap_or(raw_width);
                    let dec_h = info.height().unwrap_or(raw_height);
                    crate::extensions::apply_orientation(
                        pixel,
                        orientation,
                        raw_width,
                        raw_height,
                        dec_w,
                        dec_h,
                    )
                    .map_err(|e| e.to_string())?;
                }
                Ok(())
            };
        if static_multi {
            if let Ok(list) = source.create_pixelmap_list(&mut options)
                && let Some(mut best) = list.into_iter().max_by_key(|pm| {
                    pm.image_info().ok().map_or(0u64, |info| {
                        u64::from(info.width().unwrap_or(0)) * u64::from(info.height().unwrap_or(0))
                    })
                })
            {
                orient(&mut best)?;
                return Ok(Self {
                    pixels: vec![best],
                    durations: Vec::new(),
                });
            }
        } else if count > 1 {
            let mut pixels = source
                .create_pixelmap_list(&mut options)
                .map_err(|e| e.to_string())?;
            if !pixels.is_empty() {
                for pixel in &mut pixels {
                    orient(pixel)?;
                }
                let delays = source.delay_time_list().unwrap_or_default();
                let durations = (0..pixels.len())
                    .map(|idx| {
                        let delay = delays.get(idx).copied().unwrap_or(100);
                        if delay <= 10 { 100 } else { delay as u32 }
                    })
                    .collect();
                return Ok(Self { pixels, durations });
            }
        }
        let mut pixel = source
            .create_pixelmap(&mut options)
            .map_err(|e| e.to_string())?;
        orient(&mut pixel)?;
        Ok(Self {
            pixels: vec![pixel],
            durations: Vec::new(),
        })
    }
}

pub(crate) struct NativeImage {
    pub(crate) descriptor: ohos_arkui_binding::api::attribute_option::DrawableDescriptor,
    // Descriptors borrow their pixel handles. Each view owns playback state.
    _svg_pixels: Option<ohos_image_native_binding::PixelMap>,
    _data: Arc<Data>,
}
impl NativeImage {
    pub(crate) fn new(data: &Arc<Data>) -> std::result::Result<Self, String> {
        use ohos_image_native_binding::{
            PixelMap, PixelMapInitializationOptions,
            types::{PixelFormat, PixelMapAlphaType},
        };
        if let Some(rgba) = &data.rgba {
            let (width, height, pixels) = rgba.rgba().expect("rgba data keeps its pixels");
            let mut options = PixelMapInitializationOptions::new().map_err(|e| e.to_string())?;
            options.set_width(width).map_err(|e| e.to_string())?;
            options.set_height(height).map_err(|e| e.to_string())?;
            options
                .set_src_pixel_format(PixelFormat::Rgba8888)
                .map_err(|e| e.to_string())?;
            options
                .set_pixel_format(PixelFormat::Rgba8888)
                .map_err(|e| e.to_string())?;
            options
                .set_alpha_type(PixelMapAlphaType::Unpremultiplied)
                .map_err(|e| e.to_string())?;
            options.set_editable(true).map_err(|e| e.to_string())?;
            let mut pixel_map = PixelMap::create_empty(&mut options).map_err(|e| e.to_string())?;
            pixel_map.write_pixels(pixels).map_err(|e| e.to_string())?;
            let descriptor =
                ohos_arkui_binding::api::attribute_option::DrawableDescriptor::from_pixel_map(
                    pixel_map.handle(),
                )
                .map_err(|e| e.to_string())?;
            return Ok(Self {
                descriptor,
                _svg_pixels: Some(pixel_map),
                _data: data.clone(),
            });
        }
        if let Some(svg) = &data.svg {
            let mut options = PixelMapInitializationOptions::new().map_err(|e| e.to_string())?;
            options.set_width(svg.width).map_err(|e| e.to_string())?;
            options.set_height(svg.height).map_err(|e| e.to_string())?;
            options
                .set_src_pixel_format(PixelFormat::Rgba8888)
                .map_err(|e| e.to_string())?;
            options
                .set_pixel_format(PixelFormat::Rgba8888)
                .map_err(|e| e.to_string())?;
            options
                .set_alpha_type(PixelMapAlphaType::Premultiplied)
                .map_err(|e| e.to_string())?;
            let mut raw_pixels = svg.pixels.clone();
            let pixels =
                PixelMap::create(&mut raw_pixels, &mut options).map_err(|e| e.to_string())?;
            let descriptor =
                ohos_arkui_binding::api::attribute_option::DrawableDescriptor::from_pixel_map(
                    pixels.handle(),
                )
                .map_err(|e| e.to_string())?;
            return Ok(Self {
                descriptor,
                _svg_pixels: Some(pixels),
                _data: data.clone(),
            });
        }
        use ohos_arkui_binding::api::attribute_option::DrawableDescriptor;
        let frames = data
            .frames
            .as_ref()
            .ok_or("missing decoded view pixels")?
            .lock()
            .expect("decoded frames");
        let descriptor = if frames.durations.is_empty() {
            DrawableDescriptor::from_pixel_map(frames.pixels[0].handle())
                .map_err(|e| e.to_string())?
        } else {
            let handles: Vec<_> = frames.pixels.iter().map(PixelMap::handle).collect();
            let mut descriptor =
                DrawableDescriptor::from_animated_pixel_map(&handles).map_err(|e| e.to_string())?;
            let total = frames
                .durations
                .iter()
                .copied()
                .fold(0u32, u32::saturating_add);
            descriptor.set_animation_duration(total.clamp(100, i32::MAX as u32) as i32);
            descriptor.set_animation_iteration(-1);
            #[cfg(feature = "api-23")]
            {
                let _ = descriptor.set_animation_frame_durations(&mut frames.durations.clone());
                let _ = descriptor.set_animation_auto_play(1);
            }
            descriptor
        };
        Ok(Self {
            descriptor,
            _svg_pixels: None,
            _data: data.clone(),
        })
    }
}
pub(crate) struct ImageView {
    decoded: RefCell<[Option<NativeImage>; 2]>,
    pub(crate) native: NativeNode,
    owner: UiWeak<Node>,
    loader: Arc<Loader>,
    generation: Cell<u64>,
    jobs: RefCell<Vec<Arc<AtomicBool>>>,
    primary: Cell<bool>,
    loaded: Cell<bool>,
    data: RefCell<Option<Arc<Data>>>,
    color_filter: Cell<Option<[f32; 20]>>,
    radii: Cell<[f32; 4]>,
    applied_radii: Cell<[f32; 4]>,
    blur_radius: Cell<f32>,
    applied_blur: Cell<f32>,
    fade_ms: Cell<f32>,
    fade_pending: Cell<bool>,
    fade_start: Cell<Option<f64>>,
    cached_hit: Cell<bool>,
    mode: Cell<ResizeMode>,
    position: Cell<nsh_core::ObjectPosition>,
    container_size: Cell<Size>,
    fitted: Cell<Option<crate::render::geometry::Rect>>,
    applied_px: Cell<crate::render::geometry::PixelRect>,
    applied_object_fit: Cell<i32>,
    custom_fit: Cell<bool>,
    source: RefCell<Option<ImageSource>>,
    placeholder: RefCell<Option<ImageSource>>,
}
impl ImageView {
    pub(crate) fn new(owner: UiWeak<Node>, loader: Arc<Loader>) -> Result<Rc<Self>> {
        let native = Image::new()?.into_node();
        native
            .borrow()
            .set_length_metric_unit(LengthMetricUnit::Vp)?;
        native
            .borrow()
            .set_bool_attribute(A::ImageDraggable, false)?;
        native.borrow().set_bool_attribute(A::Clip, true)?;
        let image = Rc::new(Self {
            decoded: RefCell::new([None, None]),
            native,
            owner,
            loader,
            generation: Cell::new(0),
            jobs: RefCell::default(),
            primary: Cell::new(false),
            loaded: Cell::new(false),
            data: RefCell::default(),
            color_filter: Cell::new(None),
            radii: Cell::new([0.0; 4]),
            applied_radii: Cell::new([0.0; 4]),
            blur_radius: Cell::new(0.0),
            applied_blur: Cell::new(0.0),
            fade_ms: Cell::new(0.0),
            fade_pending: Cell::new(false),
            fade_start: Cell::new(None),
            cached_hit: Cell::new(false),
            mode: Cell::new(ResizeMode::Cover),
            position: Cell::new(nsh_core::ObjectPosition::default()),
            container_size: Cell::new(Size::new(0.0, 0.0)),
            fitted: Cell::new(None),
            applied_px: Cell::new(crate::render::geometry::PixelRect {
                x: i32::MIN,
                y: i32::MIN,
                width: -1,
                height: -1,
            }),
            applied_object_fit: Cell::new(-1),
            custom_fit: Cell::new(false),
            source: RefCell::new(None),
            placeholder: RefCell::new(None),
        });
        let weak = Rc::downgrade(&image);
        image
            .native
            .borrow_mut()
            .on_event(E::ImageOnComplete, move |event| {
                callback(|| {
                    if let Some(image) = weak.upgrade()
                        && image.primary.get()
                        && event.component_i32(0) == Some(1)
                        && let Some(owner) = image.owner.upgrade()
                    {
                        if !image.loaded.replace(true) {
                            if !image.cached_hit.get()
                                && image.fade_ms.get() > 0.0
                                && !owner.platform.get().reduce_motion
                            {
                                image.native.borrow().set_f32_attribute(A::Opacity, 0.0)?;
                                image.fade_start.set(None);
                                image.fade_pending.set(true);
                                owner.animator.track(&owner);
                            }
                            if let Some(data) = image.data.borrow().as_ref() {
                                owner.emit(
                                    EventKind::Load,
                                    EventPayload::Image(nsh_core::Size::new(
                                        nsh_core::geometry::DevicePixels(data.width as i32),
                                        nsh_core::geometry::DevicePixels(data.height as i32),
                                    )),
                                );
                            }
                            owner.emit(EventKind::LoadEnd, EventPayload::None);
                        }
                        owner.invalidate_composites();
                        owner.flush_arkui()?;
                    }
                    Ok(())
                })
            });
        let weak = Rc::downgrade(&image);
        image
            .native
            .borrow_mut()
            .on_event(E::ImageOnError, move |event| {
                if let Some(image) = weak.upgrade()
                    && image.primary.get()
                {
                    image.failed(format!(
                        "native image error {}",
                        event.component_i32(0).unwrap_or_default()
                    ));
                }
            });
        if let Some(owner) = image.owner.upgrade() {
            owner.native.borrow_mut().add_child(image.native.clone())?;
        }
        Ok(image)
    }
    pub(crate) fn frame(&self, size: Size) -> Result<()> {
        self.container_size.set(size);
        self.sync_layout()
    }
    pub(crate) fn density_changed(&self) -> Result<()> {
        self.sync_blur()?;
        self.sync_layout()
    }
    pub(crate) fn measure(
        &self,
        event: &ohos_arkui_binding::api::node_custom_event::NodeCustomEvent,
    ) -> Result<()> {
        let px = self.applied_px.get();
        if px.width >= 0 && px.height >= 0 {
            crate::render::layout::measure_exact_px(
                event,
                &self.native.borrow(),
                px.width,
                px.height,
            )
        } else {
            crate::render::layout::ChildMeasure::new(event).child(&self.native.borrow())
        }
    }
    pub(crate) fn layout(
        &self,
        event: &ohos_arkui_binding::api::node_custom_event::NodeCustomEvent,
        _scale: f32,
    ) -> Result<()> {
        let px = self.applied_px.get();
        let (x, y) = if px.width >= 0 && px.height >= 0 {
            (px.x, px.y)
        } else {
            (0, 0)
        };
        event.layout_child(&self.native.borrow(), x, y)?;
        Ok(())
    }
    fn natural_size(&self) -> Option<nsh_core::Size<nsh_core::Points>> {
        if !self.primary.get() {
            return None;
        }
        let data = self.data.borrow();
        let data = data.as_ref()?;
        if let Some(svg) = &data.svg {
            return Some(svg.size);
        }
        if let Some(size) = self.source.borrow().as_ref().and_then(|s| s.size)
            && size.width.0 > 0.0
            && size.height.0 > 0.0
        {
            return Some(size);
        }
        if data.width == 0 || data.height == 0 {
            return None;
        }
        let density = self
            .source
            .borrow()
            .as_ref()
            .map_or(1.0, |s| nsh_core::image::density(&s.uri))
            .max(f32::EPSILON);
        Some(nsh_core::Size::new(
            nsh_core::Points(data.width as f32 / density),
            nsh_core::Points(data.height as f32 / density),
        ))
    }
    fn sync_radii(&self) -> Result<()> {
        let container = self.container_size.get();
        let fills_container = self.fitted.get().is_none_or(|r| {
            !self.custom_fit.get()
                || (r.x.abs() <= 0.5
                    && r.y.abs() <= 0.5
                    && (r.width - container.width).abs() <= 0.5
                    && (r.height - container.height).abs() <= 0.5)
        });
        let desired = if fills_container {
            let scale = self.owner.upgrade().map_or(1.0, |owner| owner.scale.get());
            let px = self.applied_px.get();
            let snapped = (px.width > 0 && px.height > 0).then_some((px.width, px.height));
            crate::render::geometry::clamp_border_radii(self.radii.get(), container, snapped, scale)
        } else {
            [0.0; 4]
        };
        if self.applied_radii.replace(desired) != desired {
            self.native
                .borrow()
                .set_attribute(A::BorderRadius, desired.to_vec().into())?;
        }
        Ok(())
    }
    fn sync_layout(&self) -> Result<()> {
        use ohos_arkui_binding::types::advanced::NodeDirtyFlag;
        let container = self.container_size.get();
        let mode = self.mode.get();
        let fitted = crate::render::geometry::image_fit(
            mode,
            self.position.get(),
            self.natural_size(),
            container,
        );
        let custom = fitted.is_some();
        let object_fit = if custom {
            3 // ARKUI_OBJECT_FIT_FILL: fitted bounds own scale, crop and objectPosition
        } else {
            match mode {
                ResizeMode::Contain => 0,   // ARKUI_OBJECT_FIT_CONTAIN
                ResizeMode::Cover => 1,     // ARKUI_OBJECT_FIT_COVER
                ResizeMode::Stretch => 3,   // ARKUI_OBJECT_FIT_FILL
                ResizeMode::ScaleDown => 4, // ARKUI_OBJECT_FIT_SCALE_DOWN
                ResizeMode::Center => 10,   // ARKUI_OBJECT_FIT_NONE_AND_ALIGN_CENTER
            }
        };
        let (owner_px, scale) = match self.owner.upgrade() {
            Some(owner) => {
                let bounds = owner.pixel_bounds();
                ((bounds.width, bounds.height), owner.scale.get())
            }
            None => (
                (
                    container.width.max(0.0).round() as i32,
                    container.height.max(0.0).round() as i32,
                ),
                1.0,
            ),
        };
        let px_rect = crate::render::geometry::snap_image_rect(fitted, container, owner_px, scale);
        let prev_fitted = self.fitted.replace(fitted);
        let prev_custom = self.custom_fit.replace(custom);
        let prev_px = self.applied_px.replace(px_rect);
        let prev_fit = self.applied_object_fit.replace(object_fit);
        if prev_px != px_rect || prev_fit != object_fit {
            let native = self.native.borrow();
            if prev_fit != object_fit {
                native.set_i32_attribute(A::ImageObjectFit, object_fit)?;
            }
            if prev_px.width != px_rect.width || prev_px.height != px_rect.height {
                native.set_length_metric_unit(LengthMetricUnit::Px)?;
                let sized = native
                    .width(px_rect.width as f32)
                    .and_then(|()| native.height(px_rect.height as f32));
                let unit_restored = native.set_length_metric_unit(LengthMetricUnit::Vp);
                sized?;
                unit_restored?;
            }
            native.set_layout_rect([px_rect.x, px_rect.y, px_rect.width, px_rect.height])?;
        }
        self.sync_radii()?;
        if (prev_fitted != fitted || prev_custom != custom || prev_px != px_rect)
            && let Some(owner) = self.owner.upgrade()
        {
            let host = owner.native.borrow();
            host.mark_dirty(NodeDirtyFlag::NeedMeasure)?;
            host.mark_dirty(NodeDirtyFlag::NeedLayout)?;
            owner.invalidate_composites();
            if owner.scene_active() {
                owner.invalidate_scene();
            }
        }
        Ok(())
    }
    pub(crate) fn style(
        &self,
        style: &nsh_core::ViewStyle,
        filter_matrix: Option<[f32; 20]>,
    ) -> Result<()> {
        let desired_filter = if let Some(color) = style.tint_color {
            let (r, g, b, a) = color.to_f64();
            Some([
                0.0_f32, 0.0, 0.0, 0.0, r as f32, 0.0, 0.0, 0.0, 0.0, g as f32, 0.0, 0.0, 0.0, 0.0,
                b as f32, 0.0, 0.0, 0.0, a as f32, 0.0,
            ])
        } else {
            filter_matrix
        };
        if self.color_filter.replace(desired_filter) != desired_filter {
            let native = self.native.borrow();
            if let Some(matrix) = desired_filter {
                native.set_attribute(A::ImageColorFilter, matrix.to_vec().into())?;
            } else {
                native.reset_attribute(A::ImageColorFilter)?;
            }
        }
        let c = style.corner_radius;
        let r = style.border_radius.0;
        let radii =
            [c.top_left, c.top_right, c.bottom_left, c.bottom_right].map(|v| v.map_or(r, |p| p.0));
        if self.radii.replace(radii) != radii {
            self.sync_radii()?;
        }
        self.sync_blur()?;
        Ok(())
    }
    fn sync_blur(&self) -> Result<()> {
        let scale = self.owner.upgrade().map_or(1.0, |owner| owner.scale.get());
        let blur =
            crate::render::composition::geometry::native_blur_value(self.blur_radius.get(), scale);
        if self.applied_blur.replace(blur) != blur {
            self.native.borrow().set_f32_attribute(A::Blur, blur)?;
        }
        Ok(())
    }
    pub(crate) fn tick(&self, now: f64) -> Result<bool> {
        if !self.fade_pending.get() {
            return Ok(false);
        }
        let start = match self.fade_start.get() {
            Some(start) => start,
            None => {
                self.fade_start.set(Some(now));
                now
            }
        };
        let reduced = self
            .owner
            .upgrade()
            .is_none_or(|n| n.platform.get().reduce_motion);
        let fade_ms = self.fade_ms.get();
        let progress = if reduced || fade_ms <= 0.0 {
            1.0
        } else {
            ((now - start) / fade_ms as f64).clamp(0.0, 1.0) as f32
        };
        self.native
            .borrow()
            .set_f32_attribute(A::Opacity, progress)?;
        if progress >= 1.0 {
            self.fade_pending.set(false);
            self.fade_start.set(None);
        }
        Ok(progress < 1.0)
    }
    pub(crate) fn configure(
        &self,
        source: Option<ImageSource>,
        mode: ResizeMode,
        options: ImageOptions,
    ) -> Result<()> {
        let same_sources =
            *self.source.borrow() == source && *self.placeholder.borrow() == options.placeholder;
        self.fade_ms.set(options.fade_ms.unwrap_or(0.0).max(0.0));
        self.blur_radius.set(options.blur_radius.0);
        self.mode.set(mode);
        self.position.set(options.position);
        // ARKUI_IMAGE_INTERPOLATION_NONE / LOW. Update even for a cached
        // source: a style change alone can switch the sampling mode.
        self.native.borrow().set_i32_attribute(
            A::ImageInterpolation,
            i32::from(!options.rendering.is_pixelated()),
        )?;
        self.sync_blur()?;
        self.sync_layout()?;
        if same_sources {
            return Ok(());
        }
        *self.source.borrow_mut() = source.clone();
        *self.placeholder.borrow_mut() = options.placeholder.clone();
        self.cancel();
        self.fade_pending.set(false);
        self.fade_start.set(None);
        self.native.borrow().set_f32_attribute(A::Opacity, 1.0)?;
        let generation = self.generation.get().wrapping_add(1);
        self.generation.set(generation);
        self.primary.set(false);
        self.loaded.set(false);
        self.data.borrow_mut().take();
        self.sync_layout()?;
        // A pixel buffer swaps in synchronously: keep the previous frame on
        // screen until the new one is set, so a per-frame source does not
        // flash blank between the reset and the set.
        let seamless = source
            .as_ref()
            .and_then(|source| source.data.as_ref())
            .is_some_and(|data| data.rgba().is_some());
        self.native.borrow().reset_attribute(A::ImageAlt)?;
        self.decoded.borrow_mut()[1] = None;
        let Some(owner) = self.owner.upgrade() else {
            self.cached_hit.set(false);
            if !seamless {
                self.native.borrow().reset_attribute(A::ImageSrc)?;
                self.decoded.borrow_mut()[0] = None;
            }
            return Ok(());
        };
        if let Some(source) = source {
            owner.emit(EventKind::LoadStart, EventPayload::None);
            match self.loader.load_or_cached(
                Target::View {
                    id: owner.id,
                    generation,
                    placeholder: false,
                },
                source.uri.to_string(),
                source.data,
            ) {
                LoadResult::Ready {
                    data: result,
                    refresh_job,
                } => {
                    if let Some(job) = refresh_job {
                        self.jobs.borrow_mut().push(job);
                    }
                    let ok = result.is_ok();
                    self.cached_hit.set(ok);
                    self.ready(generation, false, result, false)?;
                    if !ok && let Some(placeholder) = options.placeholder {
                        match self.loader.load_or_cached(
                            Target::View {
                                id: owner.id,
                                generation,
                                placeholder: true,
                            },
                            placeholder.uri.to_string(),
                            placeholder.data,
                        ) {
                            LoadResult::Ready {
                                data: res,
                                refresh_job,
                            } => {
                                if let Some(job) = refresh_job {
                                    self.jobs.borrow_mut().push(job);
                                }
                                self.ready(generation, true, res, false)?;
                            }
                            LoadResult::Pending(pjob) => {
                                self.jobs.borrow_mut().push(pjob);
                            }
                        }
                    }
                }
                LoadResult::Pending(job) => {
                    self.cached_hit.set(false);
                    if !seamless {
                        self.native.borrow().reset_attribute(A::ImageSrc)?;
                        self.decoded.borrow_mut()[0] = None;
                    }
                    self.jobs.borrow_mut().push(job);
                    if let Some(placeholder) = options.placeholder {
                        match self.loader.load_or_cached(
                            Target::View {
                                id: owner.id,
                                generation,
                                placeholder: true,
                            },
                            placeholder.uri.to_string(),
                            placeholder.data,
                        ) {
                            LoadResult::Ready {
                                data: res,
                                refresh_job,
                            } => {
                                if let Some(job) = refresh_job {
                                    self.jobs.borrow_mut().push(job);
                                }
                                self.ready(generation, true, res, false)?;
                            }
                            LoadResult::Pending(pjob) => {
                                self.jobs.borrow_mut().push(pjob);
                            }
                        }
                    }
                }
            }
        } else {
            self.cached_hit.set(false);
            if !seamless {
                self.native.borrow().reset_attribute(A::ImageSrc)?;
                self.decoded.borrow_mut()[0] = None;
            }
        }
        Ok(())
    }
    pub(crate) fn ready(
        &self,
        generation: u64,
        placeholder: bool,
        result: std::result::Result<Arc<Data>, String>,
        refresh: bool,
    ) -> Result<()> {
        if generation != self.generation.get() {
            return Ok(());
        }
        if refresh {
            let Ok(data) = result else {
                return Ok(());
            };
            if placeholder {
                if self.primary.get() {
                    return Ok(());
                }
                let Ok(decoded) = NativeImage::new(&data) else {
                    return Ok(());
                };
                self.native
                    .borrow()
                    .set_attribute(A::ImageAlt, (&decoded.descriptor).into())?;
                self.decoded.borrow_mut()[1] = Some(decoded);
                return Ok(());
            }
            let Ok(decoded) = NativeImage::new(&data) else {
                return Ok(());
            };
            self.primary.set(true);
            self.cached_hit.set(true);
            *self.data.borrow_mut() = Some(data);
            self.sync_layout()?;
            self.native
                .borrow()
                .set_attribute(A::ImageSrc, (&decoded.descriptor).into())?;
            self.decoded.borrow_mut()[0] = Some(decoded);
            if let Some(owner) = self.owner.upgrade() {
                owner.invalidate_composites();
                if owner.scene_active() {
                    owner.invalidate_scene();
                }
            }
            return Ok(());
        }
        match result {
            Ok(data) => {
                let decoded = match NativeImage::new(&data) {
                    Ok(decoded) => decoded,
                    Err(error) => {
                        if !placeholder {
                            if self.decoded.borrow()[0].is_some() {
                                self.native.borrow().reset_attribute(A::ImageSrc)?;
                                self.decoded.borrow_mut()[0] = None;
                            }
                            self.failed(error);
                        }
                        return Ok(());
                    }
                };
                if placeholder {
                    self.native
                        .borrow()
                        .set_attribute(A::ImageAlt, (&decoded.descriptor).into())?;
                } else {
                    self.primary.set(true);
                    *self.data.borrow_mut() = Some(data.clone());
                    self.sync_layout()?;
                    self.native
                        .borrow()
                        .set_attribute(A::ImageSrc, (&decoded.descriptor).into())?;
                }
                self.decoded.borrow_mut()[usize::from(placeholder)] = Some(decoded);
            }
            Err(message) if !placeholder => {
                if self.decoded.borrow()[0].is_some() {
                    self.native.borrow().reset_attribute(A::ImageSrc)?;
                    self.decoded.borrow_mut()[0] = None;
                }
                self.failed(message);
            }
            Err(_) => {}
        }
        Ok(())
    }
    pub(crate) fn progress(&self, generation: u64, loaded: u64, total: u64) {
        if generation == self.generation.get()
            && let Some(owner) = self.owner.upgrade()
        {
            owner.emit(
                EventKind::Progress,
                EventPayload::Map(vec![
                    ("loaded", PayloadValue::Number(loaded as f64)),
                    ("total", PayloadValue::Number(total as f64)),
                ]),
            );
        }
    }
    fn failed(&self, message: String) {
        if !self.loaded.replace(true)
            && let Some(owner) = self.owner.upgrade()
        {
            owner.emit(EventKind::Error, EventPayload::Error { message });
            owner.emit(EventKind::LoadEnd, EventPayload::None);
        }
    }
    fn cancel(&self) {
        for job in self.jobs.borrow_mut().drain(..) {
            job.store(true, Ordering::Relaxed);
        }
    }
}
impl Drop for ImageView {
    fn drop(&mut self) {
        self.cancel();
        let result = (|| -> Result<()> {
            if self.native.borrow().is_owned() {
                self.native.borrow().reset_attribute(A::ImageSrc)?;
                self.native.borrow().reset_attribute(A::ImageAlt)?;
            }
            Ok(())
        })();
        if let Err(error) = result {
            log::error!("OHOS image retirement: {error}; retaining descriptors");
            std::mem::forget(self.decoded.replace([None, None]));
        }
    }
}
pub(crate) fn info(
    control: &nsh_engine::EngineControl,
    id: u32,
    result: std::result::Result<Arc<Data>, String>,
) {
    let mut values = vec![("id", PayloadValue::Number(id as f64))];
    match result {
        Ok(data) => {
            values.push(("width", PayloadValue::Number(data.width as f64)));
            values.push(("height", PayloadValue::Number(data.height as f64)));
        }
        Err(error) => values.push(("error", PayloadValue::Str(error))),
    }
    control.dispatch_event(
        nsh_core::ROOT_ID,
        EventKind::ImageInfo,
        EventPayload::Map(values),
    );
}

struct OhosTransport(ureq::Agent);

pub(crate) fn transport() -> Arc<dyn loader::Transport> {
    static TRANSPORT: std::sync::OnceLock<Arc<OhosTransport>> = std::sync::OnceLock::new();
    TRANSPORT
        .get_or_init(|| {
            Arc::new(OhosTransport(
                ureq::Agent::config_builder()
                    .http_status_as_error(false)
                    .max_redirects(0)
                    .max_redirects_will_error(false)
                    .timeout_global(Some(loader::TIMEOUT))
                    .build()
                    .into(),
            ))
        })
        .clone()
}

impl loader::Transport for OhosTransport {
    fn get(&self, get: loader::Get<'_>) -> std::result::Result<nsh_core::image::Fetched, String> {
        use std::io::Read as _;

        use nsh_core::image::{
            CacheHeaders, Fetched,
            loader::{MAX_BYTES, MAX_REDIRECTS, TIMEOUT, redirect},
        };
        let proxy = crate::services::net::SystemProxy::read().map_err(|error| error.to_string())?;
        let deadline = std::time::Instant::now() + TIMEOUT;
        let mut url = get.url.to_owned();
        let mut redirects = Vec::new();
        for hop in 0..=MAX_REDIRECTS {
            if get.cancelled.load(Ordering::Relaxed) {
                return Err("cancelled".into());
            }
            let mut request = self.0.get(&url);
            for (name, value) in get.headers {
                request = request.header(*name, value);
            }
            let remaining = deadline
                .checked_duration_since(std::time::Instant::now())
                .ok_or("image request timed out")?;
            let mut response = request
                .config()
                .proxy(proxy.for_url(&url))
                .timeout_global(Some(remaining))
                .build()
                .call()
                .map_err(|error| error.to_string())?;
            let status = response.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                if hop == MAX_REDIRECTS {
                    return Err("too many image redirects".into());
                }
                let location = response
                    .headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .ok_or("image redirect without a Location")?;
                match redirect(get.access, &url, location) {
                    Ok(next) => {
                        redirects.push(next.clone());
                        url = next;
                        continue;
                    }
                    Err(refusal) => {
                        return Ok(Fetched::refused(status, refusal).redirected(redirects));
                    }
                }
            }
            let headers = CacheHeaders::from_lookup(|name| {
                let values: Vec<_> = response
                    .headers()
                    .get_all(name)
                    .iter()
                    .filter_map(|v| v.to_str().ok())
                    .collect();
                (!values.is_empty()).then(|| values.join(", "))
            });
            if status >= 300 {
                return Ok(Fetched::new(status, headers, Vec::new()).redirected(redirects));
            }
            let total = response.body().content_length().unwrap_or(0);
            if total > MAX_BYTES {
                return Err("image exceeds loader byte limit".into());
            }
            let mut reader = response
                .body_mut()
                .with_config()
                .limit(MAX_BYTES + 1)
                .reader();
            let mut bytes = Vec::new();
            let mut chunk = [0; 64 << 10];
            loop {
                if get.cancelled.load(Ordering::Relaxed) {
                    return Err("cancelled".into());
                }
                let count = reader.read(&mut chunk).map_err(|error| error.to_string())?;
                if count == 0 {
                    break;
                }
                if bytes.len() as u64 + count as u64 > MAX_BYTES {
                    return Err("image exceeds loader byte limit".into());
                }
                bytes.extend_from_slice(&chunk[..count]);
                (get.progress)(bytes.len() as u64, total);
            }
            return Ok(Fetched::new(status, headers, bytes).redirected(redirects));
        }
        Err("no image response".into())
    }
}

#[cfg(test)]
mod tests {
    use std::{
        fs,
        time::{Duration, UNIX_EPOCH},
    };

    use nsh_core::image::Budget;

    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("nsh-ohos-image-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn dummy_decoded(tag: u8, width: u32, height: u32) -> Arc<Decoded> {
        Arc::new(Decoded {
            bytes: vec![tag; 16].into(),
            svg: None,
            rgba: None,
            frames: None,
            width,
            height,
        })
    }

    #[test]
    fn file_stamp_detects_size_mtime_nanos_and_atomic_rename_inode() {
        let dir = test_dir("stamp");
        let path = dir.join("pic.png");
        fs::write(&path, b"abcd").unwrap();
        let s0 = FileStamp::of_path(&path).unwrap();

        fs::write(&path, b"abcdef").unwrap();
        let s1 = FileStamp::of_path(&path).unwrap();
        assert_ne!(s0, s1);

        let t1 = UNIX_EPOCH + Duration::new(1_700_000_000, 10_000_000);
        let t2 = UNIX_EPOCH + Duration::new(1_700_000_000, 20_000_000);
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(t1)
            .unwrap();
        let s_t1 = FileStamp::of_path(&path).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(t2)
            .unwrap();
        let s_t2 = FileStamp::of_path(&path).unwrap();
        assert_ne!(s_t1, s_t2);

        let tmp = dir.join("pic.png.tmp");
        fs::write(&tmp, b"123456").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&tmp)
            .unwrap()
            .set_modified(t2)
            .unwrap();
        fs::rename(&tmp, &path).unwrap();
        let s_renamed = FileStamp::of_path(&path).unwrap();
        #[cfg(unix)]
        assert_ne!(s_renamed, s_t2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn loader_record_and_cache_replaces_stale_file_stamp() {
        let loader = Loader {
            context: Mutex::default(),
            dispatcher: Weak::new(),
            cache: MemoryCache::new(&Budget::new(1024 * 1024)),
            pending: Mutex::default(),
            pending_files: Mutex::default(),
            stamps: Mutex::default(),
            file_seq: AtomicU64::new(0),
        };
        let path = PathBuf::from("/tmp/overwritten.png");
        let path_key = file_cache_key(&path);
        let stamp_old = FileStamp {
            len: 100,
            ino: 10,
            mtime_sec: 1_700_000_000,
            mtime_nsec: 1,
        };
        let stamp_new = FileStamp {
            len: 100,
            ino: 11,
            mtime_sec: 1_700_000_000,
            mtime_nsec: 1,
        };

        let seq1 = loader.next_file_seq();
        let first =
            loader.record_and_cache(&path, stamp_old, seq1, true, dummy_decoded(1, 10, 10), 64);
        assert_eq!(first.width, 10);
        assert_eq!(first.file_stamp(), Some(stamp_old));
        let stamped_old = loader.stamps.lock().unwrap().get(&path).unwrap();
        assert_eq!(stamped_old.0, stamp_old);
        assert!(
            loader
                .cache
                .contains(&(path_key.clone(), Some(stamped_old), true))
        );

        let seq2 = loader.next_file_seq();
        let second =
            loader.record_and_cache(&path, stamp_new, seq2, true, dummy_decoded(2, 20, 20), 64);
        assert_eq!(second.width, 20);
        let stamped_new = loader.stamps.lock().unwrap().get(&path).unwrap();
        assert_eq!(stamped_new.0, stamp_new);
        assert_ne!(stamped_new.1, stamped_old.1);
        assert!(
            !loader
                .cache
                .contains(&(path_key.clone(), Some(stamped_old), true))
        );
        assert!(
            loader
                .cache
                .contains(&(path_key.clone(), Some(stamped_new), true))
        );

        // Late completion from an older sequence cannot overwrite the newer stamp.
        let stale =
            loader.record_and_cache(&path, stamp_old, seq1, true, dummy_decoded(3, 30, 30), 64);
        assert_eq!(stale.width, 30);
        assert!(
            !loader
                .cache
                .contains(&(path_key.clone(), Some(stamped_old), true))
        );
        assert!(
            loader
                .cache
                .contains(&(path_key.clone(), Some(stamped_new), true))
        );
        assert_eq!(loader.stamps.lock().unwrap().get(&path), Some(stamped_new));

        // Oversized replacement retires the stale cached entry immediately.
        let seq3 = loader.next_file_seq();
        loader.forget_and_retire(&path, seq3);
        assert!(!loader.cache.contains(&(path_key, Some(stamped_new), true)));
        assert_eq!(loader.stamps.lock().unwrap().get(&path), None);
    }

    #[test]
    fn oversized_replacement_retires_stale_cached_entry() {
        let dir = test_dir("oversized");
        let path = dir.join("big.png");
        fs::write(&path, b"tiny").unwrap();
        let initial_stamp = FileStamp::of_path(&path).unwrap();
        let loader = Arc::new(Loader {
            context: Mutex::default(),
            dispatcher: Weak::new(),
            cache: MemoryCache::new(&Budget::new(1024 * 1024)),
            pending: Mutex::default(),
            pending_files: Mutex::default(),
            stamps: Mutex::default(),
            file_seq: AtomicU64::new(0),
        });
        let seq1 = loader.next_file_seq();
        let _held =
            loader.record_and_cache(&path, initial_stamp, seq1, true, dummy_decoded(1, 8, 8), 64);
        let path_key = file_cache_key(&path);
        let stamped_initial = loader.stamps.lock().unwrap().get(&path).unwrap();
        assert!(
            loader
                .cache
                .contains(&(path_key.clone(), Some(stamped_initial), true))
        );

        // Overwrite with a >16 MiB file (sparse truncate avoids writing 16 MiB to disk).
        let file = fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len((MAX_DATA as u64) + 1).unwrap();
        drop(file);

        let cancel = Arc::new(AtomicBool::new(false));
        loader
            .spawn_file_load(
                path.clone(),
                true,
                Context::default(),
                Some(initial_stamp),
                vec![FileWaiter {
                    target: Target::Info(1),
                    cancelled: cancel,
                    refresh: true,
                    recheck_remaining: 0,
                }],
            )
            .unwrap();

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while loader.stamps.lock().unwrap().get(&path).is_some()
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(loader.stamps.lock().unwrap().get(&path), None);
        assert!(
            !loader
                .cache
                .contains(&(path_key, Some(stamped_initial), true))
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
