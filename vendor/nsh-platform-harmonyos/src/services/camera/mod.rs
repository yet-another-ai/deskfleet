//! System camera bridge on HarmonyOS (`nsh-extra` feature `camera`).
//!
//! Hardware presence is queried via `ohos_camera_binding::supported_cameras()`,
//! while capture delegates to `@ohos.multimedia.cameraPicker` and native image
//! preparation runs off the UI and engine threads via
//! [`crate::extensions::prepare_image_owned`].

#[cfg(feature = "camera")]
mod core;

pub(crate) fn on_session_created() {
    #[cfg(feature = "camera")]
    extra::register_once();
}

pub(crate) fn on_session_closed(host_session_id: u32) {
    #[cfg(feature = "camera")]
    extra::on_session_closed(host_session_id);
    #[cfg(not(feature = "camera"))]
    let _ = host_session_id;
}

pub(crate) fn handle_event(
    key: u32,
    phase: &str,
    file: Option<crate::services::system::PickedHandle>,
    error: Option<String>,
) {
    #[cfg(feature = "camera")]
    extra::handle_event(key, phase, file, error);
    #[cfg(not(feature = "camera"))]
    let _ = (key, phase, file, error);
}

#[cfg(feature = "camera")]
mod extra {
    use std::sync::{Arc, LazyLock, Mutex, Once, Weak};

    use nsh_core::picker::{PickRequest, PickedFile};
    use nsh_extra::camera::{CameraBackend, PhotoError, PhotoFuture, PhotoRequest, set_backend};

    use super::core::{
        CameraOutcome, CameraReceiver, CameraRegistry, CameraWireEvent, CaptureLock,
        MAX_CAMERA_IMAGE_BYTES, PhotoReadError, Taking, TempOutputFile, photo_name,
        read_photo_file,
    };
    use crate::{
        app::session::{self, HostCommand, Services},
        services::system::PickedHandle,
    };

    /// Owned resources for an active camera capture.
    ///
    /// Field order ensures `temp_file` is deleted before `_taking` releases
    /// [`CAPTURE_LOCK`].
    struct CaptureResources {
        temp_file: TempOutputFile,
        _taking: Taking<'static>,
    }

    static REGISTER: Once = Once::new();
    static CLEAR_STALE: Once = Once::new();
    static CAPTURE_LOCK: CaptureLock = CaptureLock::new();
    static REGISTRY: LazyLock<Mutex<CameraRegistry<PickedHandle, CaptureResources>>> =
        LazyLock::new(Mutex::default);

    struct CancelOnDrop {
        key: u32,
        host: Weak<Services>,
        armed: bool,
    }

    impl CancelOnDrop {
        fn new(key: u32, host: Weak<Services>) -> Self {
            Self {
                key,
                host,
                armed: true,
            }
        }

        fn disarm(&mut self) {
            self.armed = false;
        }
    }

    impl Drop for CancelOnDrop {
        fn drop(&mut self) {
            if !self.armed {
                return;
            }
            let (still_active, detached_sender) = REGISTRY
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .mark_cancelled(self.key);
            // Drop detached sender outside REGISTRY lock.
            drop(detached_sender);
            if !still_active {
                return;
            }
            let dispatched = self.host.upgrade().is_some_and(|host| {
                host.send_host_command(HostCommand {
                    kind: "camera-cancel".into(),
                    open_id: Some(self.key),
                    ..Default::default()
                })
                .is_ok()
            });
            if !dispatched {
                // Host session is already gone so ArkTS will never acknowledge the
                // cancellation; release temp file and CaptureLock immediately.
                let orphan = REGISTRY
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take(self.key);
                drop(orphan);
            }
        }
    }

    fn prepare_captured_photo(
        handle: Option<PickedHandle>,
        temp_file: &TempOutputFile,
        name: &str,
        pick: &PickRequest,
    ) -> Result<Option<PickedFile>, PhotoError> {
        let read = match handle {
            Some(picked) => read_photo_file(picked.into_file(), MAX_CAMERA_IMAGE_BYTES),
            None => std::fs::File::open(temp_file.path())
                .map_err(PhotoReadError::Io)
                .and_then(|file| read_photo_file(file, MAX_CAMERA_IMAGE_BYTES)),
        };
        let (bytes, modified) = match read {
            Ok(data) => data,
            Err(PhotoReadError::Empty) => {
                return Err(PhotoError::failed("the camera app wrote no photo"));
            }
            Err(PhotoReadError::TooLarge) => {
                return Err(PhotoError::failed(
                    "the camera photo exceeds the maximum supported size",
                ));
            }
            Err(PhotoReadError::Io(err)) => {
                return Err(PhotoError::failed(format!("cannot read the photo: {err}")));
            }
        };
        match crate::extensions::prepare_image_owned(bytes, name, pick) {
            Some(mut photo) if !photo.data.is_empty() => {
                photo.last_modified = modified;
                Ok(Some(photo))
            }
            _ => Err(PhotoError::failed("the camera app wrote no photo")),
        }
    }

