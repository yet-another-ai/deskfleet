//! Pure location conversion, policy, error mapping, authorization resolution,
//! and stream/permission lifecycle helpers shared by the OHOS runtime and host tests.

use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
    time::Duration,
};

/// `Location_ResultCode` constants from `<LocationKit/oh_location_type.h>`.
pub(crate) const LOCATION_SUCCESS: u32 = 0;
pub(crate) const LOCATION_PERMISSION_DENIED: u32 = 201;
pub(crate) const LOCATION_INVALID_PARAM: u32 = 401;
pub(crate) const LOCATION_NOT_SUPPORTED: u32 = 801;
pub(crate) const LOCATION_SERVICE_UNAVAILABLE: u32 = 3_301_000;
pub(crate) const LOCATION_SWITCH_OFF: u32 = 3_301_100;

/// Pure accuracy levels mirroring `nsh_extra::location::LocationAccuracy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AccuracyLevel {
    Best,
    High,
    Balanced,
    Low,
}

/// Which LocationKit scene setter to apply. Setting a use scene overrides
/// power consumption scene per `<LocationKit/oh_location_type.h>`, so each
/// request configures exactly one of them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RequestScene {
    Navigation,
    Sport,
    DailyLifeService,
    LowPowerConsumption,
}

/// Native request parameters derived from a requested accuracy level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RequestPolicy {
    pub(crate) scene: RequestScene,
    pub(crate) interval_secs: i32,
}

/// Maps requested accuracy to LocationKit scene and reporting interval.
pub(crate) fn request_policy(accuracy: AccuracyLevel) -> RequestPolicy {
    match accuracy {
        AccuracyLevel::Best => RequestPolicy {
            scene: RequestScene::Navigation,
            interval_secs: 1,
        },
        AccuracyLevel::High => RequestPolicy {
            scene: RequestScene::Sport,
            interval_secs: 1,
        },
        AccuracyLevel::Balanced => RequestPolicy {
            scene: RequestScene::DailyLifeService,
            interval_secs: 5,
        },
        AccuracyLevel::Low => RequestPolicy {
            scene: RequestScene::LowPowerConsumption,
            interval_secs: 10,
        },
    }
}

/// Raw fields extracted from `Location_BasicInfo`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct BasicLocationFix {
    pub(crate) latitude: f64,
    pub(crate) longitude: f64,
    pub(crate) altitude: f64,
    pub(crate) accuracy: f64,
    pub(crate) speed: f64,
    pub(crate) direction: f64,
    pub(crate) time_for_fix: i64,
    pub(crate) altitude_accuracy: f64,
    pub(crate) speed_accuracy: f64,
    pub(crate) direction_accuracy: f64,
}

/// Validated position ready to convert into `nsh_extra::location::Position`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct NormalizedPosition {
    pub(crate) latitude: f64,
    pub(crate) longitude: f64,
    pub(crate) accuracy: f64,
    pub(crate) altitude: Option<f64>,
    pub(crate) altitude_accuracy: Option<f64>,
    pub(crate) heading: Option<f64>,
    pub(crate) speed: Option<f64>,
    pub(crate) timestamp: f64,
}

