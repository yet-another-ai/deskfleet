//! One bounded FIFO carries surface events, gestures, chords and clipboard
//! changes. Only adjacent absolute motion is replaceable. The Tokio channel
//! carries a single wakeup so a saturated sender never blocks a UI callback.

use std::collections::VecDeque;
use std::sync::Arc;

use deskfleet_input::InputEvent;
use parking_lot::Mutex;
use tokio::sync::mpsc;

use crate::{
    WindowEvent, input::PointerPhase, rotation::VideoRotation, touch_gesture::TouchContact,
};

const CAPACITY: usize = 256;

// Desktop tests exercise the actual queue without creating a native surface.
#[cfg_attr(
    not(any(target_os = "android", target_os = "ios", target_env = "ohos")),
    allow(dead_code)
)]
pub(crate) enum Command<W> {
    Pointer {
        phase: PointerPhase,
        position: (f64, f64),
    },
    Window(WindowEvent),
    SurfaceAttached {
        window: W,
        width: u32,
        height: u32,
        surface_id: u64,
    },
    SurfaceResized {
        width: u32,
        height: u32,
    },
    SurfaceDestroyed(Option<u64>),
    ViewInput(Vec<InputEvent>),
    Touch {
        kind: i32,
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
    },
    TouchFrame {
        contacts: [TouchContact; 3],
        count: u8,
        cancelled: bool,
        density: f64,
        flags: u32,
    },
    TouchReset,
    SetRotation(VideoRotation),
    ResetInput,
}

impl<W> Command<W> {
    fn replaces(&self, previous: &Self) -> bool {
        use PointerPhase::{Drag, Hover};
        match (self, previous) {
            (Self::Pointer { phase: Hover, .. }, Self::Pointer { phase: Hover, .. })
            | (Self::Touch { kind: 0, .. }, Self::Touch { kind: 0, .. })
            | (Self::SurfaceResized { .. }, Self::SurfaceResized { .. })
            | (Self::Window(WindowEvent::FrameReady), Self::Window(WindowEvent::FrameReady)) => {
                true
            }
            (
                Self::Pointer {
                    phase: Drag(mask), ..
                },
                Self::Pointer {
                    phase: Drag(old), ..
                },
            ) => mask == old,
            (Self::ViewInput(next), Self::ViewInput(old)) => matches!(
                (next.as_slice(), old.as_slice()),
                (
                    [InputEvent::PointerMove { .. }],
                    [InputEvent::PointerMove { .. }]
                )
            ),
            _ => false,
        }
    }

    fn input(&self) -> bool {
        match self {
            // The mobile bridge's close gesture is a lifecycle action.
            Self::Touch { kind: 7, .. } => false,
            Self::Pointer { .. }
            | Self::Touch { .. }
            | Self::TouchFrame { .. }
            | Self::ViewInput(_)
            | Self::TouchReset
            | Self::ResetInput => true,
            _ => false,
        }
    }
}

type Pending<W> = Arc<Mutex<VecDeque<Command<W>>>>;

#[derive(Clone)]
pub(crate) struct Sender<W> {
    pending: Pending<W>,
    ready: mpsc::Sender<()>,
}

pub(crate) struct Receiver<W> {
    pending: Pending<W>,
    ready: mpsc::Receiver<()>,
}

pub(crate) fn channel<W>() -> (Sender<W>, Receiver<W>) {
    let pending = Arc::new(Mutex::new(VecDeque::new()));
    let (ready, receiver) = mpsc::channel(1);
    (
        Sender {
            pending: Arc::clone(&pending),
            ready,
        },
        Receiver {
            pending,
            ready: receiver,
        },
    )
}

impl<W> Sender<W> {
    pub(crate) fn send(&self, command: Command<W>) -> Result<(), &'static str> {
        let mut pending = self.pending.lock();
        if self.ready.is_closed() {
            return Err("mobile render worker closed");
        }
        if pending.back().is_some_and(|back| command.replaces(back)) {
            pending.pop_back();
        }
        if pending.len() == CAPACITY {
            // Never replay an overflowing gesture or a partial chord. Keep
            // surface ownership and control state transitions in FIFO order.
            pending.retain(|item| !item.input());
            if pending.len() + 1 + usize::from(!command.input()) > CAPACITY {
                return Err("mobile render lifecycle queue is full");
            }
            pending.push_back(Command::ResetInput);
            if !command.input() {
                pending.push_back(command);
            }
        } else {
            pending.push_back(command);
        }
        drop(pending);
        match self.ready.try_send(()) {
            Ok(()) | Err(mpsc::error::TrySendError::Full(())) => Ok(()),
            Err(mpsc::error::TrySendError::Closed(())) => Err("mobile render worker closed"),
        }
    }
}

