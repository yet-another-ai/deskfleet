//! Photo library bridge on HarmonyOS (`nsh-extra` feature `photos`).
//!
//! Uses OpenHarmony's `@ohos.file.photoAccessHelper` (`@kit.MediaLibraryKit`),
//! `OH_AT_CheckSelfPermission` (`ohos-ability-access-control-binding`),
//! `@ohos.abilityAccessCtrl`, and `crate::extensions::prepare_image_owned` /
//! `prepare_jpeg_owned` (`ohos-image-native-binding`), with zero `@hms.*`
//! dependencies.
//!
//! Apps that do not declare `ohos.permission.READ_IMAGEVIDEO` in `nsh.json`
//! `"harmonyos.permissions"` observe `Access::Unavailable` cleanly without
//! failing HAP installation on HarmonyOS NEXT ACL checks.

#[cfg(feature = "photos")]
mod core;

use std::sync::Arc;

use crate::app::session::Services;

/// Wire photo asset returned by `NativePhotos.ets` (`nshPhotosRecentResult`).
#[napi_derive_ohos::napi(object)]
#[derive(Clone, Debug, Default)]
pub(crate) struct PhotosAssetItem {
    pub id: String,
    pub width: i32,
    pub height: i32,
    pub orientation: i32,
}

/// Wire thumbnail / photo payload returned by `NativePhotos.ets` (`nshPhotosReadResult`).
#[napi_derive_ohos::napi(object)]
#[derive(Default)]
pub(crate) struct PhotosReadReply {
    pub bytes: Option<napi_ohos::bindgen_prelude::Uint8Array>,
    pub fd: Option<i32>,
    pub name: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub error_code: Option<i32>,
    pub error_kind: Option<String>,
    pub error_message: Option<String>,
}

pub(crate) fn on_session_created(host: &Arc<Services>, photos_available: bool, photos_asked: bool) {
    #[cfg(feature = "photos")]
    extra::on_session_created(host, photos_available, photos_asked);
    #[cfg(not(feature = "photos"))]
    let _ = (host, photos_available, photos_asked);
}

pub(crate) fn on_session_closed(host_session_id: u32) {
    #[cfg(feature = "photos")]
    extra::on_session_closed(host_session_id);
    #[cfg(not(feature = "photos"))]
    let _ = host_session_id;
}

pub(crate) fn handle_access_result(
    session_id: u32,
    request_id: u32,
    granted: bool,
    asked: bool,
    observing: Option<bool>,
) {
    #[cfg(feature = "photos")]
    extra::handle_access_result(session_id, request_id, granted, asked, observing);
    #[cfg(not(feature = "photos"))]
    let _ = (session_id, request_id, granted, asked, observing);
}

pub(crate) fn handle_recent_result(
    session_id: u32,
    request_id: u32,
    assets: Option<Vec<PhotosAssetItem>>,
    error_code: Option<i32>,
    error_kind: Option<String>,
    error_message: Option<String>,
) {
    #[cfg(feature = "photos")]
    extra::handle_recent_result(
        session_id,
        request_id,
        assets,
        error_code,
        error_kind,
        error_message,
    );
    #[cfg(not(feature = "photos"))]
    let _ = (
        session_id,
        request_id,
        assets,
        error_code,
        error_kind,
        error_message,
    );
}

pub(crate) fn handle_read_result(session_id: u32, request_id: u32, reply: PhotosReadReply) {
    #[cfg(feature = "photos")]
    extra::handle_read_result(session_id, request_id, reply);
    #[cfg(not(feature = "photos"))]
    let _ = (session_id, request_id, reply);
}

pub(crate) fn handle_sync_state(session_id: u32, asked: Option<bool>, observing: Option<bool>) {
    #[cfg(feature = "photos")]
    extra::handle_sync_state(session_id, asked, observing);
    #[cfg(not(feature = "photos"))]
    let _ = (session_id, asked, observing);
}

pub(crate) fn handle_change_event() {
    #[cfg(feature = "photos")]
    extra::handle_change_event();
}

#[cfg(feature = "photos")]
mod extra {
    use std::sync::{
        Arc, LazyLock, Mutex, Once, Weak,
        atomic::{AtomicBool, Ordering},
    };