/// Converts a raw LocationKit fix into a validated `NormalizedPosition`.
///
/// Returns `None` when the required coordinates or horizontal accuracy are
/// non-finite or out of range. Unknown optional fields are mapped to `None`
/// (never synthetic zeroes), and a stationary device (`speed == Some(0.0)`)
/// reports no heading, following `nsh_extra::location::Position`.
pub(crate) fn normalize_fix(
    fix: BasicLocationFix,
    fallback_now_ms: f64,
) -> Option<NormalizedPosition> {
    if !fix.latitude.is_finite() || !(-90.0..=90.0).contains(&fix.latitude) {
        return None;
    }
    if !fix.longitude.is_finite() || !(-180.0..=180.0).contains(&fix.longitude) {
        return None;
    }
    if !fix.accuracy.is_finite() || fix.accuracy < 0.0 {
        return None;
    }

    let timestamp = if fix.time_for_fix > 0 {
        fix.time_for_fix as f64
    } else if fallback_now_ms.is_finite() {
        fallback_now_ms
    } else {
        0.0
    };

    let altitude_accuracy = (fix.altitude.is_finite()
        && fix.altitude_accuracy.is_finite()
        && fix.altitude_accuracy > 0.0)
        .then_some(fix.altitude_accuracy);
    let altitude = (fix.altitude.is_finite()
        && (altitude_accuracy.is_some() || fix.altitude != 0.0))
        .then_some(fix.altitude);

    let speed = (fix.speed.is_finite()
        && fix.speed >= 0.0
        && ((fix.speed_accuracy.is_finite() && fix.speed_accuracy > 0.0) || fix.speed > 0.0))
        .then_some(fix.speed);

    let stationary = speed == Some(0.0);
    let heading = (!stationary
        && fix.direction.is_finite()
        && (0.0..=360.0).contains(&fix.direction)
        && ((fix.direction_accuracy.is_finite() && fix.direction_accuracy > 0.0)
            || fix.direction > 0.0))
        .then_some(fix.direction);

    Some(NormalizedPosition {
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: fix.accuracy,
        altitude,
        altitude_accuracy,
        heading,
        speed,
        timestamp,
    })
}

/// Normalized error kinds mirroring `nsh_extra::location::LocationError` codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LocationErrorKind {
    Denied,
    Unavailable,
    PositionUnavailable,
}

/// Maps a `Location_ResultCode` from `ohos-location-binding` into a normalized
/// error kind and human-readable message.
pub(crate) fn map_result_code(code: u32) -> Result<(), (LocationErrorKind, String)> {
    match code {
        LOCATION_SUCCESS => Ok(()),
        LOCATION_PERMISSION_DENIED => Err((
            LocationErrorKind::Denied,
            "the user does not let the app read the device's location".to_owned(),
        )),
        LOCATION_NOT_SUPPORTED => Err((
            LocationErrorKind::Unavailable,
            "this device does not support location services".to_owned(),
        )),
        LOCATION_SWITCH_OFF => Err((
            LocationErrorKind::PositionUnavailable,
            "location is off in the system's settings".to_owned(),
        )),
        LOCATION_SERVICE_UNAVAILABLE => Err((
            LocationErrorKind::PositionUnavailable,
            "the location service is unavailable".to_owned(),
        )),
        LOCATION_INVALID_PARAM => Err((
            LocationErrorKind::PositionUnavailable,
            "the location service rejected the request parameters".to_owned(),
        )),
        other => Err((
            LocationErrorKind::PositionUnavailable,
            format!("the location service failed (code {other})"),
        )),
    }
}

/// Authoritative permission status reported by ArkTS
/// `abilityAccessCtrl.AtManager.getSelfPermissionStatus` (API 20+).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[repr(u8)]
pub(crate) enum SystemPermissionStatus {
    /// Not yet reported or unavailable; fall back to persisted `asked`.
    #[default]
    Unknown = 0,
    NotDetermined = 1,
    Denied = 2,
    Restricted = 3,
    Granted = 4,
}

impl SystemPermissionStatus {
    pub(crate) fn parse(raw: Option<&str>) -> Self {
        match raw {
            Some("notDetermined") => Self::NotDetermined,
            Some("denied") => Self::Denied,
            Some("restricted") => Self::Restricted,
            Some("granted") => Self::Granted,
            _ => Self::Unknown,
        }
    }

    pub(crate) const fn as_u8(self) -> u8 {
        self as u8
    }

    pub(crate) const fn from_u8(raw: u8) -> Self {
        match raw {
            1 => Self::NotDetermined,
            2 => Self::Denied,
            3 => Self::Restricted,
            4 => Self::Granted,
            _ => Self::Unknown,
        }
    }
}

/// Pure authorization states mirroring `nsh_extra::location::Authorization`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AuthorizationState {
    NotDetermined,
    WhenInUse,
    Always,
    Denied,
    Restricted,
}

