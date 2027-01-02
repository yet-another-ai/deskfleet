//! OHOS host session binding. Each window owns its own `Services` session,
//! bound explicitly from its `UIContext` without global single-window state.

use std::{
    cell::RefCell,
    sync::{
        Arc,
        atomic::{AtomicI32, Ordering},
    },
};

use napi_derive_ohos::napi;
use napi_ohos::{
    Env, Error, Result,
    bindgen_prelude::{Function, FunctionRef, Object, ObjectRef, Unknown},
};
use ohos_resource_manager_binding::ResourceManager;

use crate::app::{
    environment::NshEnvironment,
    runtime::Message,
    session::{AvoidArea, HostCommand, HostInit, Services},
};

/// Capabilities available to the embedding host on this runtime.
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NshCapabilities {
    /// Actual system API level, independent of surface environment overrides.
    pub api_level: u32,
    /// Native Shell's minimum supported system API level.
    pub minimum_api_level: u32,
    /// API-23 support was included in this library.
    pub compiled_api23: bool,
    /// API-26 support was included in this library.
    pub compiled_api26: bool,
    /// API-23 enhancements may be used on this runtime.
    pub api23: bool,
    /// API-26 enhancements may be used on this runtime.
    pub api26: bool,
}

static RUNTIME_API_VERSION: AtomicI32 = AtomicI32::new(0);

fn set_runtime_api_version(version: i32) {
    RUNTIME_API_VERSION.store(version.max(0), Ordering::Relaxed);
}

/// Returns compiled enhancements intersected with the running system API level.
#[napi]
pub fn get_capabilities() -> NshCapabilities {
    let mut version = RUNTIME_API_VERSION.load(Ordering::Relaxed);
    if version <= 0 {
        version = ohos_device_binding::sdk_api_version() as i32;
        if version > 0 {
            RUNTIME_API_VERSION.store(version, Ordering::Relaxed);
        }
    }
    let capabilities = crate::app::features::Capabilities::for_api(version.max(0) as u32);
    NshCapabilities {
        api_level: capabilities.api_level,
        minimum_api_level: capabilities.minimum_api_level,
        compiled_api23: capabilities.compiled_api23,
        compiled_api26: capabilities.compiled_api26,
        api23: capabilities.api23,
        api26: capabilities.api26,
    }
}

thread_local! {
    pub(crate) static ALERT_FACTORY: RefCell<Option<FunctionRef<napi_ohos::bindgen_prelude::ObjectRef, FunctionRef<(), ()>>>> = RefCell::default();
    static SESSION_BINDER: RefCell<Option<FunctionRef<ObjectRef, u32>>> = RefCell::default();
}

#[napi]
pub(crate) fn nsh_register_session_binder(
    sdk_api_version: i32,
    #[napi(ts_arg_type = "(uiContext: object) => number")] binder: Function<'_, ObjectRef, u32>,
    #[napi(ts_arg_type = "(options: object) => () => void")] alerts: Option<
        Function<'_, napi_ohos::bindgen_prelude::ObjectRef, FunctionRef<(), ()>>,
    >,
) -> Result<()> {
    set_runtime_api_version(sdk_api_version);
    crate::media::webview::register_custom_scheme();
    let alerts = alerts.map(|factory| factory.create_ref()).transpose()?;
    ALERT_FACTORY.with(|slot| *slot.borrow_mut() = alerts);
    let reference = binder.create_ref()?;
    SESSION_BINDER.with(|slot| {
        *slot.borrow_mut() = Some(reference);
    });
    Ok(())
}

