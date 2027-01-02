//! Speech recognition bridge on HarmonyOS.

#[cfg(feature = "speech")]
mod registry;

#[cfg(feature = "speech")]
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(feature = "speech")]
static SPEECH_AVAILABLE: AtomicBool = AtomicBool::new(false);

pub(crate) fn on_session_created(speech_available: bool) {
    #[cfg(feature = "speech")]
    {
        if speech_available {
            SPEECH_AVAILABLE.store(true, Ordering::Release);
        }
        extra::register_once();
    }
    #[cfg(not(feature = "speech"))]
    let _ = speech_available;
}

pub(crate) fn on_session_closed(host_session_id: u32) {
    #[cfg(feature = "speech")]
    extra::on_session_closed(host_session_id);
    #[cfg(not(feature = "speech"))]
    let _ = host_session_id;
}

pub(crate) fn handle_event(key: u32, event: crate::services::system::SystemEvent) {
    #[cfg(feature = "speech")]
    extra::handle_event(key, event);
    #[cfg(not(feature = "speech"))]
    let _ = (key, event);
}

#[cfg(feature = "speech")]
mod extra {
    use std::sync::{Arc, LazyLock, Mutex, Once, Weak, atomic::Ordering};

    use nsh_extra::speech::{
        SpeechBackend, SpeechControl, SpeechError, SpeechRequest, SpeechSink, set_backend,
    };

    use super::{
        SPEECH_AVAILABLE,
        registry::{SpeechErrorKind, SpeechRegistry, SpeechSinkAdapter, SpeechWireEvent},
    };
    use crate::{
        app::session::{self, HostCommand, Services},
        services::system::SystemEvent,
    };

    static REGISTER: Once = Once::new();
    static REGISTRY: LazyLock<Mutex<SpeechRegistry<SpeechSink>>> = LazyLock::new(Mutex::default);

    fn map_error(kind: SpeechErrorKind) -> SpeechError {
        match kind {
            SpeechErrorKind::NotAllowed => SpeechError::NotAllowed,
            SpeechErrorKind::NoSpeech => SpeechError::NoSpeech,
            SpeechErrorKind::AudioCapture => SpeechError::AudioCapture,
            SpeechErrorKind::Network => SpeechError::Network,
            SpeechErrorKind::LanguageNotSupported => SpeechError::LanguageNotSupported,
            SpeechErrorKind::Unavailable => SpeechError::Unavailable,
            SpeechErrorKind::Failed => SpeechError::Failed,
        }
    }

    impl SpeechSinkAdapter for SpeechSink {
        fn on_start(&self) {
            self.start();
        }

        fn on_result(&self, text: String, is_final: bool) {
            self.result(text, is_final);
        }

        fn on_end(&self, error: Option<SpeechErrorKind>) {
            self.end(error.map(map_error));
        }
    }

    struct NoopControl;
    impl SpeechControl for NoopControl {
        fn stop(&mut self) {}
        fn abort(&mut self) {}
    }

    struct HarmonySpeechControl {
        host: Weak<Services>,
        key: u32,
        stopped: bool,
        aborted: bool,
    }

    impl SpeechControl for HarmonySpeechControl {
        fn stop(&mut self) {
            if self.stopped || self.aborted {
                return;
            }
            self.stopped = true;
            if let Some(host) = self.host.upgrade() {
                let _ = host.send_host_command(HostCommand {
                    kind: "speech-stop".into(),
                    open_id: Some(self.key),
                    ..Default::default()
                });
            }
        }

        fn abort(&mut self) {
            if self.aborted {
                return;
            }
            self.aborted = true;
            let was_active = REGISTRY
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .abort(self.key);
            if was_active && let Some(host) = self.host.upgrade() {
                let _ = host.send_host_command(HostCommand {
                    kind: "speech-abort".into(),
                    open_id: Some(self.key),
                    ..Default::default()
                });
            }
        }
    }

    struct HarmonySpeechBackend;

    impl SpeechBackend for HarmonySpeechBackend {
        fn available(&self) -> bool {
            SPEECH_AVAILABLE.load(Ordering::Acquire) && session::any_active_session(false).is_ok()
        }

        fn start(&self, request: SpeechRequest, events: SpeechSink) -> Box<dyn SpeechControl> {
            if !SPEECH_AVAILABLE.load(Ordering::Acquire) {
                events.end(Some(SpeechError::Unavailable));
                return Box::new(NoopControl);
            }
            let host = match session::any_active_session(true) {
                Ok(host) => host,
                Err(_) => {
                    events.end(Some(SpeechError::Unavailable));
                    return Box::new(NoopControl);
                }
            };
            let key = REGISTRY
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(host.session_id(), events);
            let send_result = host.send_host_command(HostCommand {
                kind: "speech-start".into(),
                open_id: Some(key),
                text: request.lang,
                enabled: Some(request.interim),
                ..Default::default()
            });
            if send_result.is_err() {
                REGISTRY.lock().unwrap_or_else(|e| e.into_inner()).deliver(
                    key,
                    SpeechWireEvent::End {
                        error: Some(SpeechErrorKind::Unavailable),
                    },
                );
                return Box::new(NoopControl);
            }
            Box::new(HarmonySpeechControl {
                host: Arc::downgrade(&host),
                key,
                stopped: false,
                aborted: false,
            })
        }
    }

    pub(super) fn register_once() {
        REGISTER.call_once(|| {
            set_backend(Some(Arc::new(HarmonySpeechBackend)));
        });
    }

    pub(super) fn on_session_closed(host_session_id: u32) {
        REGISTRY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .close_host_session(host_session_id);
    }

    pub(super) fn handle_event(key: u32, event: SystemEvent) {
        let Some(wire) = SpeechWireEvent::from_parts(
            event.phase.as_deref(),
            event.text,
            event.is_final,
            event.error.as_deref(),
        ) else {
            return;
        };
        REGISTRY
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .deliver(key, wire);
    }
}