impl<W> Receiver<W> {
    pub(crate) async fn recv(&mut self) -> Option<Command<W>> {
        loop {
            if let Some(command) = self.pending.lock().pop_front() {
                return Some(command);
            }
            self.ready.recv().await?;
        }
    }
}

impl<W> Drop for Receiver<W> {
    fn drop(&mut self) {
        self.ready.close();
        // Release retained native windows even when the host still owns a sender.
        let discarded = std::mem::take(&mut *self.pending.lock());
        drop(discarded);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn motion(x: f64) -> Command<()> {
        Command::Pointer {
            phase: PointerPhase::Hover,
            position: (x, 0.),
        }
    }

    #[tokio::test]
    async fn pointer_coalescing_stops_at_key_and_button_boundaries() {
        let (tx, mut rx) = channel();
        for n in 0..10_000 {
            tx.send(motion(f64::from(n))).unwrap();
        }
        tx.send(Command::ViewInput(vec![InputEvent::Key {
            code: "KeyA".into(),
            pressed: true,
            repeat: false,
        }]))
        .unwrap();
        tx.send(motion(1.)).unwrap();
        for phase in [
            PointerPhase::Drag(1),
            PointerPhase::Drag(3),
            PointerPhase::End,
        ] {
            tx.send(Command::Pointer {
                phase,
                position: (2., 0.),
            })
            .unwrap();
        }
        drop(tx);
        assert!(matches!(
            rx.recv().await,
            Some(Command::Pointer {
                position: (9999., _),
                ..
            })
        ));
        assert!(matches!(rx.recv().await, Some(Command::ViewInput(_))));
        assert!(matches!(
            rx.recv().await,
            Some(Command::Pointer {
                position: (1., _),
                ..
            })
        ));
        for mask in [1, 3] {
            assert!(
                matches!(rx.recv().await, Some(Command::Pointer { phase: PointerPhase::Drag(buttons), .. }) if buttons == mask)
            );
        }
        assert!(matches!(
            rx.recv().await,
            Some(Command::Pointer {
                phase: PointerPhase::End,
                ..
            })
        ));
        assert!(rx.recv().await.is_none());
    }

    #[tokio::test]
    async fn lifecycle_overflow_reports_failure_and_releases_pending_windows_on_close() {
        let (tx, mut rx) = channel();
        let window = Arc::new(());
        for id in 0..CAPACITY {
            tx.send(Command::SurfaceAttached {
                window: Arc::clone(&window),
                width: 2,
                height: 2,
                surface_id: id as u64,
            })
            .unwrap();
        }
        assert!(tx.send(Command::SurfaceDestroyed(None)).is_err());
        assert!(matches!(
            rx.recv().await,
            Some(Command::SurfaceAttached { surface_id: 0, .. })
        ));
        drop(rx);
        assert_eq!(Arc::strong_count(&window), 1);
        assert!(tx.send(Command::SurfaceDestroyed(None)).is_err());
    }

    #[tokio::test]
    async fn overflow_resets_held_input_without_losing_surface_events() {
        let (tx, mut rx) = channel::<()>();
        tx.send(Command::SurfaceDestroyed(Some(7))).unwrap();
        for _ in 1..CAPACITY {
            tx.send(Command::ViewInput(vec![InputEvent::Key {
                code: "KeyB".into(),
                pressed: true,
                repeat: false,
            }]))
            .unwrap();
        }
        tx.send(Command::ViewInput(vec![InputEvent::ReleaseAll]))
            .unwrap();
        tx.send(motion(3.)).unwrap();
        assert!(matches!(
            rx.recv().await,
            Some(Command::SurfaceDestroyed(Some(7)))
        ));
        assert!(matches!(rx.recv().await, Some(Command::ResetInput)));
        assert!(matches!(
            rx.recv().await,
            Some(Command::Pointer {
                position: (3., _),
                ..
            })
        ));
        drop(rx);
        assert!(tx.send(motion(4.)).is_err());
    }
}