    use nsh_core::{
        ImageData,
        geometry::{DevicePixels, Size},
        picker::{PickRequest, PickedFile, file_name, sniff},
    };
    use nsh_extra::photos::{
        Access, AccessFuture, Asset, MAX_RECENT, PhotoRequest, PhotosBackend, PhotosError,
        PhotosFuture, notify_change, set_backend,
    };

    use super::{
        PhotosAssetItem, PhotosReadReply,
        core::{
            CancellableFuture, OnceFuture, OnceSender, PhotosAccessState, PhotosErrorKind,
            PhotosRegistry, RawAsset, normalize_asset, resolve_access_state,
            thumbnail_within_bounds,
        },
    };
    use crate::{
        app::session::{self, HostCommand, Services},
        services::system::{PickedDescriptor, PickedHandle},
    };

    const READ_IMAGEVIDEO: &str = "ohos.permission.READ_IMAGEVIDEO";
    const MAX_PHOTO_BYTES: u64 = 64 << 20;

    static REGISTER: Once = Once::new();
    static PHOTOS_ASKED: AtomicBool = AtomicBool::new(false);
    static REGISTRY: LazyLock<Mutex<PhotosRegistry<PendingRequest>>> =
        LazyLock::new(Mutex::default);

    enum PendingRequest {
        Access {
            host: Weak<Services>,
            sender: OnceSender<Access>,
        },
        Recent(OnceSender<Result<Vec<Asset>, PhotosError>>),
        Thumbnail {
            request: PhotoRequest,
            cancelled: Arc<AtomicBool>,
            sender: OnceSender<Result<PickedFile, PhotosError>>,
        },
        Load {
            request: PhotoRequest,
            cancelled: Arc<AtomicBool>,
            sender: OnceSender<Result<PickedFile, PhotosError>>,
        },
    }

    impl PendingRequest {
        fn mark_cancelled(&self) {
            match self {
                Self::Thumbnail { cancelled, .. } | Self::Load { cancelled, .. } => {
                    cancelled.store(true, Ordering::Release);
                }
                Self::Access { .. } | Self::Recent(_) => {}
            }
        }
    }

    fn to_photos_error(err: PhotosErrorKind) -> PhotosError {
        match err {
            PhotosErrorKind::Denied(msg) => PhotosError::denied(msg),
            PhotosErrorKind::NotFound(msg) => PhotosError::not_found(msg),
            PhotosErrorKind::Unavailable(msg) => PhotosError::unavailable(msg),
            PhotosErrorKind::Failed(msg) => PhotosError::failed(msg),
        }
    }

    fn check_permission() -> bool {
        ohos_ability_access_control_binding::check_self_permission(READ_IMAGEVIDEO)
    }

    fn ensure_observing(host: &Services) {
        let session_id = host.session_id();
        let should_send = {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            reg.claim_observer(session_id)
        };
        if should_send
            && host
                .send_host_command(HostCommand {
                    kind: "photos-observe".into(),
                    ..Default::default()
                })
                .is_err()
        {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            reg.release_observer(session_id);
        }
    }

    fn current_access() -> Access {
        let Ok(host) = session::any_active_session(false) else {
            return Access::Unavailable;
        };
        let available = host.is_photos_available();
        let granted = available && check_permission();
        if granted {
            ensure_observing(&host);
        }
        let asked = PHOTOS_ASKED.load(Ordering::Acquire);
        match resolve_access_state(available, granted, asked) {
            PhotosAccessState::Full => Access::Full,
            PhotosAccessState::NotDetermined => Access::NotDetermined,
            PhotosAccessState::Denied => Access::Denied,
            PhotosAccessState::Unavailable => Access::Unavailable,
        }
    }

    fn cancel_request(request_id: u32) {
        // Release `REGISTRY` lock BEFORE dropping the removed entry so any waker
        // woken on `OnceSender::drop` can re-enter `Photos::access()` safely.
        let removed = {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            reg.take(request_id)
        };
        if let Some(entry) = removed {
            entry.mark_cancelled();
            drop(entry);
        }
    }

    fn cancel_read_request(request_id: u32, cancelled: &AtomicBool, host: &Weak<Services>) {
        cancelled.store(true, Ordering::Release);
        cancel_request(request_id);
        if let Some(host) = host.upgrade() {
            let _ = host.send_host_command(HostCommand {
                kind: "photos-cancel".into(),
                open_id: Some(request_id),
                ..Default::default()
            });
        }
    }