pub(crate) fn bind_session(env: &Env, ui_context: &Object<'_>) -> Result<Arc<Services>> {
    let has_binder = SESSION_BINDER.with(|slot| slot.borrow().is_some());
    if !has_binder {
        let _ = env.load("@nsh/harmonyos");
    }
    let binder = SESSION_BINDER
        .with(|slot| {
            slot.borrow()
                .as_ref()
                .map(|reference| reference.borrow_back(env))
                .transpose()
        })?
        .ok_or_else(|| Error::from_reason("@nsh/harmonyos session binder is not registered"))?;
    let session_id = binder.call(ui_context.create_ref()?)?;
    let host = crate::app::session::get(session_id)?;
    host.bind_ui_context(env, ui_context)?;
    Ok(host)
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub(crate) fn nsh_create_session(
    init: HostInit,
    platform_window_id: i32,
    #[napi(ts_arg_type = "object")] resource_manager: Unknown<'_>,
    #[napi(ts_arg_type = "(batch: Batch) => void")] apply_batch: Function<
        '_,
        crate::interop::sdk::Batch,
        (),
    >,
    #[napi(ts_arg_type = "(command: HostCommand) => void")] on_command: Function<
        '_,
        HostCommand,
        (),
    >,
    #[napi(ts_arg_type = "(context: TabBarContext) => object")] tab_bar: Function<
        '_,
        crate::interop::component::TabBarContext,
        napi_ohos::bindgen_prelude::ObjectRef,
    >,
    #[napi(
        ts_arg_type = "(callbacks: { frame(timestamp: number): boolean }) => (request: object) => void"
    )]
    frame_factory: crate::app::frame_source::Factory,
    #[napi(ts_arg_type = "(platformWindowId: number) => number | undefined")]
    query_window_display_id: Option<Function<'_, i32, Option<f64>>>,
) -> Result<u32> {
    if init.sdk_api_version < crate::app::features::MIN_API as i32 {
        return Err(Error::from_reason(format!(
            "Native Shell requires OHOS API {} or later",
            crate::app::features::MIN_API
        )));
    }
    set_runtime_api_version(init.sdk_api_version);
    crate::media::webview::register_custom_scheme();
    let resource_manager = ResourceManager::from_napi_value(resource_manager)?;
    let applier = apply_batch.create_ref()?;
    let query_window_display_id = query_window_display_id
        .map(|func| func.create_ref())
        .transpose()?;
    let command_tsfn = on_command
        .build_threadsafe_function::<HostCommand>()
        .callee_handled::<false>()
        .build()?;
    Services::create(
        init,
        platform_window_id,
        resource_manager,
        applier,
        command_tsfn,
        tab_bar.create_ref()?,
        frame_factory,
        query_window_display_id,
    )
}

#[napi]
pub(crate) fn nsh_close_session(session_id: u32) {
    crate::app::session::close_ui_session(session_id);
}

#[napi]
pub(crate) fn nsh_set_lifecycle(session_id: u32, lifecycle: String) -> Result<()> {
    if lifecycle == "background" {
        nsh_core::image::budget().clear();
    }
    if let Ok(host) = crate::app::session::get(session_id) {
        host.update(NshEnvironment {
            lifecycle: Some(lifecycle),
            ..Default::default()
        })?;
    }
    Ok(())
}

#[napi]
pub(crate) fn nsh_memory_pressure(_session_id: u32, _level: i32) {
    nsh_core::image::budget().clear();
}

