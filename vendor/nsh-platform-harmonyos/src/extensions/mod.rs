//! Public extension points for HarmonyOS `nshm` crates and app Rust code.
//!
//! Pure protocol, table, and image-planning logic lives in [`core`] so host
//! tests can exercise it without OHOS bindings.

mod core;

pub(crate) use self::core::ExifOrientation;
pub use self::core::{
    AbilityError, AbilityResult, AbilityWantEvent, AbilityWantKind, ExtensionError, Want,
    WantObserverGuard,
};

mod ohos {
    use std::{
        fs::File,
        future::Future,
        io::Read as _,
        panic::{AssertUnwindSafe, catch_unwind},
        path::{Path, PathBuf},
        sync::{Arc, LazyLock, Mutex},
    };

    use napi_ohos::{
        Env, JsValue as _, ValueType,
        bindgen_prelude::{Function, JsObjectValue as _, Object, Unknown},
        module::Module,
    };
    use nsh_core::{
        ImageData,
        geometry::{DevicePixels, Size},
        picker::{PickRequest, PickedFile, file_name, sniff},
    };
    use ohos_image_native_binding::{
        DecodingOptions, ImagePacker, ImageSource, ImageString, PackingOptions, PixelMap,
        types::{ImageSize, PixelFormat},
    };

    use super::core::{
        AbilityError, AbilityResult, AbilityWantEvent, AbilityWantKind, ExifOrientation,
        ExtensionError, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, OnceFuture, OnceSender, PendingTable,
        Want, WantHub, WantObserverGuard, decode_target_dimensions, encode_mime_and_quality,
        parse_jpeg_exif_orientation, resolve_encoding,
    };
    use crate::app::session::{self, HostCommand};

    /// `IMAGE_DYNAMIC_RANGE_SDR` from `<multimedia/image_framework/image/image_source_native.h>`.
    const IMAGE_DYNAMIC_RANGE_SDR: i32 = 1;

    type UiTask = Box<dyn FnOnce(&UiThread<'_>) + Send + 'static>;
    type AbilitySender = OnceSender<Result<AbilityResult, AbilityError>>;

    static UI_TASKS: LazyLock<Mutex<PendingTable<UiTask>>> = LazyLock::new(Mutex::default);
    static ABILITY_REQUESTS: LazyLock<Mutex<PendingTable<AbilitySender>>> =
        LazyLock::new(Mutex::default);
    static WANT_HUB: LazyLock<WantHub> = LazyLock::new(WantHub::new);

    fn take_pending_exception(env: &Env) -> Option<String> {
        let raw_env = env.raw();
        let mut pending = false;
        let check = unsafe { napi_ohos::sys::napi_is_exception_pending(raw_env, &mut pending) };
        if check != napi_ohos::sys::Status::napi_ok || !pending {
            return None;
        }
        let mut exc = std::ptr::null_mut();
        let cleared =
            unsafe { napi_ohos::sys::napi_get_and_clear_last_exception(raw_env, &mut exc) };
        if cleared != napi_ohos::sys::Status::napi_ok || exc.is_null() {
            return Some("pending JS exception".into());
        }
        let mut str_val = std::ptr::null_mut();
        let coerced = unsafe { napi_ohos::sys::napi_coerce_to_string(raw_env, exc, &mut str_val) };
        if coerced == napi_ohos::sys::Status::napi_ok && !str_val.is_null() {
            let mut len = 0usize;
            if unsafe {
                napi_ohos::sys::napi_get_value_string_utf8(
                    raw_env,
                    str_val,
                    std::ptr::null_mut(),
                    0,
                    &mut len,
                )
            } == napi_ohos::sys::Status::napi_ok
                && len > 0
            {
                let mut buf = vec![0u8; len + 1];
                let mut copied = 0usize;
                if unsafe {
                    napi_ohos::sys::napi_get_value_string_utf8(
                        raw_env,
                        str_val,
                        buf.as_mut_ptr().cast(),
                        buf.len(),
                        &mut copied,
                    )
                } == napi_ohos::sys::Status::napi_ok
                {
                    buf.truncate(copied);
                    if let Ok(text) = String::from_utf8(buf) {
                        return Some(text);
                    }
                }
            }
        }
        // Clear any secondary exception that string coercion might have raised.
        let mut secondary = false;
        if unsafe { napi_ohos::sys::napi_is_exception_pending(raw_env, &mut secondary) }
            == napi_ohos::sys::Status::napi_ok
            && secondary
        {
            let mut ignored = std::ptr::null_mut();
            let _ =
                unsafe { napi_ohos::sys::napi_get_and_clear_last_exception(raw_env, &mut ignored) };
        }
        Some("pending JS exception".into())
    }

    pub(crate) fn read_exif_orientation(source: &ImageSource, bytes: &[u8]) -> ExifOrientation {
        if let Ok(mut key) = ImageString::from_str("Orientation")
            && let Ok(prop) = source.get_image_property(&mut key)
            && let Some(raw) = prop.to_string_lossy()
            && let Some(orientation) = ExifOrientation::parse_property(&raw)
        {
            return orientation;
        }
        parse_jpeg_exif_orientation(bytes).unwrap_or(ExifOrientation::Normal)
    }

    pub(crate) fn apply_orientation(
        pixelmap: &mut PixelMap,
        orientation: ExifOrientation,
        raw_width: u32,
        raw_height: u32,
        decoded_width: u32,
        decoded_height: u32,
    ) -> Result<(), ohos_image_native_binding::ImageNativeError> {
        if orientation == ExifOrientation::Normal {
            return Ok(());
        }
        // Guard against any decoder that already applied axis-swapping EXIF orientation.
        if orientation.swaps_axes()
            && raw_width != raw_height
            && (raw_width > raw_height) != (decoded_width > decoded_height)
        {
            return Ok(());
        }
        match orientation {
            ExifOrientation::Normal => Ok(()),
            ExifOrientation::FlipHorizontal => pixelmap.flip(true, false),
            ExifOrientation::Rotate180 => pixelmap.rotate(180.0),
            ExifOrientation::FlipVertical => pixelmap.flip(false, true),
            ExifOrientation::Transpose => {
                pixelmap.flip(true, false)?;
                pixelmap.rotate(270.0)
            }
            ExifOrientation::Rotate90 => pixelmap.rotate(90.0),
            ExifOrientation::Transverse => {
                pixelmap.flip(true, false)?;
                pixelmap.rotate(90.0)
            }
            ExifOrientation::Rotate270 => pixelmap.rotate(270.0),
        }
    }

    /// Access to the active HarmonyOS ArkTS UI thread passed to closures scheduled
    /// with [`run_on_ui_thread`].
    pub struct UiThread<'env> {
        env: &'env Env,
        ui_context: Object<'env>,
        bundle_name: &'env str,
        module_name: &'env str,
    }