    fn active_photos_session() -> Result<Arc<Services>, PhotosError> {
        let host = session::any_active_session(false)
            .map_err(|_| PhotosError::unavailable("there is no photo library to read here"))?;
        if !host.is_photos_available() {
            return Err(PhotosError::unavailable(
                "there is no photo library to read here",
            ));
        }
        Ok(host)
    }

    fn read_and_prepare_handle(
        handle: PickedHandle,
        pick_request: &PickRequest,
        force_jpeg: bool,
        cancelled: &AtomicBool,
    ) -> Option<Result<PickedFile, PhotosError>> {
        use std::{fs::File, io::Read as _};
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        let (fd, name) = handle.into_parts();
        let file = File::from(fd);
        let metadata = file.metadata().ok();
        if metadata
            .as_ref()
            .is_some_and(|m| m.is_file() && m.len() > MAX_PHOTO_BYTES)
        {
            return Some(Err(PhotosError::failed("the photo is too large to read")));
        }
        let modified = metadata.and_then(|m| m.modified().ok());
        let mut bytes = Vec::new();
        if let Err(err) = file.take(MAX_PHOTO_BYTES + 1).read_to_end(&mut bytes) {
            return Some(Err(PhotosError::failed(format!(
                "the photo cannot be read: {err}"
            ))));
        }
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        if bytes.is_empty() {
            return Some(Err(PhotosError::failed("the photo is empty")));
        }
        if bytes.len() as u64 > MAX_PHOTO_BYTES {
            return Some(Err(PhotosError::failed("the photo is too large to read")));
        }
        let prepared = if force_jpeg {
            crate::extensions::prepare_jpeg_owned(bytes, &name, pick_request)
        } else {
            crate::extensions::prepare_image_owned(bytes, &name, pick_request)
        };
        let Some(mut picked) = prepared else {
            return Some(Err(PhotosError::failed("the photo cannot be decoded")));
        };
        picked.last_modified = modified;
        Some(Ok(picked))
    }

    fn prepare_handle_on_worker(
        handle: PickedHandle,
        pick_request: PickRequest,
        force_jpeg: bool,
        cancelled: Arc<AtomicBool>,
        sender: OnceSender<Result<PickedFile, PhotosError>>,
    ) {
        if cancelled.load(Ordering::Acquire) {
            return;
        }
        let Ok(pool) = crate::services::executor::Executor::photos() else {
            sender.send(Err(PhotosError::failed("photo worker unavailable")));
            return;
        };
        if let Err(err) = pool.submit(move || {
            if let Some(result) =
                read_and_prepare_handle(handle, &pick_request, force_jpeg, &cancelled)
            {
                sender.send(result);
            }
        }) {
            log::warn!("OHOS photos worker rejected job: {err}");
        }
    }

    fn prepare_thumbnail_bytes(
        bytes: Vec<u8>,
        name: String,
        width: Option<i32>,
        height: Option<i32>,
        request: PhotoRequest,
        cancelled: Arc<AtomicBool>,
        sender: OnceSender<Result<PickedFile, PhotosError>>,
    ) {
        if cancelled.load(Ordering::Acquire) {
            return;
        }
        if bytes.is_empty() {
            sender.send(Err(PhotosError::failed("the thumbnail is empty")));
            return;
        }
        let jpeg_name = file_name(&name, "image/jpeg");
        let max_dim = request.max_dimension.map_or(256, |m| m.0.max(1));
        if let Some((w, h)) = thumbnail_within_bounds(width, height, max_dim)
            && sniff(&bytes) == Some("image/jpeg")
        {
            let mut picked = PickedFile::new(jpeg_name, "image/jpeg", ImageData::from(bytes));
            picked.size = Size::new(DevicePixels(w), DevicePixels(h));
            sender.send(Ok(picked));
            return;
        }
        let pick_request = request.pick_request();
        let Ok(pool) = crate::services::executor::Executor::photos() else {
            sender.send(Err(PhotosError::failed("photo worker unavailable")));
            return;
        };
        if let Err(err) = pool.submit(move || {
            if cancelled.load(Ordering::Acquire) {
                return;
            }
            let result = crate::extensions::prepare_jpeg_owned(bytes, &jpeg_name, &pick_request)
                .ok_or_else(|| PhotosError::failed("the thumbnail cannot be decoded"));
            sender.send(result);
        }) {
            log::warn!("OHOS photos thumbnail worker rejected job: {err}");
        }
    }