#[napi]
pub(crate) fn nsh_update_keyboard(session_id: u32, duration: f64) -> Result<()> {
    crate::app::session::get(session_id)?.update(NshEnvironment {
        keyboard_duration: Some(duration),
        ..Default::default()
    })
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub(crate) fn nsh_update_config(
    session_id: u32,
    color_mode: i32,
    font_size_scale: f64,
    language: String,
    rtl: bool,
    device_type: Option<String>,
    pixel_ratio: Option<f64>,
    languages: Option<Vec<String>>,
    time_zone: Option<String>,
    regional_locale: Option<String>,
    is_24_hour_clock: Option<bool>,
    font_changed: Option<bool>,
) -> Result<()> {
    if let Ok(host) = crate::app::session::get(session_id) {
        let mut environment = crate::app::session::environment_from_config(
            color_mode,
            font_size_scale,
            language,
            device_type.as_deref(),
            rtl,
            languages,
            time_zone,
            regional_locale,
            is_24_hour_clock,
        );
        environment.pixel_ratio = pixel_ratio;
        host.update(environment)?;
        if font_changed == Some(true) {
            host.notify_fonts_changed()?;
        }
    }
    Ok(())
}

#[napi]
pub(crate) fn nsh_update_accessibility(
    session_id: u32,
    screen_reader: Option<bool>,
    reduce_motion: Option<bool>,
) -> Result<()> {
    if let Ok(host) = crate::app::session::get(session_id) {
        host.update(NshEnvironment {
            screen_reader,
            reduce_motion,
            ..Default::default()
        })?;
    }
    Ok(())
}

#[napi]
#[allow(clippy::too_many_arguments)]
pub(crate) fn nsh_update_window(
    session_id: u32,
    platform_window_id: i32,
    visual: Vec<AvoidArea>,
    keyboard: AvoidArea,
    max_refresh_rate: Option<u32>,
    window_width: Option<i32>,
    window_height: Option<i32>,
    fold_creases: Option<Vec<crate::app::session::AvoidRect>>,
) -> Result<()> {
    if let Ok(host) = crate::app::session::get(session_id) {
        if let Some(hz) = max_refresh_rate {
            host.set_max_refresh_rate(hz);
        }
        let visual = [
            visual.first().copied().unwrap_or_default(),
            visual.get(1).copied().unwrap_or_default(),
            visual.get(2).copied().unwrap_or_default(),
        ];
        let window_size = window_width
            .zip(window_height)
            .filter(|&(w, h)| w > 0 && h > 0);
        let creases = fold_creases.unwrap_or_default();
        host.update_window(platform_window_id, visual, keyboard, window_size, creases)?;
    }
    Ok(())
}

#[napi]
pub(crate) fn nsh_open_url_result(session_id: u32, open_id: u32, opened: bool) {
    if let Ok(host) = crate::app::session::get(session_id) {
        host.complete_open_url(open_id, opened);
    }
}

#[napi]
pub(crate) fn nsh_pick_images_result(
    session_id: u32,
    pick_id: u32,
    files: Vec<crate::services::system::PickedDescriptor>,
) {
    let files = files
        .into_iter()
        .take(nsh_core::picker::MAX_PICKED as usize)
        .filter_map(|file| {
            file.retain()
                .map_err(|error| log::warn!("OHOS picked file: {error}"))
                .ok()
        })
        .collect();
    if let Ok(host) = crate::app::session::get(session_id) {
        host.complete_pick(pick_id, files);
    }
}

#[napi]
pub(crate) fn nsh_report_host_error(session_id: u32, message: String) {
    if let Ok(host) = crate::app::session::get(session_id) {
        host.broadcast(|| Message::Error(message.clone()));
    }
}

#[napi]
pub(crate) fn on_back_press_intercept(
    env: Env,
    #[napi(ts_arg_type = "import('@ohos.arkui.UIContext').UIContext")] ui_context: Object<'_>,
) -> bool {
    bind_session(&env, &ui_context).is_ok_and(|host| host.handle_back())
}

#[napi]
pub(crate) fn nsh_service_event(
    session_id: u32,
    key: u32,
    mut value: crate::services::system::SystemEvent,
) {
    let pasted_files =
        crate::input::editor_state::PastedFilesPayload::new(value.pasted_files.take());
    if let Ok(host) = crate::app::session::get(session_id) {
        host.system.complete(key, value, pasted_files);
    }
}

#[napi]
pub(crate) fn nsh_speech_event(
    session_id: u32,
    key: u32,
    mut value: crate::services::system::SystemEvent,
) {
    let _pasted_files =
        crate::input::editor_state::PastedFilesPayload::new(value.pasted_files.take());
    if crate::app::session::get(session_id).is_ok() {
        crate::services::speech::handle_event(key, value);
    }
}

#[napi]
pub(crate) fn nsh_location_permission_event(
    session_id: u32,
    key: u32,
    asked: bool,
    prompted: bool,
    status: Option<String>,
) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::location::handle_permission_event(key, asked, prompted, status);
    }
}

#[napi]
pub(crate) fn nsh_share_event(
    session_id: u32,
    key: u32,
    mut value: crate::services::system::SystemEvent,
) {
    let _pasted_files =
        crate::input::editor_state::PastedFilesPayload::new(value.pasted_files.take());
    if crate::app::session::get(session_id).is_ok() {
        crate::services::share::handle_event(session_id, key, value);
    }
}

#[napi]
pub(crate) fn nsh_location_status_event(session_id: u32, status: Option<String>) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::location::handle_status_event(status);
    }
}

#[napi]
pub(crate) fn nsh_location_enabled_event(session_id: u32, enabled: bool) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::location::handle_enabled_event(enabled);
    }
}

#[napi]
pub(crate) fn nsh_camera_event(
    session_id: u32,
    key: u32,
    phase: String,
    file: Option<crate::services::system::PickedDescriptor>,
    error: Option<String>,
) {
    let handle = file.and_then(|descriptor| {
        descriptor
            .retain()
            .map_err(|err| log::warn!("OHOS camera photo descriptor: {err}"))
            .ok()
    });
    if crate::app::session::get(session_id).is_ok() {
        crate::services::camera::handle_event(key, &phase, handle, error);
    }
}

