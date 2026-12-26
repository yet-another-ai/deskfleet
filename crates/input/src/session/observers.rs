use std::sync::mpsc;
use std::time::Duration;

use tokio::time::timeout;

use super::*;
use crate::background_poll::{ClipboardReader, ObserverRuntime};
use crate::focus::{FocusProbe, FocusSample};

const TIMEOUT: Duration = Duration::from_secs(5);

struct ObservedInput {
    focus: FocusProbe<u64>,
    clipboard: ClipboardReader<u32>,
    events: Vec<InputEvent>,
    position: (f64, f64),
}

impl Backend for ObservedInput {
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<()> {
        self.position = (x, y);
        self.events.push(InputEvent::PointerMove { x, y });
        Ok(())
    }

    fn button(&mut self, button: u8, pressed: bool) -> Result<()> {
        if button == 0 && !pressed {
            self.focus.invalidate();
        }
        let (x, y) = self.position;
        self.events.push(InputEvent::PointerButton {
            button,
            pressed,
            x,
            y,
        });
        Ok(())
    }

    fn wheel(&mut self, delta_x: f64, delta_y: f64) -> Result<()> {
        self.events.push(InputEvent::Wheel { delta_x, delta_y });
        Ok(())
    }

    fn key(&mut self, _: &str, _: bool, _: bool) -> Result<()> {
        unreachable!()
    }

    fn poll_text_input_focus(&mut self) -> Option<TextInputFocus> {
        self.focus.poll()
    }

    fn poll_clipboard(&mut self) -> Result<Option<String>> {
        self.clipboard.poll()
    }
}

#[test]
fn blocked_observers_do_not_delay_motion_drag_wheel_or_release() {
    let runtime = ObserverRuntime::new().unwrap();
    let (started, observing) = mpsc::channel();
    let focus_started = started.clone();
    let (resume_focus, focus_gate) = mpsc::channel();
    let (resume_clipboard, clipboard_gate) = mpsc::channel();
    let focus = FocusProbe::new(&runtime, move || {
        move |revision| {
            focus_started.send(()).unwrap();
            focus_gate.recv_timeout(TIMEOUT).unwrap();
            FocusSample {
                focus: None,
                rect: Some(revision),
            }
        }
    });
    let clipboard = ClipboardReader::new(&runtime, 0, move |_| {
        started.send(()).unwrap();
        clipboard_gate.recv_timeout(TIMEOUT).unwrap();
        Ok(None)
    });
    let mut controller = Controller::new(ObservedInput {
        focus,
        clipboard,
        position: (0., 0.),
        events: Vec::new(),
    });
    assert_eq!(controller.poll_clipboard().unwrap(), None);
    assert_eq!(controller.poll_text_input_focus(), None);
    observing.recv_timeout(TIMEOUT).unwrap();
    observing.recv_timeout(TIMEOUT).unwrap();
    for _ in 0..100 {
        assert_eq!(controller.poll_clipboard().unwrap(), None);
        assert_eq!(controller.poll_text_input_focus(), None);
    }
    let down = InputEvent::PointerButton {
        button: 0,
        pressed: true,
        x: 0.1,
        y: 0.2,
    };
    let drag = InputEvent::PointerMove { x: 0.5, y: 0.6 };
    let wheel = InputEvent::Wheel {
        delta_x: 0.,
        delta_y: 20.,
    };
    for event in [
        down.clone(),
        drag.clone(),
        wheel.clone(),
        InputEvent::ReleaseAll,
    ] {
        controller.handle(event).unwrap();
    }
    assert_eq!(
        controller.backend.events,
        [
            InputEvent::PointerMove { x: 0.1, y: 0.2 },
            down,
            drag,
            wheel,
            InputEvent::PointerButton {
                button: 0,
                pressed: false,
                x: 0.5,
                y: 0.6
            },
        ]
    );
    drop(controller);
    drop(runtime);
    resume_focus.send(()).unwrap();
    resume_clipboard.send(()).unwrap();
    assert_eq!(
        observing.recv_timeout(TIMEOUT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    );
}

#[tokio::test]
async fn pre_click_focus_and_pre_write_clipboard_results_are_discarded() {
    let runtime = ObserverRuntime::new().unwrap();
    let mut focus = FocusProbe::new(&runtime, || {
        |revision| FocusSample {
            focus: Some(TextInputFocus {
                focused: true,
                secure: revision == 0,
                activated: false,
            }),
            rect: Some(revision),
        }
    });
    let mut clipboard = ClipboardReader::new(&runtime, 10, |cursor| {
        let text = cursor.to_string();
        *cursor += 1;
        Ok(Some(text))
    });
    assert_eq!(focus.poll(), None);
    assert_eq!(clipboard.poll().unwrap(), None);
    assert!(!clipboard.unchanged(11));
    focus.invalidate();
    clipboard.reset(20);
    assert!(clipboard.unchanged(20));
    let mut next = None;
    let mut copied = None;
    timeout(TIMEOUT, async {
        while next.is_none() || copied.is_none() {
            if next.is_none() {
                next = focus.poll();
            }
            if copied.is_none() {
                copied = clipboard.poll().unwrap();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(!next.unwrap().secure);
    assert_eq!(focus.rect, Some(1));
    assert_eq!(copied.as_deref(), Some("20"));
    assert!(clipboard.unchanged(21));
}