    struct HarmonyPhotosBackend;

    impl PhotosBackend for HarmonyPhotosBackend {
        fn access(&self) -> Access {
            current_access()
        }

        fn request_access(&self) -> AccessFuture {
            let now = current_access();
            if now != Access::NotDetermined {
                return Box::pin(std::future::ready(now));
            }
            let Ok(host) = session::any_active_session(true) else {
                return Box::pin(std::future::ready(current_access()));
            };
            if !host.is_photos_available() {
                return Box::pin(std::future::ready(Access::Unavailable));
            }
            let (sender, future) = OnceFuture::channel(current_access);
            let Some(request_id) = ({
                let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
                reg.insert(
                    host.session_id(),
                    PendingRequest::Access {
                        host: Arc::downgrade(&host),
                        sender,
                    },
                )
            }) else {
                return Box::pin(std::future::ready(current_access()));
            };
            if host
                .send_host_command(HostCommand {
                    kind: "photos-request-access".into(),
                    open_id: Some(request_id),
                    ..Default::default()
                })
                .is_err()
            {
                cancel_request(request_id);
                return Box::pin(std::future::ready(current_access()));
            }
            Box::pin(CancellableFuture::new(future, move || {
                cancel_request(request_id);
            }))
        }

        fn recent(&self, limit: u32) -> PhotosFuture<Vec<Asset>> {
            let limit = limit.min(MAX_RECENT);
            if limit == 0 {
                return Box::pin(std::future::ready(Ok(Vec::new())));
            }
            let host = match active_photos_session() {
                Ok(host) => host,
                Err(err) => return Box::pin(std::future::ready(Err(err))),
            };
            let (sender, future) =
                OnceFuture::channel(|| Err(PhotosError::failed("the photo library request ended")));
            let Some(request_id) = ({
                let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
                reg.insert(host.session_id(), PendingRequest::Recent(sender))
            }) else {
                return Box::pin(std::future::ready(Err(PhotosError::failed(
                    "photo library request queue exhausted",
                ))));
            };
            if let Err(err) = host.send_host_command(HostCommand {
                kind: "photos-recent".into(),
                open_id: Some(request_id),
                limit: Some(limit),
                ..Default::default()
            }) {
                cancel_request(request_id);
                return Box::pin(std::future::ready(Err(PhotosError::failed(
                    err.to_string(),
                ))));
            }
            let cancel_host = Arc::downgrade(&host);
            Box::pin(CancellableFuture::new(future, move || {
                cancel_request(request_id);
                if let Some(host) = cancel_host.upgrade() {
                    let _ = host.send_host_command(HostCommand {
                        kind: "photos-cancel".into(),
                        open_id: Some(request_id),
                        ..Default::default()
                    });
                }
            }))
        }

        fn thumbnail(&self, id: String, request: PhotoRequest) -> PhotosFuture<PickedFile> {
            let host = match active_photos_session() {
                Ok(host) => host,
                Err(err) => return Box::pin(std::future::ready(Err(err))),
            };
            let max_dim = request.max_dimension.map_or(256, |m| m.0.clamp(1, 2048)) as u32;
            let (sender, future) =
                OnceFuture::channel(|| Err(PhotosError::failed("the photo cannot be read")));
            let cancelled = Arc::new(AtomicBool::new(false));
            let Some(request_id) = ({
                let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
                reg.insert(
                    host.session_id(),
                    PendingRequest::Thumbnail {
                        request,
                        cancelled: cancelled.clone(),
                        sender,
                    },
                )
            }) else {
                return Box::pin(std::future::ready(Err(PhotosError::failed(
                    "photo library request queue exhausted",
                ))));
            };
            if let Err(err) = host.send_host_command(HostCommand {
                kind: "photos-thumbnail".into(),
                open_id: Some(request_id),
                text: Some(id),
                limit: Some(max_dim),
                ..Default::default()
            }) {
                cancel_request(request_id);
                return Box::pin(std::future::ready(Err(PhotosError::failed(
                    err.to_string(),
                ))));
            }
            let cancel_host = Arc::downgrade(&host);
            Box::pin(CancellableFuture::new(future, move || {
                cancel_read_request(request_id, &cancelled, &cancel_host);
            }))
        }