    impl<'env> UiThread<'env> {
        /// Returns the ArkTS N-API environment for the UI thread.
        pub fn env(&self) -> &'env Env {
            self.env
        }

        /// Returns the host window's ArkUI `UIContext`.
        pub fn ui_context(&self) -> &Object<'env> {
            &self.ui_context
        }

        /// Returns the `UIAbilityContext` owning this window (`uiContext.getHostContext()`).
        pub fn ability_context(&self) -> napi_ohos::Result<Object<'env>> {
            let getter: Function<'_, (), Unknown<'_>> =
                self.ui_context.get_named_property("getHostContext")?;
            let raw = getter.apply(self.ui_context, ())?;
            if raw.get_type()? != ValueType::Object {
                return Err(napi_ohos::Error::from_reason(
                    "uiContext.getHostContext() did not return an object",
                ));
            }
            raw.coerce_to_object()
        }

        /// Returns the host application's bundle name (e.g. `"com.example.app"`).
        pub fn bundle_name(&self) -> &str {
            self.bundle_name
        }

        /// Returns the host HAP module name (e.g. `"entry"`).
        pub fn module_name(&self) -> &str {
            self.module_name
        }

        /// Returns the `<bundleName>/<moduleName>` module-info string expected by
        /// `napi_load_module_with_info` for packages declared under
        /// `build-profile.json5` `arkOptions.runtimeOnly.packages`.
        pub fn module_info(&self) -> String {
            if self.bundle_name.is_empty() {
                String::new()
            } else {
                format!("{}/{}", self.bundle_name, self.module_name)
            }
        }

        /// Loads an ArkTS system module (`@ohos.*`), ohpm HAR dependency,
        /// or native `.so` module on the UI thread.
        ///
        /// ArkTS `@kit.*` aliases are compile-time only and cannot be resolved
        /// dynamically by N-API; pass the underlying `@ohos.*` module or an ohpm
        /// HAR instead.
        pub fn load_module(&self, specifier: &str) -> napi_ohos::Result<Module> {
            if specifier.is_empty() {
                return Err(napi_ohos::Error::from_reason(
                    "module specifier must not be empty",
                ));
            }
            if specifier.starts_with("@kit.") {
                return Err(napi_ohos::Error::from_reason(format!(
                    "cannot dynamically load ArkTS kit alias {specifier:?} at runtime; \
                     load the underlying `@ohos.*` module or an ohpm HAR instead"
                )));
            }
            if self.bundle_name.is_empty() || specifier.starts_with("@ohos.") {
                self.env.load(specifier)
            } else {
                let info = self.module_info();
                self.env.load_with_info(specifier, info.as_str())
            }
        }
    }

    /// Runs `f` on the ArkTS UI thread of the active host session (preferring the
    /// focused foreground window) and resolves with its return value.
    ///
    /// The returned `Future` dispatches `f` through the ArkTS UI event loop;
    /// `.await` it asynchronously and never block the ArkTS UI thread waiting on
    /// it synchronously.
    pub fn run_on_ui_thread<F, R>(
        f: F,
    ) -> impl Future<Output = Result<R, ExtensionError>> + Send + 'static
    where
        F: FnOnce(&UiThread<'_>) -> napi_ohos::Result<R> + Send + 'static,
        R: Send + 'static,
    {
        let host = match session::any_active_session(false) {
            Ok(host) => host,
            Err(false) => return OnceFuture::ready(Err(ExtensionError::NotStarted)),
            Err(true) => {
                return OnceFuture::ready(Err(ExtensionError::NoSession(
                    "no active OHOS host session".into(),
                )));
            }
        };
        let (sender, future) = OnceFuture::channel(|| {
            Err(ExtensionError::NoSession(
                "OHOS host session closed before UI task ran".into(),
            ))
        });
        let task: UiTask = Box::new(move |ui| {
            let outcome = catch_unwind(AssertUnwindSafe(|| f(ui)));
            let pending_exc = take_pending_exception(ui.env());
            let result = match outcome {
                Ok(Ok(value)) => match pending_exc {
                    Some(exc) => Err(ExtensionError::Failed(exc)),
                    None => Ok(value),
                },
                Ok(Err(err)) => {
                    let message = match pending_exc {
                        Some(exc) if !err.reason.contains(&exc) => format!("{err}: {exc}"),
                        _ => err.to_string(),
                    };
                    Err(ExtensionError::Failed(message))
                }
                Err(payload) => {
                    let msg = payload
                        .downcast_ref::<&str>()
                        .map(|s| (*s).to_owned())
                        .or_else(|| payload.downcast_ref::<String>().cloned())
                        .unwrap_or_else(|| "UI task panicked".to_owned());
                    Err(ExtensionError::Failed(format!("UI task panicked: {msg}")))
                }
            };
            sender.send(result);
        });
        let Some(task_id) = UI_TASKS.lock().unwrap().insert(host.session_id(), task) else {
            return OnceFuture::ready(Err(ExtensionError::Failed(
                "OHOS UI task queue exhausted".into(),
            )));
        };
        if let Err(err) = host.send_host_command(HostCommand {
            kind: "ui-task".into(),
            open_id: Some(task_id),
            ..Default::default()
        }) {
            UI_TASKS.lock().unwrap().take(task_id);
            return OnceFuture::ready(Err(ExtensionError::NoSession(err.to_string())));
        }
        future
    }

    /// Returns the active Ability's sandboxed cache directory (`abilityContext.cacheDir`),
    /// or `None` when no `NshSurface` session is active.
    pub fn cache_dir() -> Option<PathBuf> {
        session::any_active_session(false)
            .ok()
            .map(|h| h.raw_cache_dir().to_path_buf())
            .filter(|p| !p.as_os_str().is_empty())
    }

    /// Returns the active Ability's sandboxed files directory (`abilityContext.filesDir`),
    /// or `None` when no `NshSurface` session is active.
    pub fn files_dir() -> Option<PathBuf> {
        session::any_active_session(false)
            .ok()
            .map(|h| h.raw_files_dir().to_path_buf())
            .filter(|p| !p.as_os_str().is_empty())
    }

    /// Returns the `Want` that launched the host `UIAbility` (`onCreate`), if any.
    pub fn launch_want() -> Option<Want> {
        WANT_HUB.launch_want()
    }

    /// Registers an observer for `UIAbility.onCreate` / `UIAbility.onNewWant` events.
    pub fn on_ability_want(
        observer: impl Fn(&AbilityWantEvent) + Send + Sync + 'static,
    ) -> WantObserverGuard {
        let id = WANT_HUB.subscribe(Arc::new(observer));
        WantObserverGuard::new(move || WANT_HUB.unsubscribe(id))
    }

    /// Starting another HarmonyOS Ability for a result and observing host `Want`s.
    pub mod ability {
        use super::*;

        /// Standard HarmonyOS `AbilityResult.resultCode` for success.
        pub const RESULT_OK: i32 = 0;

        /// Starts `want` from the foreground `UIAbilityContext` via
        /// `startAbilityForResult` and resolves with the returned [`AbilityResult`].
        pub fn start_for_result(
            want: Want,
        ) -> impl Future<Output = Result<AbilityResult, AbilityError>> + Send + 'static {
            let host = match session::any_active_session(true) {
                Ok(host) => host,
                Err(false) => return OnceFuture::ready(Err(AbilityError::NotStarted)),
                Err(true) => {
                    return OnceFuture::ready(Err(AbilityError::NoAbility(
                        "no foreground OHOS Ability is active".into(),
                    )));
                }
            };
            let want_json = match serde_json::to_string(&want) {
                Ok(json) => json,
                Err(err) => {
                    return OnceFuture::ready(Err(AbilityError::Failed {
                        code: None,
                        message: format!("serializing Want: {err}"),
                    }));
                }
            };
            let (sender, future) = OnceFuture::channel(|| {
                Err(AbilityError::NoAbility(
                    "OHOS host session closed before startAbilityForResult completed".into(),
                ))
            });
            let Some(request_id) = ABILITY_REQUESTS
                .lock()
                .unwrap()
                .insert(host.session_id(), sender)
            else {
                return OnceFuture::ready(Err(AbilityError::Failed {
                    code: None,
                    message: "OHOS ability request queue exhausted".into(),
                }));
            };
            if let Err(err) = host.send_host_command(HostCommand {
                kind: "ability-start-for-result".into(),
                open_id: Some(request_id),
                text: Some(want_json),
                ..Default::default()
            }) {
                ABILITY_REQUESTS.lock().unwrap().take(request_id);
                return OnceFuture::ready(Err(AbilityError::NoAbility(err.to_string())));
            }
            future
        }

        /// Returns the `Want` that launched the host `UIAbility` (`onCreate`), if any.
        pub fn launch_want() -> Option<Want> {
            super::launch_want()
        }

        /// Registers an observer for `UIAbility.onCreate` / `UIAbility.onNewWant` events.
        pub fn on_want(
            observer: impl Fn(&AbilityWantEvent) + Send + Sync + 'static,
        ) -> WantObserverGuard {
            super::on_ability_want(observer)
        }
    }

    /// Prepares the image file at `path` as `request` specifies (EXIF upright,
    /// downscaled to `max_dimension`, converted to a compatible format, re-encoded
    /// at `quality` with EXIF/camera metadata stripped), named `name`.
    pub fn prepare_image(path: &Path, name: &str, request: &PickRequest) -> Option<PickedFile> {
        let file = File::open(path).ok()?;
        let metadata = file.metadata().ok();
        if metadata
            .as_ref()
            .is_some_and(|m| m.is_file() && m.len() > MAX_IMAGE_BYTES as u64)
        {
            return None;
        }
        let modified = metadata.and_then(|m| m.modified().ok());
        let mut bytes = Vec::new();
        file.take(MAX_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        let mut prepared = prepare_image_owned(bytes, name, request)?;
        prepared.last_modified = modified;
        Some(prepared)
    }

    /// Prepares encoded image `bytes` as `request` specifies (EXIF upright,
    /// downscaled to `max_dimension`, converted to a compatible format, re-encoded
    /// at `quality` with EXIF/camera metadata stripped), named `name`.
    pub fn prepare_image_bytes(
        bytes: &[u8],
        name: &str,
        request: &PickRequest,
    ) -> Option<PickedFile> {
        prepare_image_cow(std::borrow::Cow::Borrowed(bytes), name, request, false)
    }

    /// Owned-buffer counterpart of [`prepare_image_bytes`], avoiding a copy on
    /// the [`Encoding::Keep`] passthrough path.
    pub(crate) fn prepare_image_owned(
        bytes: Vec<u8>,
        name: &str,
        request: &PickRequest,
    ) -> Option<PickedFile> {
        prepare_image_cow(std::borrow::Cow::Owned(bytes), name, request, false)
    }

    /// Owned-buffer image preparation that always encodes the result as JPEG
    /// (used for `Photos.thumbnail` FD fallbacks on PNG/GIF/WebP assets).
    #[cfg(feature = "photos")]
    pub(crate) fn prepare_jpeg_owned(
        bytes: Vec<u8>,
        name: &str,
        request: &PickRequest,
    ) -> Option<PickedFile> {
        prepare_image_cow(std::borrow::Cow::Owned(bytes), name, request, true)
    }

    fn prepare_image_cow(
        bytes: std::borrow::Cow<'_, [u8]>,
        name: &str,
        request: &PickRequest,
        force_jpeg: bool,
    ) -> Option<PickedFile> {
        if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
            return None;
        }
        let source = ImageSource::create_from_data(&bytes).ok()?;
        let info = source.image_info(0).ok()?;
        let (raw_w, raw_h) = (info.width().ok()?, info.height().ok()?);
        if raw_w == 0 || raw_h == 0 {
            return None;
        }
        let orientation = read_exif_orientation(&source, &bytes);
        let (display_w, display_h) = orientation.display_dimensions(raw_w, raw_h);
        let display_size = Size::new(
            DevicePixels(i32::try_from(display_w).ok()?),
            DevicePixels(i32::try_from(display_h).ok()?),
        );
        let info_mime = info
            .mime_type()
            .ok()
            .and_then(|s| s.to_string_lossy())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let source_mime = sniff(&bytes)
            .or(info_mime.as_deref())
            .or_else(|| nsh_core::picker::mime_for_name(name))
            .unwrap_or("application/octet-stream");
        let encoding = resolve_encoding(request, source_mime, display_size, force_jpeg);
        let Some((out_mime, quality)) = encode_mime_and_quality(encoding, request) else {
            let mut picked =
                PickedFile::new(name, source_mime, ImageData::from(bytes.into_owned()));
            picked.size = display_size;
            return Some(picked);
        };

        if u64::from(raw_w).saturating_mul(u64::from(raw_h)) > MAX_IMAGE_PIXELS {
            return None;
        }
        let mut decode_opts = DecodingOptions::new().ok()?;
        let _ = decode_opts.set_pixel_format(PixelFormat::Rgba8888);
        let _ = decode_opts.set_desired_dynamic_range(IMAGE_DYNAMIC_RANGE_SDR);
        if let Some((width, height)) = decode_target_dimensions(raw_w, raw_h, orientation, request)
        {
            decode_opts
                .set_desired_size(ImageSize { width, height })
                .ok()?;
        }
        let mut pixelmap = source.create_pixelmap(&mut decode_opts).ok()?;
        let decoded_info = pixelmap.image_info().ok()?;
        let (decoded_w, decoded_h) = (decoded_info.width().ok()?, decoded_info.height().ok()?);
        if decoded_w == 0 || decoded_h == 0 {
            return None;
        }
        if decoded_info.dynamic_range().unwrap_or(false) {
            let _ = pixelmap.to_sdr();
        }
        apply_orientation(
            &mut pixelmap,
            orientation,
            raw_w,
            raw_h,
            decoded_w,
            decoded_h,
        )
        .ok()?;
        let mut pm_info = pixelmap.image_info().ok()?;
        let (mut out_w, mut out_h) = (pm_info.width().ok()?, pm_info.height().ok()?);
        if out_w == 0 || out_h == 0 {
            return None;
        }
        let target = request.scaled_size(display_size);
        let target_w = u32::try_from(target.width.0).ok().filter(|&v| v > 0);
        let target_h = u32::try_from(target.height.0).ok().filter(|&v| v > 0);
        if let (Some(tw), Some(th)) = (target_w, target_h)
            && (out_w != tw || out_h != th)
        {
            let sx = tw as f32 / out_w as f32;
            let sy = th as f32 / out_h as f32;
            pixelmap.scale(sx, sy).ok()?;
            pm_info = pixelmap.image_info().ok()?;
            out_w = pm_info.width().ok()?;
            out_h = pm_info.height().ok()?;
            if out_w == 0 || out_h == 0 {
                return None;
            }
        }
        let out_size = Size::new(
            DevicePixels(i32::try_from(out_w).ok()?),
            DevicePixels(i32::try_from(out_h).ok()?),
        );

        let mut pack_opts = PackingOptions::new().ok()?;
        let mut mime_str = ImageString::from_str(out_mime).ok()?;
        pack_opts.set_mime_type(&mut mime_str).ok()?;
        pack_opts.set_quality(quality).ok()?;
        pack_opts.set_needs_pack_properties(false).ok()?;
        let _ = pack_opts.set_desired_dynamic_range(IMAGE_DYNAMIC_RANGE_SDR);

        let mut packer = ImagePacker::new().ok()?;
        let initial_cap =
            ((out_w as usize).saturating_mul(out_h as usize)).clamp(256 * 1024, 8 << 20);
        let mut encoded = vec![0u8; initial_cap];
        let written =
            match packer.pack_to_data_from_pixelmap(&mut pack_opts, &pixelmap, &mut encoded) {
                Ok(size) => size,
                Err(err) if matches!(err.code, 7600103 | 7600301 | 7800301) => {
                    let max_cap = (out_w as usize)
                        .saturating_mul(out_h as usize)
                        .saturating_mul(4)
                        .saturating_add(65_536)
                        .clamp(1 << 20, MAX_IMAGE_BYTES);
                    if max_cap <= initial_cap {
                        return None;
                    }
                    encoded.resize(max_cap, 0);
                    packer
                        .pack_to_data_from_pixelmap(&mut pack_opts, &pixelmap, &mut encoded)
                        .ok()?
                }
                Err(_) => return None,
            };
        encoded.truncate(written);
        if encoded.is_empty() || encoded.len() > MAX_IMAGE_BYTES {
            return None;
        }

        let mut picked = PickedFile::new(
            file_name(name, out_mime),
            out_mime,
            ImageData::from(encoded),
        );
        picked.size = out_size;
        Some(picked)
    }

    pub(crate) fn run_ui_task(
        env: &Env,
        task_id: u32,
        ui_context: Object<'_>,
        bundle_name: &str,
        module_name: &str,
    ) {
        if let Some(task) = UI_TASKS.lock().unwrap().take(task_id) {
            task(&UiThread {
                env,
                ui_context,
                bundle_name,
                module_name,
            });
            let _ = take_pending_exception(env);
        }
    }

    pub(crate) fn complete_ability_result(
        request_id: u32,
        ok: bool,
        payload: Option<String>,
        code: Option<i32>,
        message: Option<String>,
    ) {
        let Some(sender) = ABILITY_REQUESTS.lock().unwrap().take(request_id) else {
            return;
        };
        let outcome = if ok {
            payload
                .as_deref()
                .ok_or_else(|| "missing AbilityResult payload".to_owned())
                .and_then(|raw| {
                    serde_json::from_str::<AbilityResult>(raw)
                        .map_err(|err| format!("invalid AbilityResult payload: {err}"))
                })
                .map_err(|message| AbilityError::Failed {
                    code: None,
                    message,
                })
        } else {
            Err(AbilityError::Failed {
                code,
                message: message.unwrap_or_else(|| "startAbilityForResult failed".into()),
            })
        };
        sender.send(outcome);
    }

    pub(crate) fn deliver_ability_want(kind: &str, payload: &str) {
        let Some(kind) = AbilityWantKind::parse(kind) else {
            log::warn!("OHOS ability want: unknown kind {kind:?}");
            return;
        };
        match serde_json::from_str::<Want>(payload) {
            Ok(want) => WANT_HUB.deliver(kind, want),
            Err(err) => log::warn!("OHOS ability want: invalid JSON payload: {err}"),
        }
    }

    pub(crate) fn on_session_closed(session_id: u32) {
        let ui_tasks = UI_TASKS.lock().unwrap().drain_session(session_id);
        drop(ui_tasks);
        let ability_requests = ABILITY_REQUESTS.lock().unwrap().drain_session(session_id);
        drop(ability_requests);
    }
}

#[cfg(feature = "photos")]
pub(crate) use ohos::prepare_jpeg_owned;
pub use ohos::{
    UiThread, ability, cache_dir, files_dir, launch_want, on_ability_want, prepare_image,
    prepare_image_bytes, run_on_ui_thread,
};
pub(crate) use ohos::{apply_orientation, prepare_image_owned, read_exif_orientation};
pub(crate) use ohos::{
    complete_ability_result, deliver_ability_want, on_session_closed, run_ui_task,
};
