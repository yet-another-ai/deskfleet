use std::sync::Mutex;

use deskfleet_input::Backend;

use super::*;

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
