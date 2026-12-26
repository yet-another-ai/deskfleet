use std::sync::Mutex;

use deskfleet_input::Backend;

use super::*;

struct BlockedPointer {
    started: Option<oneshot::Sender<()>>,
    resume: Option<oneshot::Receiver<()>>,
}

impl Backend for BlockedPointer {
    fn move_pointer(&mut self, _: f64, _: f64) -> Result<()> {
        self.started.take().unwrap().send(()).unwrap();
        self.resume.take().unwrap().blocking_recv().unwrap();
        Ok(())
    }

    fn button(&mut self, _: u8, _: bool) -> Result<()> {
        unreachable!()
    }

    fn wheel(&mut self, _: f64, _: f64) -> Result<()> {
        unreachable!()
    }

    fn key(&mut self, _: &str, _: bool, _: bool) -> Result<()> {
        unreachable!()
    }
}

#[tokio::test]
async fn revocation_cancels_waiters_but_keeps_exclusive_control_until_cleanup() {
    let _control = INPUT_TEST_LOCK.lock().await;
    let (started, entered) = oneshot::channel();
    let (resume, gate) = oneshot::channel();
    let worker = InputWorker::start_with(
        move || {
            InputSession::with_backend(|| {
                Ok(BlockedPointer {
                    started: Some(started),
                    resume: Some(gate),
                })
            })
            .map(Session::Local)
        },
        None,
    )
    .await
    .unwrap();
    let event = InputEvent::PointerMove { x: 0.25, y: 0.75 };
    let in_flight = tokio::spawn(worker.handle(event.clone()));
    entered.await.unwrap();
    let queued = tokio::spawn(worker.handle(event.clone()));
    let late = worker.handle(event);
    let cleanup = tokio::spawn(worker.stop());
    timeout(Duration::from_secs(1), async {
        assert!(in_flight.await.unwrap().is_err());
        assert!(queued.await.unwrap().is_err());
        assert!(late.await.is_err());
    })
    .await
    .unwrap();
    assert!(deskfleet_input::ControlLease::acquire().is_err());
    resume.send(()).unwrap();
    cleanup.await.unwrap().unwrap();
    assert!(deskfleet_input::ControlLease::acquire().is_ok());
}

struct TestBackend(Arc<Mutex<Vec<String>>>);

impl Backend for TestBackend {
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<()> {
        self.0.lock().unwrap().push(format!("move {x} {y}"));
        Ok(())
    }

    fn button(&mut self, button: u8, pressed: bool) -> Result<()> {
        self.0
            .lock()
            .unwrap()
            .push(format!("button {button} {pressed}"));
        match (button, pressed) {
            (2, true) => Err(InputError::Unsupported("secondary button")),
            (3, true) => Err(InputError::Platform("injection rejected".into())),
            _ => Ok(()),
        }
    }

    fn wheel(&mut self, _: f64, _: f64) -> Result<()> {
        Ok(())
    }

    fn key(&mut self, code: &str, pressed: bool, _: bool) -> Result<()> {
        self.0.lock().unwrap().push(format!("key {code} {pressed}"));
        Ok(())
    }
}

#[tokio::test]
async fn rejected_events_release_held_input_and_leave_the_worker_usable() {
    let _control = INPUT_TEST_LOCK.lock().await;
    let calls = Arc::new(Mutex::new(Vec::new()));
    let backend = TestBackend(Arc::clone(&calls));
    let worker = InputWorker::start_with(
        move || InputSession::with_backend(|| Ok(backend)).map(Session::Local),
        None,
    )
    .await
    .unwrap();
    let key = |code: &str| InputEvent::Key {
        code: code.into(),
        pressed: true,
        repeat: false,
    };
    let button = |button| InputEvent::PointerButton {
        button,
        pressed: true,
        x: 0.5,
        y: 0.5,
    };

    worker.handle(key("ControlLeft")).await.unwrap();
    assert!(matches!(
        worker.handle(button(2)).await,
        Err(InputError::Unsupported("secondary button"))
    ));
    worker.handle(key("KeyA")).await.unwrap();
    assert!(matches!(
        worker.handle(button(3)).await,
        Err(InputError::Platform(message)) if message == "injection rejected"
    ));
    assert!(matches!(
        worker.handle(button(5)).await,
        Err(InputError::InvalidEvent("unknown mouse button"))
    ));
    worker.handle(button(0)).await.unwrap();
    worker.stop().await.unwrap();

    assert_eq!(
        *calls.lock().unwrap(),
        [
            "key ControlLeft true",
            "move 0.5 0.5",
            "button 2 true",
            "key ControlLeft false",
            "key KeyA true",
            "move 0.5 0.5",
            "button 3 true",
            "key KeyA false",
            "move 0.5 0.5",
            "button 0 true",
            "button 0 false",
        ]
    );
}