        fn load(&self, id: String, request: PhotoRequest) -> PhotosFuture<PickedFile> {
            let host = match active_photos_session() {
                Ok(host) => host,
                Err(err) => return Box::pin(std::future::ready(Err(err))),
            };
            let (sender, future) =
                OnceFuture::channel(|| Err(PhotosError::failed("the photo cannot be read")));
            let cancelled = Arc::new(AtomicBool::new(false));
            let Some(request_id) = ({
                let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
                reg.insert(
                    host.session_id(),
                    PendingRequest::Load {
                        request,
                        cancelled: cancelled.clone(),
                        sender,
                    },
                )
            }) else {
                return Box::pin(std::future::ready(Err(PhotosError::failed(
                    "photo library request queue exhausted",
                ))));
            };
            if let Err(err) = host.send_host_command(HostCommand {
                kind: "photos-load".into(),
                open_id: Some(request_id),
                text: Some(id),
                ..Default::default()
            }) {
                cancel_request(request_id);
                return Box::pin(std::future::ready(Err(PhotosError::failed(
                    err.to_string(),
                ))));
            }
            let cancel_host = Arc::downgrade(&host);
            Box::pin(CancellableFuture::new(future, move || {
                cancel_read_request(request_id, &cancelled, &cancel_host);
            }))
        }
    }

    pub(super) fn on_session_created(
        host: &Arc<Services>,
        photos_available: bool,
        photos_asked: bool,
    ) {
        if photos_available {
            PHOTOS_ASKED.store(photos_asked, Ordering::Release);
        }
        REGISTER.call_once(|| {
            set_backend(Some(Arc::new(HarmonyPhotosBackend)));
        });
        if photos_available && check_permission() {
            ensure_observing(host);
        }
    }

    pub(super) fn on_session_closed(host_session_id: u32) {
        let (drained, was_observing) = {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            reg.close_host_session(host_session_id)
        };
        for entry in &drained {
            entry.mark_cancelled();
        }
        drop(drained);
        if was_observing
            && let Ok(other) = session::any_active_session(false)
            && other.is_photos_available()
            && check_permission()
        {
            ensure_observing(&other);
        }
    }

    pub(super) fn handle_access_result(
        session_id: u32,
        request_id: u32,
        _granted: bool,
        asked: bool,
        observing: Option<bool>,
    ) {
        if asked {
            PHOTOS_ASKED.store(true, Ordering::Release);
        }
        let pending = {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            if observing == Some(true) {
                reg.set_observer(session_id);
            } else if observing == Some(false) {
                reg.release_observer(session_id);
            }
            reg.take_matching(session_id, request_id, |entry| {
                matches!(entry, PendingRequest::Access { .. })
            })
        };
        let Some(PendingRequest::Access { host, sender }) = pending else {
            return;
        };
        let outcome = if check_permission() {
            if observing != Some(false)
                && let Some(host) = host.upgrade()
            {
                ensure_observing(&host);
            }
            Access::Full
        } else if asked || PHOTOS_ASKED.load(Ordering::Acquire) {
            Access::Denied
        } else {
            current_access()
        };
        sender.send(outcome);
    }