/// Resolves authorization from live `OH_AT_CheckSelfPermission` checks
/// (`APPROXIMATELY_LOCATION`, which `OH_Location_StartLocating` requires, plus
/// `LOCATION_IN_BACKGROUND`), authoritative `getSelfPermissionStatus` from ArkTS,
/// and the persisted `asked_before` fallback.
pub(crate) fn resolve_authorization(
    approx_granted: bool,
    background_granted: bool,
    system_status: SystemPermissionStatus,
    asked_before: bool,
) -> AuthorizationState {
    if approx_granted {
        if background_granted {
            AuthorizationState::Always
        } else {
            AuthorizationState::WhenInUse
        }
    } else {
        match system_status {
            SystemPermissionStatus::NotDetermined => AuthorizationState::NotDetermined,
            SystemPermissionStatus::Denied => AuthorizationState::Denied,
            SystemPermissionStatus::Restricted => AuthorizationState::Restricted,
            SystemPermissionStatus::Granted | SystemPermissionStatus::Unknown => {
                if asked_before {
                    AuthorizationState::Denied
                } else {
                    AuthorizationState::NotDetermined
                }
            }
        }
    }
}

/// Outcome of attempting to show the runtime location permission prompt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PromptOutcome {
    /// The system prompt flow completed (user granted or refused, or permission
    /// was already decided).
    Completed,
    /// The prompt could not be shown (app backgrounded, host dispatch failed,
    /// session closed mid-prompt, or ArkTS reported an infrastructure error).
    PromptFailed,
}

/// Returns `Some(timeout)` when it safely fits within OS monotonic clocks and
/// Tokio's timer wheel (~100 years), or `None` when omitted or overflow-prone.
pub(crate) fn safe_timeout(timeout: Option<Duration>) -> Option<Duration> {
    const MAX_TIMER_SECS: u64 = 100 * 365 * 24 * 60 * 60;
    timeout.filter(|d| d.as_secs() <= MAX_TIMER_SECS)
}

/// Lock-protected lifecycle state for one native locating subscription,
/// preventing teardown races between async `StartLocating` and `stop()`.
#[derive(Default)]
pub(crate) enum NativeLifecycle<H> {
    #[default]
    Idle,
    Started(H),
    Stopped,
}

impl<H> NativeLifecycle<H> {
    /// Installs a started native handle if not already stopped.
    ///
    /// Returns `Err(handle)` when `stop()` raced ahead so the caller tears it
    /// down immediately outside any lock.
    pub(crate) fn install(&mut self, handle: H) -> Result<(), H> {
        match self {
            Self::Idle => {
                *self = Self::Started(handle);
                Ok(())
            }
            Self::Started(_) | Self::Stopped => Err(handle),
        }
    }

    /// Transitions to `Stopped` and returns any active handle to tear down
    /// outside the lock. Idempotent across repeated calls.
    pub(crate) fn stop(&mut self) -> Option<H> {
        match std::mem::replace(self, Self::Stopped) {
            Self::Started(handle) => Some(handle),
            Self::Idle | Self::Stopped => None,
        }
    }

    pub(crate) fn is_stopped(&self) -> bool {
        matches!(self, Self::Stopped)
    }
}

/// Result of enqueueing a location permission waiter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PermissionEnqueue {
    /// First waiter: caller must dispatch `"location-request-permission"` with this key.
    Dispatch(u32),
    /// Coalesced onto an already in-flight permission prompt.
    Coalesced,
}

struct InFlightPermission<S> {
    host_session_id: u32,
    key: u32,
    waiters: Vec<(u64, S)>,
}

/// Coalesces concurrent permission prompts into one ArkTS request, tracks
/// per-waiter IDs so timed-out/stopped reads cancel immediately, and scopes
/// cleanup to the hosting session.
pub(crate) struct PermissionWaiters<S> {
    next_key: u32,
    next_waiter_id: u64,
    in_flight: Option<InFlightPermission<S>>,
}

impl<S> Default for PermissionWaiters<S> {
    fn default() -> Self {
        Self {
            next_key: 1,
            next_waiter_id: 1,
            in_flight: None,
        }
    }
}

impl<S> PermissionWaiters<S> {
    pub(crate) fn enqueue(&mut self, host_session_id: u32, waiter: S) -> (u64, PermissionEnqueue) {
        let waiter_id = self.next_waiter_id.max(1);
        self.next_waiter_id = waiter_id.wrapping_add(1).max(1);
        if let Some(in_flight) = &mut self.in_flight {
            in_flight.waiters.push((waiter_id, waiter));
            return (waiter_id, PermissionEnqueue::Coalesced);
        }
        let key = self.next_key.max(1);
        self.next_key = key.wrapping_add(1).max(1);
        self.in_flight = Some(InFlightPermission {
            host_session_id,
            key,
            waiters: vec![(waiter_id, waiter)],
        });
        (waiter_id, PermissionEnqueue::Dispatch(key))
    }