#[napi]
pub(crate) fn nsh_photos_access_result(
    session_id: u32,
    request_id: u32,
    granted: bool,
    asked: bool,
    observing: Option<bool>,
) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::photos::handle_access_result(
            session_id, request_id, granted, asked, observing,
        );
    }
}

#[napi]
pub(crate) fn nsh_photos_recent_result(
    session_id: u32,
    request_id: u32,
    assets: Option<Vec<crate::services::photos::PhotosAssetItem>>,
    error_code: Option<i32>,
    error_kind: Option<String>,
    error_message: Option<String>,
) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::photos::handle_recent_result(
            session_id,
            request_id,
            assets,
            error_code,
            error_kind,
            error_message,
        );
    }
}

#[napi]
pub(crate) fn nsh_photos_read_result(
    session_id: u32,
    request_id: u32,
    reply: crate::services::photos::PhotosReadReply,
) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::photos::handle_read_result(session_id, request_id, reply);
    }
}

#[napi]
pub(crate) fn nsh_photos_sync_state(session_id: u32, asked: Option<bool>, observing: Option<bool>) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::photos::handle_sync_state(session_id, asked, observing);
    }
}

#[napi]
pub(crate) fn nsh_photos_change_event(session_id: u32) {
    if crate::app::session::get(session_id).is_ok() {
        crate::services::photos::handle_change_event();
    }
}

#[napi]
pub(crate) fn nsh_push_event(
    event: crate::services::push::PushEventPayload,
) -> crate::services::push::PushEventReply {
    crate::services::push::handle_event(event)
}

#[napi]
pub(crate) fn nsh_query_node_window_bounds(
    session_id: u32,
    node_id: u32,
    surface_id: Option<u32>,
) -> Option<crate::app::session::AvoidRect> {
    crate::app::session::query_node_window_bounds(session_id, node_id, surface_id)
}

#[napi]
pub(crate) fn nsh_desktop_event(session_id: u32, kind: String, payload: String) {
    if let Ok(host) = crate::app::session::get(session_id) {
        host.handle_desktop_event(&kind, &payload);
    }
}

#[napi]
pub(crate) fn nsh_custom_ime_event(
    session_id: u32,
    token: f64,
    node_id: u32,
    kind: String,
    text: String,
    count: i32,
) {
    if let Some(token) = crate::input::custom_ime::decode_js_token(token)
        && let Ok(host) = crate::app::session::get(session_id)
    {
        host.handle_custom_ime_event(token, node_id, kind, text, count);
    }
}

#[napi]
pub(crate) fn nsh_attach_sub_window(
    env: Env,
    session_id: u32,
    window_id: u32,
    #[napi(ts_arg_type = "NodeContent")] content: Object<'_>,
    platform_window_id: i32,
) -> Result<bool> {
    if crate::app::session::get(session_id).is_err() {
        return Ok(false);
    }
    crate::navigation::modal::attach_sub_window(
        env,
        session_id,
        window_id,
        content,
        platform_window_id,
    )
}

#[napi]
pub(crate) fn nsh_run_ui_task(
    env: Env,
    session_id: u32,
    task_id: u32,
    #[napi(ts_arg_type = "import('@ohos.arkui.UIContext').UIContext")] ui_context: Object<'_>,
    bundle_name: String,
    module_name: Option<String>,
) {
    if crate::app::session::get(session_id).is_err() {
        return;
    }
    let module_name = module_name
        .as_deref()
        .filter(|name| !name.is_empty())
        .unwrap_or("entry");
    crate::extensions::run_ui_task(&env, task_id, ui_context, &bundle_name, module_name);
}

#[napi]
pub(crate) fn nsh_ability_result(
    session_id: u32,
    request_id: u32,
    ok: bool,
    payload: Option<String>,
    code: Option<i32>,
    message: Option<String>,
) {
    if crate::app::session::get(session_id).is_err() {
        return;
    }
    crate::extensions::complete_ability_result(request_id, ok, payload, code, message);
}

#[napi]
pub(crate) fn nsh_ability_want(kind: String, payload: String) {
    crate::extensions::deliver_ability_want(&kind, &payload);
}
