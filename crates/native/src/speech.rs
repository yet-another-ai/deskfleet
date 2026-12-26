//! Dictation on the device displaying the desktop UI, independent of team runtimes.

use std::sync::Arc;
use tokio::sync::{Mutex, mpsc};

#[cfg(target_os = "macos")]
#[path = "speech/macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "speech/windows.rs"]
mod platform;
#[cfg(not(any(target_os = "macos", windows)))]
#[path = "speech/unsupported.rs"]
mod platform;

#[derive(Debug, Clone, PartialEq)]
pub enum SpeechEventKind {
    Started,
    Result { text: String, is_final: bool },
    Level(f64),
    Error { code: &'static str, message: String },
    Ended,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpeechEvent {
    pub session_id: String,
    pub kind: SpeechEventKind,
}

// Both platforms deliver cumulative transcripts. Keep the newest committed
// text separately so a new hypothesis cannot erase the last final result.
#[derive(Default)]
struct Pending {
    started: bool,
    committed: Option<String>,
    draft: Option<String>,
    level: Option<f64>,
    error: Option<SpeechEventKind>,
    ended: bool,
}

impl Pending {
    fn update(&mut self, kind: SpeechEventKind) {
        if self.ended {
            return;
        }
        match kind {
            SpeechEventKind::Started => self.started = true,
            SpeechEventKind::Result {
                text,
                is_final: true,
            } => {
                self.committed = Some(text);
                self.draft = None;
            }
            SpeechEventKind::Result {
                text,
                is_final: false,
            } => self.draft = Some(text),
            SpeechEventKind::Level(level) => self.level = Some(level),
            error @ SpeechEventKind::Error { .. } => self.error = Some(error),
            SpeechEventKind::Ended => {
                self.ended = true;
                self.level = None;
            }
        }
    }

    fn take(&mut self) -> Option<SpeechEventKind> {
        if std::mem::take(&mut self.started) {
            return Some(SpeechEventKind::Started);
        }
        if let Some(text) = self.committed.take() {
            return Some(SpeechEventKind::Result {
                text,
                is_final: true,
            });
        }
        if let Some(text) = self.draft.take() {
            return Some(SpeechEventKind::Result {
                text,
                is_final: false,
            });
        }
        self.level
            .take()
            .map(SpeechEventKind::Level)
            .or_else(|| self.error.take())
            .or_else(|| self.ended.then_some(SpeechEventKind::Ended))
    }
}

pub(super) struct EventSink {
    pending: Arc<parking_lot::Mutex<Pending>>,
    ready: mpsc::Sender<()>,
}

impl EventSink {
    pub(super) fn emit(&self, kind: SpeechEventKind) {
        // Native callbacks must not wait for JavaScript. A full channel already
        // guarantees that the receiver will check the updated slots.
        self.pending.lock().update(kind);
        let _ = self.ready.try_send(());
    }
}

struct Events {
    pending: Arc<parking_lot::Mutex<Pending>>,
    ready: mpsc::Receiver<()>,
    finished: bool,
}

impl Events {
    fn channel() -> (EventSink, Self) {
        let pending = Arc::default();
        let (sender, ready) = mpsc::channel(1);
        (
            EventSink {
                pending: Arc::clone(&pending),
                ready: sender,
            },
            Self {
                pending,
                ready,
                finished: false,
            },
        )
    }

    async fn next(&mut self) -> Option<SpeechEventKind> {
        while !self.finished {
            if let Some(event) = self.pending.lock().take() {
                self.finished = matches!(event, SpeechEventKind::Ended);
                return Some(event);
            }
            self.ready.recv().await?;
        }
        None
    }
}

/// One native dictation. Dropping it cancels recording and pending recognition.
pub struct Speech {
    controller: platform::Controller,
    session_id: String,
    events: Mutex<Events>,
}

impl Speech {
    pub fn start(session_id: String, locale: String) -> std::io::Result<Self> {
        let (sink, receiver) = Events::channel();
        let controller = platform::Controller::start(locale, sink)?;
        Ok(Self {
            controller,
            session_id,
            events: Mutex::new(receiver),
        })
    }

    /// Stops audio capture and lets the recognizer deliver its final result.
    pub fn stop(&self) {
        self.controller.stop();
    }

    /// Discards pending results. The event stream still receives `Ended`.
    pub fn cancel(&self) {
        self.controller.cancel();
    }

    pub async fn next_event(&self) -> Option<SpeechEvent> {
        let kind = self.events.lock().await.next().await?;
        Some(SpeechEvent {
            session_id: self.session_id.clone(),
            kind,
        })
    }
}

/// Checks installed recognizer support without asking for microphone access.
pub async fn supported(locale: String) -> bool {
    tokio::task::spawn_blocking(move || platform::supported(&locale))
        .await
        .unwrap_or(false)
}

/// SAPI supplies a final result for each phrase; the UI consumes a cumulative draft.
#[cfg(any(windows, test))]
#[derive(Default)]
struct Transcript {
    committed: String,
    trailing_spaces: u8,
}

/// SAPI's display attributes describe phrase boundaries without locale guesses.
#[cfg(any(windows, test))]
#[derive(Clone, Copy)]
struct PhraseSpacing {
    consume_leading: bool,
    trailing: u8,
}

#[cfg(any(windows, test))]
impl Transcript {
    fn result(&mut self, text: &str, is_final: bool, spacing: PhraseSpacing) -> String {
        let text = text.trim();
        let mut result = self.committed.clone();
        if !text.is_empty() {
            if !result.is_empty() && !spacing.consume_leading {
                result.extend(std::iter::repeat_n(' ', usize::from(self.trailing_spaces)));
            }
            result.push_str(text);
            if is_final {
                self.committed.clone_from(&result);
                self.trailing_spaces = spacing.trailing;
            }
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::{Events, PhraseSpacing, SpeechEventKind, Transcript};

    fn result(text: &str, is_final: bool) -> SpeechEventKind {
        SpeechEventKind::Result {
            text: text.to_owned(),
            is_final,
        }
    }

    #[tokio::test]
    async fn slow_reader_gets_the_latest_draft_and_level_after_the_committed_text() {
        let (sink, mut events) = Events::channel();
        sink.emit(SpeechEventKind::Started);
        sink.emit(result("obsolete", false));
        sink.emit(result("first", true));
        for i in 0..1_000 {
            sink.emit(result(&format!("first {i}"), false));
            sink.emit(SpeechEventKind::Level(f64::from(i) / 1000.0));
        }
        assert_eq!(events.next().await, Some(SpeechEventKind::Started));
        assert_eq!(events.next().await, Some(result("first", true)));
        assert_eq!(events.next().await, Some(result("first 999", false)));
        assert_eq!(events.next().await, Some(SpeechEventKind::Level(0.999)));
        sink.emit(result("first second", false));
        sink.emit(result("first second.", true));
        sink.emit(SpeechEventKind::Ended);
        sink.emit(result("late", false));
        assert_eq!(events.next().await, Some(result("first second.", true)));
        assert_eq!(events.next().await, Some(SpeechEventKind::Ended));
        assert_eq!(events.next().await, None);
    }

    #[tokio::test]
    async fn terminal_events_survive_the_producer_closing() {
        let (sink, mut events) = Events::channel();
        let error = SpeechEventKind::Error {
            code: "failed",
            message: "failed".into(),
        };
        sink.emit(result("partial", false));
        sink.emit(result("final", true));
        sink.emit(SpeechEventKind::Level(1.0));
        sink.emit(error.clone());
        sink.emit(SpeechEventKind::Ended);
        drop(sink);
        assert_eq!(events.next().await, Some(result("final", true)));
        assert_eq!(events.next().await, Some(error));
        assert_eq!(events.next().await, Some(SpeechEventKind::Ended));
        assert_eq!(events.next().await, None);
    }

    const WORD: PhraseSpacing = PhraseSpacing {
        consume_leading: false,
        trailing: 1,
    };
    const UNSEPARATED: PhraseSpacing = PhraseSpacing {
        consume_leading: false,
        trailing: 0,
    };

    #[test]
    fn phrase_hypotheses_replace_each_other_and_final_phrases_accumulate() {
        let mut transcript = Transcript::default();
        assert_eq!(transcript.result("hello", false, WORD), "hello");
        assert_eq!(transcript.result("hello world", true, WORD), "hello world");
        assert_eq!(transcript.result("next", false, WORD), "hello world next");
        assert_eq!(
            transcript.result("another phrase", true, WORD),
            "hello world another phrase"
        );
        assert_eq!(transcript.committed, "hello world another phrase");
    }

    #[test]
    fn chinese_and_japanese_phrases_do_not_gain_spaces() {
        for (first, hypothesis, final_phrase, expected) in [
            ("请检查", "新的", "最新的改动。", "请检查最新的改动。"),
            (
                "最新の",
                "変更",
                "変更を確認してください。",
                "最新の変更を確認してください。",
            ),
        ] {
            let mut transcript = Transcript::default();
            assert_eq!(transcript.result(first, true, UNSEPARATED), first);
            assert_eq!(
                transcript.result(hypothesis, false, UNSEPARATED),
                format!("{first}{hypothesis}")
            );
            assert_eq!(transcript.result(final_phrase, true, UNSEPARATED), expected);
        }
    }

    #[test]
    fn punctuation_consumes_space_and_retains_engine_sentence_spacing() {
        let mut transcript = Transcript::default();
        let punctuation = PhraseSpacing {
            consume_leading: true,
            trailing: 2,
        };
        transcript.result("hello", true, WORD);
        assert_eq!(transcript.result(".", false, punctuation), "hello.");
        // An interim punctuation hypothesis cannot change the committed separator.
        assert_eq!(transcript.result("world", false, WORD), "hello world");
        assert_eq!(transcript.result(".", true, punctuation), "hello.");
        assert_eq!(transcript.result("Next", true, WORD), "hello.  Next");
    }

    #[test]
    fn mixed_script_spacing_comes_from_the_recognizer() {
        let mut transcript = Transcript::default();
        transcript.result("请检查", true, UNSEPARATED);
        assert_eq!(transcript.result("pull", true, WORD), "请检查pull");
        assert_eq!(
            transcript.result("request", true, WORD),
            "请检查pull request"
        );
        let cjk = PhraseSpacing {
            consume_leading: true,
            trailing: 0,
        };
        assert_eq!(
            transcript.result("的改动。", true, cjk),
            "请检查pull request的改动。"
        );
        assert_eq!(
            transcript.result("", true, WORD),
            "请检查pull request的改动。"
        );
    }
}