    /// Removes one pending waiter (for example when a read times out or stops
    /// while a permission dialog is still open), keeping `in_flight` alive
    /// until the system dialog finishes so concurrent calls still coalesce.
    pub(crate) fn cancel_waiter(&mut self, waiter_id: u64) -> Option<S> {
        let in_flight = self.in_flight.as_mut()?;
        let idx = in_flight
            .waiters
            .iter()
            .position(|(id, _)| *id == waiter_id)?;
        Some(in_flight.waiters.swap_remove(idx).1)
    }

    pub(crate) fn complete(&mut self, key: u32) -> Vec<S> {
        if self.in_flight.as_ref().is_some_and(|p| p.key == key) {
            self.in_flight.take().map_or_else(Vec::new, |p| {
                p.waiters.into_iter().map(|(_, s)| s).collect()
            })
        } else {
            Vec::new()
        }
    }

    pub(crate) fn fail_dispatch(&mut self, key: u32) -> Vec<S> {
        self.complete(key)
    }

    pub(crate) fn close_host_session(&mut self, host_session_id: u32) -> Vec<S> {
        if self
            .in_flight
            .as_ref()
            .is_some_and(|p| p.host_session_id == host_session_id)
        {
            self.in_flight.take().map_or_else(Vec::new, |p| {
                p.waiters.into_iter().map(|(_, s)| s).collect()
            })
        } else {
            Vec::new()
        }
    }
}

struct OnceState<T> {
    value: Option<T>,
    closed: bool,
    waker: Option<Waker>,
}

/// One-shot sender waking a [`OnceFuture`].
pub(crate) struct OnceSender<T>(Arc<Mutex<OnceState<T>>>);

impl<T> OnceSender<T> {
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

impl<T> Drop for OnceSender<T> {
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

/// One-shot future resolved from an ArkTS N-API callback.
pub(crate) struct OnceFuture<T> {
    state: Arc<Mutex<OnceState<T>>>,
    on_closed: Option<fn() -> T>,
}

impl<T> Unpin for OnceFuture<T> {}

impl<T> OnceFuture<T> {
    pub(crate) fn channel(on_closed: fn() -> T) -> (OnceSender<T>, Self) {
        let state = Arc::new(Mutex::new(OnceState {
            value: None,
            closed: false,
            waker: None,
        }));
        (
            OnceSender(state.clone()),
            Self {
                state,
                on_closed: Some(on_closed),
            },
        )
    }
}

impl<T> Future for OnceFuture<T> {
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
                .expect("OnceFuture polled after completion")(
            ));
        }
        state.waker = Some(cx.waker().clone());
        Poll::Pending
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_fix() -> BasicLocationFix {
        BasicLocationFix {
            latitude: 31.2304,
            longitude: 121.4737,
            altitude: 12.5,
            accuracy: 8.0,
            speed: 4.5,
            direction: 90.0,
            time_for_fix: 1_700_000_000_000,
            altitude_accuracy: 3.0,
            speed_accuracy: 0.5,
            direction_accuracy: 5.0,
        }
    }

    #[test]
    fn accuracy_maps_to_expected_locationkit_scene_and_interval() {
        assert_eq!(
            request_policy(AccuracyLevel::Best),
            RequestPolicy {
                scene: RequestScene::Navigation,
                interval_secs: 1,
            }
        );
        assert_eq!(
            request_policy(AccuracyLevel::High),
            RequestPolicy {
                scene: RequestScene::Sport,
                interval_secs: 1,
            }
        );
        assert_eq!(
            request_policy(AccuracyLevel::Balanced),
            RequestPolicy {
                scene: RequestScene::DailyLifeService,
                interval_secs: 5,
            }
        );
        assert_eq!(
            request_policy(AccuracyLevel::Low),
            RequestPolicy {
                scene: RequestScene::LowPowerConsumption,
                interval_secs: 10,
            }
        );
    }

