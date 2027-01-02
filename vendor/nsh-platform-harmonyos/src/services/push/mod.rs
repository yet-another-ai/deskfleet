//! Remote push notification bridge on HarmonyOS and OpenHarmony.

#[cfg(feature = "push")]
mod core;

use napi_derive_ohos::napi;

/// Typed incoming push event delivered from ArkTS (`NativePush.ets`).
#[napi(object)]
#[derive(Clone, Debug, Default)]
pub(crate) struct PushEventPayload {
    pub kind: String,
    pub token: Option<String>,
    pub id: Option<String>,
    pub thread_id: Option<String>,
    pub payload: Option<String>,
    pub error: Option<String>,
}

/// Synchronous reply returned to ArkTS for foreground presentation and
/// background completion correlation.
#[napi(object)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PushEventReply {
    pub banner: bool,
    pub list: bool,
    pub sound: bool,
    pub badge: bool,
    pub completion_id: Option<u32>,
}

impl Default for PushEventReply {
    fn default() -> Self {
        Self {
            banner: true,
            list: true,
            sound: true,
            badge: true,
            completion_id: None,
        }
    }
}

pub(crate) fn on_session_created(push_available: bool) {
    #[cfg(feature = "push")]
    extra::on_session_created(push_available);
    #[cfg(not(feature = "push"))]
    let _ = push_available;
}

pub(crate) fn on_session_closed(host_session_id: u32) {
    #[cfg(feature = "push")]
    extra::on_session_closed(host_session_id);
    #[cfg(not(feature = "push"))]
    let _ = host_session_id;
}

pub(crate) fn handle_event(event: PushEventPayload) -> PushEventReply {
    #[cfg(feature = "push")]
    {
        extra::handle_event(event)
    }
    #[cfg(not(feature = "push"))]
    {
        let _ = event;
        PushEventReply::default()
    }
}

#[cfg(feature = "push")]
mod extra {
    use std::sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    };

    use nsh_extra::push::{
        BackgroundCompletion, BackgroundResult, DeviceToken, PushProvider, RemoteNotification,
        provide_background, provide_notification, provide_registration_failure, provide_token,
        set_provider,
    };

    use super::{
        PushEventPayload, PushEventReply,
        core::{
            PushBackgroundResult, PushCompletionRegistry, PushForegroundPresentation,
            PushRegistrationTracker, PushWireEvent, format_push_error,
        },
    };
    use crate::app::session::{self, HostCommand};

    static PROVIDER_INSTALLED: AtomicBool = AtomicBool::new(false);
    static REGISTRATION: LazyLock<Mutex<PushRegistrationTracker>> = LazyLock::new(Mutex::default);
    static COMPLETIONS: LazyLock<Mutex<PushCompletionRegistry>> = LazyLock::new(Mutex::default);

    fn map_background_result(result: BackgroundResult) -> PushBackgroundResult {
        match result {
            BackgroundResult::NewData => PushBackgroundResult::NewData,
            BackgroundResult::NoData => PushBackgroundResult::NoData,
            BackgroundResult::Failed => PushBackgroundResult::Failed,
            _ => PushBackgroundResult::NoData,
        }
    }

    fn dispatch_register(no_session_message: &str) {
        let Some(host) = session::any_push_session() else {
            REGISTRATION
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .settle();
            provide_registration_failure(no_session_message);
            return;
        };
        REGISTRATION
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .begin(host.session_id());
        if let Err(err) = host.send_host_command(HostCommand {
            kind: "push-register".into(),
            ..Default::default()
        }) {
            REGISTRATION
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .settle();
            let message = format_push_error(None, Some(&err.to_string()));
            provide_registration_failure(&message);
        }
    }

    fn deliver_completion(
        preferred_session: Option<u32>,
        completion_id: u32,
        wire_result: &'static str,
    ) {
        let target = preferred_session
            .and_then(|sid| session::get(sid).ok())
            .or_else(session::any_push_session)
            .or_else(|| session::any_active_session(false).ok());
        let sent = target.is_some_and(|host| {
            host.send_host_command(HostCommand {
                kind: "push-background-complete".into(),
                open_id: Some(completion_id),
                text: Some(wire_result.to_owned()),
                ..Default::default()
            })
            .is_ok()
        });
        if !sent {
            COMPLETIONS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .defer_delivery(completion_id, wire_result);
        }
    }

    fn flush_undelivered_completions() {
        let pending = COMPLETIONS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take_undelivered();
        for (completion_id, wire_result) in pending {
            deliver_completion(None, completion_id, wire_result);
        }
    }

    struct HarmonyPushProvider;

    impl PushProvider for HarmonyPushProvider {
        fn register(&self) {
            dispatch_register("push service is unavailable");
        }
    }

    pub(super) fn on_session_created(push_available: bool) {
        if push_available || session::any_session_push_available() {
            PROVIDER_INSTALLED.store(true, Ordering::Release);
            set_provider(Some(Arc::new(HarmonyPushProvider)));
        } else if PROVIDER_INSTALLED.swap(false, Ordering::AcqRel) {
            set_provider(None);
        }
        flush_undelivered_completions();
    }

    pub(super) fn on_session_closed(host_session_id: u32) {
        COMPLETIONS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .detach_host_session(host_session_id);
        if !session::any_session_push_available()
            && PROVIDER_INSTALLED.swap(false, Ordering::AcqRel)
        {
            set_provider(None);
        }
        let needs_failover = REGISTRATION
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .on_session_closed(host_session_id);
        if needs_failover {
            dispatch_register("push host closed");
        }
    }

    pub(super) fn handle_event(event: PushEventPayload) -> PushEventReply {
        let Some(wire) = PushWireEvent::from_parts(
            &event.kind,
            event.token.as_deref(),
            event.id.as_deref(),
            event.thread_id.as_deref(),
            event.payload.as_deref(),
            event.error.as_deref(),
        ) else {
            return PushEventReply::default();
        };

        match wire {
            PushWireEvent::Token(token) => {
                REGISTRATION
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .settle();
                provide_token(DeviceToken::from_string(token));
                PushEventReply::default()
            }
            PushWireEvent::RegistrationError(message) => {
                REGISTRATION
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .settle();
                provide_registration_failure(&message);
                PushEventReply::default()
            }
            PushWireEvent::Notification {
                id,
                thread_id,
                payload,
            } => {
                let notification = RemoteNotification::new(id, thread_id, payload);
                let p = provide_notification(notification);
                let mapped = PushForegroundPresentation {
                    banner: p.banner,
                    list: p.list,
                    sound: p.sound,
                    badge: p.badge,
                };
                PushEventReply {
                    banner: mapped.banner,
                    list: mapped.list,
                    sound: mapped.sound,
                    badge: mapped.badge,
                    completion_id: None,
                }
            }
            PushWireEvent::Background {
                id,
                thread_id,
                payload,
            } => {
                let host_session_id = session::any_push_session()
                    .or_else(|| session::any_active_session(false).ok())
                    .map(|host| host.session_id());
                let completion_id = COMPLETIONS
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .allocate(host_session_id);
                let completion = BackgroundCompletion::new(move |result| {
                    let mapped = map_background_result(result);
                    let completed = COMPLETIONS
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .complete(completion_id, mapped);
                    if let Some((preferred_session, wire_result)) = completed {
                        deliver_completion(preferred_session, completion_id, wire_result);
                    }
                });
                let notification = RemoteNotification::new(id, thread_id, payload);
                provide_background(notification, completion);
                PushEventReply {
                    completion_id: Some(completion_id),
                    ..PushEventReply::default()
                }
            }
        }
    }
}