    pub(super) fn handle_recent_result(
        session_id: u32,
        request_id: u32,
        assets: Option<Vec<PhotosAssetItem>>,
        error_code: Option<i32>,
        error_kind: Option<String>,
        error_message: Option<String>,
    ) {
        let pending = {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            reg.take_matching(session_id, request_id, |entry| {
                matches!(entry, PendingRequest::Recent(_))
            })
        };
        let Some(PendingRequest::Recent(sender)) = pending else {
            return;
        };
        if error_code.is_some() || error_kind.is_some() || error_message.is_some() {
            let mapped = PhotosErrorKind::from_wire(
                error_code,
                error_kind.as_deref(),
                error_message.as_deref(),
                "cannot read the photo library",
            );
            sender.send(Err(to_photos_error(mapped)));
            return;
        }
        let out = assets
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                normalize_asset(RawAsset {
                    id: item.id,
                    width: item.width,
                    height: item.height,
                    orientation: item.orientation,
                })
                .map(|(id, size)| Asset::new(id, size))
            })
            .collect();
        sender.send(Ok(out));
    }

    pub(super) fn handle_read_result(session_id: u32, request_id: u32, reply: PhotosReadReply) {
        let pending = {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            reg.take_matching(session_id, request_id, |entry| {
                matches!(
                    entry,
                    PendingRequest::Thumbnail { .. } | PendingRequest::Load { .. }
                )
            })
        };
        let Some(pending) = pending else {
            return;
        };
        let has_error = reply.error_code.is_some()
            || reply.error_kind.is_some()
            || reply.error_message.is_some();
        match pending {
            PendingRequest::Thumbnail {
                request,
                cancelled,
                sender,
            } => {
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                if has_error {
                    let mapped = PhotosErrorKind::from_wire(
                        reply.error_code,
                        reply.error_kind.as_deref(),
                        reply.error_message.as_deref(),
                        "the photo cannot be read",
                    );
                    sender.send(Err(to_photos_error(mapped)));
                    return;
                }
                let name = reply
                    .name
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "thumbnail.jpg".into());
                if let Some(bytes) = reply.bytes {
                    let owned = bytes.to_vec();
                    prepare_thumbnail_bytes(
                        owned,
                        name,
                        reply.width,
                        reply.height,
                        request,
                        cancelled,
                        sender,
                    );
                } else if let Some(fd) = reply.fd {
                    match (PickedDescriptor { fd, name }).retain() {
                        Ok(handle) => {
                            prepare_handle_on_worker(
                                handle,
                                request.pick_request(),
                                true,
                                cancelled,
                                sender,
                            );
                        }
                        Err(err) => {
                            sender.send(Err(PhotosError::failed(format!(
                                "the thumbnail cannot be read: {err}"
                            ))));
                        }
                    }
                } else {
                    sender.send(Err(PhotosError::failed(
                        "the thumbnail returned no image data",
                    )));
                }
            }
            PendingRequest::Load {
                request,
                cancelled,
                sender,
            } => {
                if cancelled.load(Ordering::Acquire) {
                    return;
                }
                if has_error {
                    let mapped = PhotosErrorKind::from_wire(
                        reply.error_code,
                        reply.error_kind.as_deref(),
                        reply.error_message.as_deref(),
                        "the photo cannot be read",
                    );
                    sender.send(Err(to_photos_error(mapped)));
                    return;
                }
                let name = reply
                    .name
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "photo".into());
                if let Some(fd) = reply.fd {
                    match (PickedDescriptor { fd, name }).retain() {
                        Ok(handle) => {
                            prepare_handle_on_worker(
                                handle,
                                request.pick_request(),
                                false,
                                cancelled,
                                sender,
                            );
                        }
                        Err(err) => {
                            sender.send(Err(PhotosError::failed(format!(
                                "the photo cannot be read: {err}"
                            ))));
                        }
                    }
                } else if let Some(bytes) = reply.bytes {
                    let owned = bytes.to_vec();
                    let pick_request = request.pick_request();
                    let Ok(pool) = crate::services::executor::Executor::photos() else {
                        sender.send(Err(PhotosError::failed("photo worker unavailable")));
                        return;
                    };
                    if let Err(err) = pool.submit(move || {
                        if cancelled.load(Ordering::Acquire) {
                            return;
                        }
                        let result =
                            crate::extensions::prepare_image_owned(owned, &name, &pick_request)
                                .ok_or_else(|| PhotosError::failed("the photo cannot be decoded"));
                        sender.send(result);
                    }) {
                        log::warn!("OHOS photos worker rejected job: {err}");
                    }
                } else {
                    sender.send(Err(PhotosError::failed("the photo returned no image data")));
                }
            }
            PendingRequest::Access { .. } | PendingRequest::Recent(_) => {}
        }
    }

    pub(super) fn handle_sync_state(session_id: u32, asked: Option<bool>, observing: Option<bool>) {
        if let Some(asked) = asked {
            PHOTOS_ASKED.store(asked, Ordering::Release);
        }
        if let Some(observing) = observing {
            let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
            if observing {
                reg.set_observer(session_id);
            } else {
                reg.release_observer(session_id);
            }
        }
    }

    pub(super) fn handle_change_event() {
        notify_change();
    }
}