    #[test]
    fn normalizes_complete_and_partial_fixes_without_synthetic_zeros() {
        let full = normalize_fix(sample_fix(), 999.0).unwrap();
        assert_eq!(full.latitude, 31.2304);
        assert_eq!(full.longitude, 121.4737);
        assert_eq!(full.accuracy, 8.0);
        assert_eq!(full.altitude, Some(12.5));
        assert_eq!(full.altitude_accuracy, Some(3.0));
        assert_eq!(full.speed, Some(4.5));
        assert_eq!(full.heading, Some(90.0));
        assert_eq!(full.timestamp, 1_700_000_000_000.0);

        // Zeroed optional fields without accuracies become None; non-positive time uses fallback.
        let minimal = normalize_fix(
            BasicLocationFix {
                latitude: 0.0,
                longitude: 0.0,
                altitude: 0.0,
                accuracy: 25.0,
                speed: 0.0,
                direction: 0.0,
                time_for_fix: 0,
                altitude_accuracy: 0.0,
                speed_accuracy: 0.0,
                direction_accuracy: 0.0,
            },
            1_700_000_123_456.0,
        )
        .unwrap();
        assert_eq!(minimal.altitude, None);
        assert_eq!(minimal.altitude_accuracy, None);
        assert_eq!(minimal.speed, None);
        assert_eq!(minimal.heading, None);
        assert_eq!(minimal.timestamp, 1_700_000_123_456.0);

        // A stationary device (`speed == Some(0.0)`) knows no heading, even when
        // direction accuracy is positive; known sea-level altitude and zero speed stay Some.
        let stationary = normalize_fix(
            BasicLocationFix {
                latitude: 37.7749,
                longitude: -122.4194,
                altitude: 0.0,
                accuracy: 5.0,
                speed: 0.0,
                direction: 0.0,
                time_for_fix: 42,
                altitude_accuracy: 2.0,
                speed_accuracy: 0.1,
                direction_accuracy: 4.0,
            },
            0.0,
        )
        .unwrap();
        assert_eq!(stationary.altitude, Some(0.0));
        assert_eq!(stationary.altitude_accuracy, Some(2.0));
        assert_eq!(stationary.speed, Some(0.0));
        assert_eq!(stationary.heading, None);

        // True-north heading (`0.0`) is preserved when speed is positive or unknown.
        let moving_north = normalize_fix(
            BasicLocationFix {
                speed: 1.5,
                direction: 0.0,
                direction_accuracy: 4.0,
                ..sample_fix()
            },
            0.0,
        )
        .unwrap();
        assert_eq!(moving_north.speed, Some(1.5));
        assert_eq!(moving_north.heading, Some(0.0));

        let unknown_speed_north = normalize_fix(
            BasicLocationFix {
                speed: 0.0,
                speed_accuracy: 0.0,
                direction: 0.0,
                direction_accuracy: 4.0,
                ..sample_fix()
            },
            0.0,
        )
        .unwrap();
        assert_eq!(unknown_speed_north.speed, None);
        assert_eq!(unknown_speed_north.heading, Some(0.0));

        // Non-zero altitude/speed/heading without accuracies remain Some; out-of-range fields drop.
        let without_accs = normalize_fix(
            BasicLocationFix {
                latitude: -90.0,
                longitude: 180.0,
                altitude: -15.0,
                accuracy: 0.0,
                speed: 2.2,
                direction: 360.0,
                time_for_fix: -1,
                altitude_accuracy: 0.0,
                speed_accuracy: 0.0,
                direction_accuracy: 0.0,
            },
            5000.0,
        )
        .unwrap();
        assert_eq!(without_accs.altitude, Some(-15.0));
        assert_eq!(without_accs.altitude_accuracy, None);
        assert_eq!(without_accs.speed, Some(2.2));
        assert_eq!(without_accs.heading, Some(360.0));
        assert_eq!(without_accs.timestamp, 5000.0);

        // Non-finite optional fields are dropped cleanly.
        let bad_optionals = normalize_fix(
            BasicLocationFix {
                latitude: 10.0,
                longitude: 20.0,
                altitude: f64::NAN,
                accuracy: 10.0,
                speed: -1.0,
                direction: 361.0,
                time_for_fix: 100,
                altitude_accuracy: 5.0,
                speed_accuracy: f64::INFINITY,
                direction_accuracy: 2.0,
            },
            0.0,
        )
        .unwrap();
        assert_eq!(bad_optionals.altitude, None);
        assert_eq!(bad_optionals.altitude_accuracy, None);
        assert_eq!(bad_optionals.speed, None);
        assert_eq!(bad_optionals.heading, None);
    }

