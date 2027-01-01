//! Device location backend on HarmonyOS backed by OpenHarmony's LocationKit C NDK
//! (`ohos-location-binding`), access-token C API (`ohos-ability-access-control-binding`),
//! and ArkTS runtime permission & switch-change bridge (`NativeLocation.ets`).

#[cfg(feature = "location")]
mod core;

pub(crate) fn on_session_created(location_asked: bool, location_status: Option<String>) {
    #[cfg(feature = "location")]
    extra::on_session_created(location_asked, location_status);
    #[cfg(not(feature = "location"))]
    let _ = (location_asked, location_status);
}

pub(crate) fn on_session_closed(host_session_id: u32) {
    #[cfg(feature = "location")]
    extra::on_session_closed(host_session_id);
    #[cfg(not(feature = "location"))]
    let _ = host_session_id;
}

pub(crate) fn handle_permission_event(
    key: u32,
    asked: bool,
    prompted: bool,
    status: Option<String>,
) {
    #[cfg(feature = "location")]
    extra::handle_permission_event(key, asked, prompted, status);
    #[cfg(not(feature = "location"))]
    let _ = (key, asked, prompted, status);
}

pub(crate) fn handle_status_event(status: Option<String>) {
    #[cfg(feature = "location")]
    extra::handle_status_event(status);
    #[cfg(not(feature = "location"))]
    let _ = status;
}

pub(crate) fn handle_enabled_event(enabled: bool) {
    #[cfg(feature = "location")]
    extra::handle_enabled_event(enabled);
    #[cfg(not(feature = "location"))]
    let _ = enabled;
}

#[cfg(feature = "location")]
mod extra {
    use std::{
        sync::{
            Arc, LazyLock, Mutex, Once, Weak,
            atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
        },
        time::{SystemTime, UNIX_EPOCH},
    };

    use nsh_extra::location::{
        Authorization, AuthorizationFuture, LocationAccuracy, LocationBackend, LocationControl,
        LocationError, LocationRequest, LocationSink, Position, set_backend,
    };
    use ohos_location_binding::{
        LocationError as BindingError, LocationRequestConfig, LocationSubscription,
        PowerConsumptionScene, UseScene,
    };
    use rustc_hash::FxHashMap;

    use super::core::{
        AccuracyLevel, AuthorizationState, BasicLocationFix, LocationErrorKind, NativeLifecycle,
        NormalizedPosition, OnceFuture, OnceSender, PermissionEnqueue, PermissionWaiters,
        PromptOutcome, RequestPolicy, RequestScene, SystemPermissionStatus, map_result_code,
        normalize_fix, request_policy, resolve_authorization, safe_timeout,
    };
    use crate::app::session::{self, HostCommand};

    const PERM_APPROXIMATE: &str = "ohos.permission.APPROXIMATELY_LOCATION";
    const PERM_BACKGROUND: &str = "ohos.permission.LOCATION_IN_BACKGROUND";

    static REGISTER: Once = Once::new();
    static LOCATION_ASKED: AtomicBool = AtomicBool::new(false);
    static SYSTEM_PERMISSION_STATUS: AtomicU8 =
        AtomicU8::new(SystemPermissionStatus::Unknown.as_u8());
    static NEXT_STREAM_ID: AtomicU64 = AtomicU64::new(1);
    static PERMISSION_WAITERS: LazyLock<Mutex<PermissionWaiters<OnceSender<PromptOutcome>>>> =
        LazyLock::new(Mutex::default);
    static ACTIVE_STREAMS: LazyLock<Mutex<FxHashMap<u64, Weak<StreamState>>>> =
        LazyLock::new(Mutex::default);

    struct StreamState {
        id: u64,
        stopped: AtomicBool,
        permission_waiter_id: AtomicU64,
        sink: LocationSink,
        native: Mutex<NativeLifecycle<LocationSubscription>>,
        timer: Mutex<Option<tokio::task::JoinHandle<()>>>,
    }

    impl StreamState {
        fn new(id: u64, sink: LocationSink) -> Self {
            Self {
                id,
                stopped: AtomicBool::new(false),
                permission_waiter_id: AtomicU64::new(0),
                sink,
                native: Mutex::new(NativeLifecycle::default()),
                timer: Mutex::new(None),
            }
        }