    struct HarmonyCameraBackend;

    impl CameraBackend for HarmonyCameraBackend {
        fn available(&self) -> bool {
            session::any_active_session(false).is_ok_and(|host| host.is_camera_picker_available())
                && ohos_camera_binding::supported_cameras().is_ok_and(|cameras| !cameras.is_empty())
        }

        fn take_photo(&self, request: PhotoRequest) -> PhotoFuture {
            let Some(taking) = CAPTURE_LOCK.begin() else {
                return Box::pin(std::future::ready(Err(PhotoError::failed(
                    "the camera is already showing for another photo",
                ))));
            };
            if !self.available() {
                drop(taking);
                return Box::pin(std::future::ready(Err(PhotoError::unavailable(
                    "there is no camera to take a photo with here",
                ))));
            }
            let host = match session::any_active_session(true) {
                Ok(host) => host,
                Err(_) => {
                    drop(taking);
                    return Box::pin(std::future::ready(Err(PhotoError::failed(
                        "no foreground HarmonyOS window is active",
                    ))));
                }
            };
            let key = REGISTRY
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .allocate_key();
            CLEAR_STALE.call_once(|| TempOutputFile::clear_stale(host.raw_cache_dir()));
            let temp_file = match TempOutputFile::create(host.raw_cache_dir(), key) {
                Ok(file) => file,
                Err(err) => {
                    drop(taking);
                    return Box::pin(std::future::ready(Err(PhotoError::failed(format!(
                        "cannot create temporary photo file: {err}"
                    )))));
                }
            };
            let temp_path = temp_file.path_string();
            let resources = CaptureResources {
                temp_file,
                _taking: taking,
            };
            let receiver = REGISTRY.lock().unwrap_or_else(|e| e.into_inner()).insert(
                key,
                host.session_id(),
                resources,
            );
            if let Err(err) = host.send_host_command(HostCommand {
                kind: "camera-take-photo".into(),
                open_id: Some(key),
                text: Some(temp_path),
                ..Default::default()
            }) {
                let failed = REGISTRY.lock().unwrap_or_else(|e| e.into_inner()).take(key);
                drop(failed);
                return Box::pin(std::future::ready(Err(PhotoError::failed(format!(
                    "the camera picker cannot be started: {err}"
                )))));
            }
            let mut cancel_guard = CancelOnDrop::new(key, Arc::downgrade(&host));

            Box::pin(async move {
                let outcome = receiver.await;
                cancel_guard.disarm();
                match outcome {
                    CameraOutcome::Captured {
                        file: handle,
                        resources,
                    } => {
                        let pick = request.pick_request();
                        let name = photo_name();
                        let (prep_tx, prep_rx) = CameraReceiver::channel(|| {
                            Err(PhotoError::failed(
                                "the photo preparation worker stopped unexpectedly",
                            ))
                        });
                        let spawn = std::thread::Builder::new()
                            .name("nsh-camera-prep".into())
                            .spawn(move || {
                                let result = prepare_captured_photo(
                                    handle,
                                    &resources.temp_file,
                                    &name,
                                    &pick,
                                );
                                // Delete the temporary capture file and release the
                                // single-capture lock before waking the caller.
                                drop(resources);
                                prep_tx.send(result);
                            });
                        if let Err(err) = spawn {
                            return Err(PhotoError::failed(format!(
                                "cannot prepare the photo: {err}"
                            )));
                        }
                        prep_rx.await
                    }
                    CameraOutcome::Cancelled => Ok(None),
                    CameraOutcome::Denied => Err(PhotoError::denied(
                        "the user does not let the app use the camera",
                    )),
                    CameraOutcome::Unavailable => Err(PhotoError::unavailable(
                        "there is no camera to take a photo with here",
                    )),
                    CameraOutcome::Failed(message) => Err(PhotoError::failed(message)),
                }
            })
        }
    }

    pub(super) fn register_once() {
        REGISTER.call_once(|| {
            set_backend(Some(Arc::new(HarmonyCameraBackend)));
        });
    }

    pub(super) fn on_session_closed(host_session_id: u32) {
        let entries = REGISTRY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain_host_session(host_session_id);
        for entry in entries {
            entry.close_session();
        }
    }

    pub(super) fn handle_event(
        key: u32,
        phase: &str,
        file: Option<PickedHandle>,
        error: Option<String>,
    ) {
        let Some(event) = CameraWireEvent::from_parts(phase, file, error) else {
            return;
        };
        let entry = REGISTRY.lock().unwrap_or_else(|e| e.into_inner()).take(key);
        if let Some(entry) = entry {
            entry.deliver(event);
        }
    }
}