    #[test]
    fn rejects_invalid_coordinates_or_negative_accuracy() {
        for bad in [
            BasicLocationFix {
                latitude: 90.1,
                ..sample_fix()
            },
            BasicLocationFix {
                latitude: -90.1,
                ..sample_fix()
            },
            BasicLocationFix {
                latitude: f64::NAN,
                ..sample_fix()
            },
            BasicLocationFix {
                longitude: 180.1,
                ..sample_fix()
            },
            BasicLocationFix {
                longitude: f64::NEG_INFINITY,
                ..sample_fix()
            },
            BasicLocationFix {
                accuracy: -0.1,
                ..sample_fix()
            },
            BasicLocationFix {
                accuracy: f64::NAN,
                ..sample_fix()
            },
        ] {
            assert_eq!(normalize_fix(bad, 1.0), None);
        }
    }

    #[test]
    fn maps_locationkit_result_codes() {
        assert_eq!(map_result_code(LOCATION_SUCCESS), Ok(()));
        assert_eq!(
            map_result_code(LOCATION_PERMISSION_DENIED).unwrap_err().0,
            LocationErrorKind::Denied
        );
        assert_eq!(
            map_result_code(LOCATION_NOT_SUPPORTED).unwrap_err().0,
            LocationErrorKind::Unavailable
        );
        let (kind, msg) = map_result_code(LOCATION_SWITCH_OFF).unwrap_err();
        assert_eq!(kind, LocationErrorKind::PositionUnavailable);
        assert!(msg.contains("location is off"), "{msg}");
        assert_eq!(
            map_result_code(LOCATION_SERVICE_UNAVAILABLE).unwrap_err().0,
            LocationErrorKind::PositionUnavailable
        );
        assert_eq!(
            map_result_code(LOCATION_INVALID_PARAM).unwrap_err().0,
            LocationErrorKind::PositionUnavailable
        );
        assert_eq!(
            map_result_code(999_999).unwrap_err().0,
            LocationErrorKind::PositionUnavailable
        );
    }

    #[test]
    fn resolves_authorization_with_authoritative_status_and_fallback() {
        use SystemPermissionStatus as S;

        // Fallback path when system status is Unknown.
        assert_eq!(
            resolve_authorization(false, false, S::Unknown, false),
            AuthorizationState::NotDetermined
        );
        assert_eq!(
            resolve_authorization(false, false, S::Unknown, true),
            AuthorizationState::Denied
        );
        // Authoritative NotDetermined overrides sticky asked=true (e.g. "Ask each time").
        assert_eq!(
            resolve_authorization(false, false, S::NotDetermined, true),
            AuthorizationState::NotDetermined
        );
        assert_eq!(
            resolve_authorization(false, false, S::Denied, false),
            AuthorizationState::Denied
        );
        assert_eq!(
            resolve_authorization(false, false, S::Restricted, false),
            AuthorizationState::Restricted
        );
        // Live APPROXIMATELY_LOCATION grant yields WhenInUse / Always.
        assert_eq!(
            resolve_authorization(true, false, S::Denied, true),
            AuthorizationState::WhenInUse
        );
        assert_eq!(
            resolve_authorization(true, true, S::Granted, true),
            AuthorizationState::Always
        );
        // Background alone without APPROXIMATELY_LOCATION cannot locate.
        assert_eq!(
            resolve_authorization(false, true, S::Unknown, false),
            AuthorizationState::NotDetermined
        );
        assert_eq!(
            resolve_authorization(false, true, S::Unknown, true),
            AuthorizationState::Denied
        );

        // Wire parsing and u8 round-trip.
        for (wire, status) in [
            (Some("notDetermined"), S::NotDetermined),
            (Some("denied"), S::Denied),
            (Some("restricted"), S::Restricted),
            (Some("granted"), S::Granted),
            (Some("invalid"), S::Unknown),
            (None, S::Unknown),
        ] {
            assert_eq!(S::parse(wire), status);
            assert_eq!(S::from_u8(status.as_u8()), status);
        }
    }