        fn is_finished(&self) -> bool {
            self.stopped.load(Ordering::Acquire) || self.sink.is_ended()
        }

        fn deliver_fix(&self, fix: BasicLocationFix) {
            if self.is_finished() {
                return;
            }
            if let Some(pos) = normalize_fix(fix, unix_now_ms()) {
                self.cancel_timer();
                self.sink.position(to_nsh_position(pos));
            }
        }

        fn set_timer(&self, handle: tokio::task::JoinHandle<()>) {
            let mut slot = self.timer.lock().unwrap_or_else(|e| e.into_inner());
            if self.stopped.load(Ordering::Acquire) {
                handle.abort();
            } else if let Some(prev) = slot.replace(handle) {
                prev.abort();
            }
        }

        fn cancel_timer(&self) {
            if let Some(handle) = self.timer.lock().unwrap_or_else(|e| e.into_inner()).take() {
                handle.abort();
            }
        }
    }

    fn map_authorization(state: AuthorizationState) -> Authorization {
        match state {
            AuthorizationState::NotDetermined => Authorization::NotDetermined,
            AuthorizationState::WhenInUse => Authorization::WhenInUse,
            AuthorizationState::Always => Authorization::Always,
            AuthorizationState::Denied => Authorization::Denied,
            AuthorizationState::Restricted => Authorization::Restricted,
        }
    }

    fn map_accuracy(accuracy: LocationAccuracy) -> AccuracyLevel {
        match accuracy {
            LocationAccuracy::Best => AccuracyLevel::Best,
            LocationAccuracy::High => AccuracyLevel::High,
            LocationAccuracy::Balanced => AccuracyLevel::Balanced,
            LocationAccuracy::Low => AccuracyLevel::Low,
            _ => AccuracyLevel::Balanced,
        }
    }

    fn map_result_error(code: u32) -> LocationError {
        let Err((kind, message)) = map_result_code(code) else {
            return LocationError::new(
                LocationError::POSITION_UNAVAILABLE,
                "unexpected location error",
            );
        };
        let error_code = match kind {
            LocationErrorKind::Denied => LocationError::DENIED,
            LocationErrorKind::Unavailable => LocationError::UNAVAILABLE,
            LocationErrorKind::PositionUnavailable => LocationError::POSITION_UNAVAILABLE,
        };
        LocationError::new(error_code, message)
    }

    fn map_binding_error(error: BindingError) -> LocationError {
        if let Some(code) = error.code() {
            return map_result_error(code);
        }
        LocationError::new(LocationError::POSITION_UNAVAILABLE, error.to_string())
    }

    fn to_nsh_position(pos: NormalizedPosition) -> Position {
        let mut out = Position::new(pos.latitude, pos.longitude, pos.accuracy, pos.timestamp);
        out.altitude = pos.altitude;
        out.altitude_accuracy = pos.altitude_accuracy;
        out.heading = pos.heading;
        out.speed = pos.speed;
        out
    }