    #[test]
    fn bounds_overflow_prone_timeouts() {
        assert_eq!(safe_timeout(None), None);
        assert_eq!(
            safe_timeout(Some(Duration::from_secs(30))),
            Some(Duration::from_secs(30))
        );
        assert_eq!(safe_timeout(Some(Duration::MAX)), None);
        assert_eq!(safe_timeout(Some(Duration::from_secs(u64::MAX))), None);
    }

    #[test]
    fn native_lifecycle_handles_stop_before_and_after_install() {
        let mut normal = NativeLifecycle::default();
        assert!(!normal.is_stopped());
        assert_eq!(normal.install(42u32), Ok(()));
        assert_eq!(normal.stop(), Some(42));
        assert!(normal.is_stopped());
        assert_eq!(normal.stop(), None);

        // Stop racing ahead of install forces immediate caller teardown.
        let mut raced = NativeLifecycle::default();
        assert_eq!(raced.stop(), None);
        assert!(raced.is_stopped());
        assert_eq!(raced.install(77u32), Err(77));
        assert_eq!(raced.stop(), None);
    }

    #[test]
    fn permission_waiters_coalesce_cancel_complete_and_isolate_sessions() {
        let mut waiters = PermissionWaiters::<u32>::default();
        let (w1, act1) = waiters.enqueue(10, 1);
        assert_eq!(act1, PermissionEnqueue::Dispatch(1));
        let (w2, act2) = waiters.enqueue(10, 2);
        assert_eq!(act2, PermissionEnqueue::Coalesced);

        // Cancelling a timed-out waiter drops it immediately while keeping the
        // open dialog in flight for other waiters.
        assert_eq!(waiters.cancel_waiter(w1), Some(1));
        assert_eq!(waiters.cancel_waiter(w1), None);
        let (_w3, act3) = waiters.enqueue(10, 3);
        assert_eq!(act3, PermissionEnqueue::Coalesced);

        // Stale key is ignored; closing another session does not disturb session 10.
        assert!(waiters.complete(99).is_empty());
        assert!(waiters.close_host_session(20).is_empty());
        assert_eq!(waiters.complete(1), vec![2, 3]);
        assert!(waiters.complete(1).is_empty());
        assert_eq!(waiters.cancel_waiter(w2), None);

        // Closing the hosting session wakes all waiters on that prompt.
        let (_, act4) = waiters.enqueue(20, 4);
        assert_eq!(act4, PermissionEnqueue::Dispatch(2));
        let (_, act5) = waiters.enqueue(20, 5);
        assert_eq!(act5, PermissionEnqueue::Coalesced);
        assert_eq!(waiters.close_host_session(20), vec![4, 5]);

        // Dispatch failure wakes both the initial caller and any coalesced waiters.
        let (_, act6) = waiters.enqueue(30, 6);
        assert_eq!(act6, PermissionEnqueue::Dispatch(3));
        let (_, act7) = waiters.enqueue(30, 7);
        assert_eq!(act7, PermissionEnqueue::Coalesced);
        assert_eq!(waiters.fail_dispatch(3), vec![6, 7]);
    }

    #[test]
    fn once_future_resolves_on_send_and_on_dropped_sender() {
        let (tx, mut rx) = OnceFuture::channel(|| PromptOutcome::PromptFailed);
        let mut cx = Context::from_waker(Waker::noop());
        assert_eq!(Pin::new(&mut rx).poll(&mut cx), Poll::Pending);
        tx.send(PromptOutcome::Completed);
        assert_eq!(
            Pin::new(&mut rx).poll(&mut cx),
            Poll::Ready(PromptOutcome::Completed)
        );

        let (tx2, mut rx2) = OnceFuture::channel(|| PromptOutcome::PromptFailed);
        drop(tx2);
        assert_eq!(
            Pin::new(&mut rx2).poll(&mut cx),
            Poll::Ready(PromptOutcome::PromptFailed)
        );
    }
}