    fn unix_now_ms() -> f64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0.0, |d| d.as_millis() as f64)
    }

    fn update_system_status(status: Option<&str>) {
        let parsed = SystemPermissionStatus::parse(status);
        if parsed != SystemPermissionStatus::Unknown {
            SYSTEM_PERMISSION_STATUS.store(parsed.as_u8(), Ordering::Release);
            if parsed == SystemPermissionStatus::NotDetermined {
                LOCATION_ASKED.store(false, Ordering::Release);
            }
        }
    }

    fn current_authorization() -> Authorization {
        let approx = ohos_ability_access_control_binding::check_self_permission(PERM_APPROXIMATE);
        let background =
            ohos_ability_access_control_binding::check_self_permission(PERM_BACKGROUND);
        let system_status =
            SystemPermissionStatus::from_u8(SYSTEM_PERMISSION_STATUS.load(Ordering::Acquire));
        let asked = LOCATION_ASKED.load(Ordering::Acquire);
        map_authorization(resolve_authorization(
            approx,
            background,
            system_status,
            asked,
        ))
    }

    fn cancel_stream_permission_waiter(state: &StreamState) {
        let waiter_id = state.permission_waiter_id.swap(0, Ordering::AcqRel);
        if waiter_id == 0 {
            return;
        }
        let cancelled = PERMISSION_WAITERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .cancel_waiter(waiter_id);
        drop(cancelled);
    }

    async fn request_authorization_with_outcome(
        stream: Option<&Arc<StreamState>>,
    ) -> PromptOutcome {
        if stream.is_some_and(|s| s.is_finished()) {
            return PromptOutcome::PromptFailed;
        }
        if current_authorization() != Authorization::NotDetermined {
            return PromptOutcome::Completed;
        }
        let Ok(host) = session::any_active_session(true) else {
            return PromptOutcome::PromptFailed;
        };
        if stream.is_some_and(|s| s.is_finished()) {
            return PromptOutcome::PromptFailed;
        }
        let (sender, future) = OnceFuture::channel(|| PromptOutcome::PromptFailed);
        let (waiter_id, action) = PERMISSION_WAITERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .enqueue(host.session_id(), sender);
        if let Some(state) = stream {
            state
                .permission_waiter_id
                .store(waiter_id, Ordering::Release);
        }
        if let PermissionEnqueue::Dispatch(key) = action
            && let Err(error) = host.send_host_command(HostCommand {
                kind: "location-request-permission".into(),
                open_id: Some(key),
                ..Default::default()
            })
        {
            log::warn!("location: failed to dispatch permission request: {error}");
            let waiters = PERMISSION_WAITERS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .fail_dispatch(key);
            for waiter in waiters {
                waiter.send(PromptOutcome::PromptFailed);
            }
        }
        if let Some(state) = stream
            && state.is_finished()
        {
            cancel_stream_permission_waiter(state);
            return PromptOutcome::PromptFailed;
        }
        let outcome = future.await;
        if let Some(state) = stream {
            state.permission_waiter_id.store(0, Ordering::Release);
        }
        outcome
    }

    async fn request_authorization_async() -> Authorization {
        if request_authorization_with_outcome(None).await == PromptOutcome::PromptFailed {
            log::warn!("location: permission prompt could not be shown");
        }
        current_authorization()
    }

    fn register_active_stream(state: &Arc<StreamState>) {
        let mut streams = ACTIVE_STREAMS.lock().unwrap_or_else(|e| e.into_inner());
        streams.retain(|_, weak| weak.strong_count() > 0);
        streams.insert(state.id, Arc::downgrade(state));
    }

    fn remove_active_stream(id: u64) {
        ACTIVE_STREAMS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    fn fail_all_active_streams(code: &'static str, message: &str) {
        let live: Vec<Arc<StreamState>> = {
            let mut streams = ACTIVE_STREAMS.lock().unwrap_or_else(|e| e.into_inner());
            let active = streams.values().filter_map(Weak::upgrade).collect();
            streams.clear();
            active
        };
        for stream in live {
            stream.sink.fail(LocationError::new(code, message));
            stop_stream(&stream);
        }
    }

    /// Stops the active LocationKit subscription; `ohos-location-binding`
    /// handles safe teardown and retains native config if stopping fails.
    fn teardown_subscription_sync(sub: LocationSubscription) {
        if let Err(error) = sub.stop() {
            log::warn!("location: failed to stop locating subscription: {error}");
        }
    }

    fn stop_stream(state: &Arc<StreamState>) {
        state.stopped.store(true, Ordering::Release);
        state.cancel_timer();
        cancel_stream_permission_waiter(state);
        remove_active_stream(state.id);
        let to_teardown = state
            .native
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .stop();
        // Never stop LocationKit while holding any mutex or on the caller's
        // thread (`LocationControl::stop` must not block).
        if let Some(sub) = to_teardown {
            drop(napi_ohos::bindgen_prelude::spawn(async move {
                let _ = tokio::task::spawn_blocking(move || {
                    teardown_subscription_sync(sub);
                })
                .await;
            }));
        }
    }

    fn start_native_locating(state: &Arc<StreamState>, policy: RequestPolicy) {
        if state.is_finished() {
            remove_active_stream(state.id);
            return;
        }
        let enabled = match ohos_location_binding::is_locating_enabled() {
            Ok(enabled) => enabled,
            Err(error) => {
                state.sink.fail(map_binding_error(error));
                stop_stream(state);
                return;
            }
        };
        if !enabled {
            state.sink.fail(LocationError::new(
                LocationError::POSITION_UNAVAILABLE,
                "location is off in the system's settings",
            ));
            stop_stream(state);
            return;
        }
        if state.is_finished() {
            remove_active_stream(state.id);
            return;
        }
        let mut config = match LocationRequestConfig::new() {
            Ok(config) => config,
            Err(error) => {
                state.sink.fail(map_binding_error(error));
                stop_stream(state);
                return;
            }
        };
        match policy.scene {
            RequestScene::Navigation => {
                config.set_use_scene(UseScene::Navigation);
            }
            RequestScene::Sport => {
                config.set_use_scene(UseScene::Sport);
            }
            RequestScene::DailyLifeService => {
                config.set_use_scene(UseScene::DailyLifeService);
            }
            RequestScene::LowPowerConsumption => {
                config.set_power_consumption_scene(PowerConsumptionScene::LowPowerConsumption);
            }
        }
        if let Err(error) = config.set_interval(policy.interval_secs) {
            state.sink.fail(map_binding_error(error));
            stop_stream(state);
            return;
        }
        // Capture a `Weak<StreamState>` so there is no reference cycle between
        // `StreamState -> LocationSubscription` and the callback registry.
        let weak_state = Arc::downgrade(state);
        // Call `start` outside `state.native` lock so synchronous or immediate
        // binder callbacks cannot deadlock.
        let sub = match config.start(move |info| {
            let Some(state) = weak_state.upgrade() else {
                return;
            };
            if state.is_finished() {
                return;
            }
            let basic = info.basic_info();
            state.deliver_fix(BasicLocationFix {
                latitude: basic.latitude,
                longitude: basic.longitude,
                altitude: basic.altitude,
                accuracy: basic.accuracy,
                speed: basic.speed,
                direction: basic.direction,
                time_for_fix: basic.time_for_fix,
                altitude_accuracy: basic.altitude_accuracy,
                speed_accuracy: basic.speed_accuracy,
                direction_accuracy: basic.direction_accuracy,
            });
        }) {
            Ok(sub) => sub,
            Err(error) => {
                state.sink.fail(map_binding_error(error));
                stop_stream(state);
                return;
            }
        };
        let raced = {
            let mut lifecycle = state.native.lock().unwrap_or_else(|e| e.into_inner());
            if lifecycle.is_stopped() || state.is_finished() {
                let _ = lifecycle.stop();
                Some(sub)
            } else {
                lifecycle.install(sub).err()
            }
        };
        if let Some(sub) = raced {
            remove_active_stream(state.id);
            teardown_subscription_sync(sub);
        }
    }

    struct NoopControl;
    impl LocationControl for NoopControl {
        fn stop(&mut self) {}
    }

    struct HarmonyLocationControl {
        state: Arc<StreamState>,
    }

    impl LocationControl for HarmonyLocationControl {
        fn stop(&mut self) {
            stop_stream(&self.state);
        }
    }

    impl Drop for HarmonyLocationControl {
        fn drop(&mut self) {
            stop_stream(&self.state);
        }
    }

    struct HarmonyLocationBackend;

    impl LocationBackend for HarmonyLocationBackend {
        fn available(&self) -> bool {
            session::any_active_session(false).is_ok_and(|host| host.is_location_available())
        }

        fn authorization(&self) -> AuthorizationFuture {
            Box::pin(std::future::ready(current_authorization()))
        }

        fn request_authorization(&self) -> AuthorizationFuture {
            Box::pin(request_authorization_async())
        }

        fn start(&self, request: LocationRequest, sink: LocationSink) -> Box<dyn LocationControl> {
            if !self.available() {
                sink.fail(LocationError::new(
                    LocationError::UNAVAILABLE,
                    "location permissions are not declared in this app's HarmonyOS manifest",
                ));
                return Box::new(NoopControl);
            }

            let id = NEXT_STREAM_ID.fetch_add(1, Ordering::Relaxed);
            let state = Arc::new(StreamState::new(id, sink));
            register_active_stream(&state);
            if session::any_active_session(false).is_err() {
                state.sink.fail(LocationError::new(
                    LocationError::POSITION_UNAVAILABLE,
                    "the host session closed",
                ));
                stop_stream(&state);
                return Box::new(NoopControl);
            }

            // The timeout includes any runtime permission prompt wait, matching
            // CoreLocation and Android.
            if let Some(timeout) = safe_timeout(request.timeout) {
                let timer_state = Arc::clone(&state);
                let handle = napi_ohos::bindgen_prelude::spawn(async move {
                    tokio::time::sleep(timeout).await;
                    if !timer_state.stopped.load(Ordering::Acquire)
                        && timer_state.sink.fail(LocationError::new(
                            LocationError::TIMED_OUT,
                            "no position came in time",
                        ))
                    {
                        stop_stream(&timer_state);
                    }
                });
                state.set_timer(handle);
            }

            let policy = request_policy(map_accuracy(request.accuracy));
            let start_state = Arc::clone(&state);
            drop(napi_ohos::bindgen_prelude::spawn(async move {
                if start_state.is_finished() {
                    remove_active_stream(start_state.id);
                    return;
                }
                let mut auth = current_authorization();
                let mut prompt_failed = false;
                if auth == Authorization::NotDetermined {
                    let outcome = request_authorization_with_outcome(Some(&start_state)).await;
                    if start_state.is_finished() {
                        remove_active_stream(start_state.id);
                        return;
                    }
                    prompt_failed = outcome == PromptOutcome::PromptFailed;
                    auth = current_authorization();
                }
                if !auth.allows_reading() {
                    let error = if prompt_failed {
                        LocationError::new(
                            LocationError::POSITION_UNAVAILABLE,
                            "the user could not be asked for location permission",
                        )
                    } else {
                        LocationError::new(
                            LocationError::DENIED,
                            "the user does not let the app read the device's location",
                        )
                    };
                    start_state.sink.fail(error);
                    stop_stream(&start_state);
                    return;
                }
                let _ = tokio::task::spawn_blocking(move || {
                    start_native_locating(&start_state, policy);
                })
                .await;
            }));

            Box::new(HarmonyLocationControl { state })
        }
    }

    pub(super) fn on_session_created(location_asked: bool, location_status: Option<String>) {
        if location_asked {
            LOCATION_ASKED.store(true, Ordering::Release);
        }
        update_system_status(location_status.as_deref());
        REGISTER.call_once(|| {
            set_backend(Some(Arc::new(HarmonyLocationBackend)));
        });
    }

    pub(super) fn on_session_closed(host_session_id: u32) {
        let waiters = PERMISSION_WAITERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .close_host_session(host_session_id);
        for waiter in waiters {
            waiter.send(PromptOutcome::PromptFailed);
        }
        // If no host sessions remain, stop every active LocationKit stream.
        if session::any_active_session(false).is_err() {
            fail_all_active_streams(
                LocationError::POSITION_UNAVAILABLE,
                "the host session closed",
            );
        }
    }

    pub(super) fn handle_permission_event(
        key: u32,
        asked: bool,
        prompted: bool,
        status: Option<String>,
    ) {
        if asked {
            LOCATION_ASKED.store(true, Ordering::Release);
        }
        update_system_status(status.as_deref());
        let outcome = if prompted {
            PromptOutcome::Completed
        } else {
            PromptOutcome::PromptFailed
        };
        let waiters = PERMISSION_WAITERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .complete(key);
        for waiter in waiters {
            waiter.send(outcome);
        }
    }

    pub(super) fn handle_status_event(status: Option<String>) {
        update_system_status(status.as_deref());
    }

    pub(super) fn handle_enabled_event(enabled: bool) {
        if !enabled {
            fail_all_active_streams(
                LocationError::POSITION_UNAVAILABLE,
                "location is off in the system's settings",
            );
        }
    }
}
