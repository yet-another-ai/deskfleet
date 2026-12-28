//! Keep ordered RPCs on the input worker and run one independent clipboard
//! read at a time on the emulator's Tokio transport.

use std::time::Duration;

use android_emulator::EmulatorClient;
use android_emulator::proto::{
    ClipData, KeyboardEvent, Touch, TouchEvent, WheelEvent, keyboard_event,
};
use deskfleet_input::{Backend, InputError, MAX_CLIPBOARD_BYTES};
use tokio::runtime::Handle;
use tokio::task::JoinSet;
use tokio::time::timeout;

use super::{CONNECT_TIMEOUT, LIVE_ORIENTATION, connect_by_id};

fn touch_dimensions(fallback_dims: (u32, u32), live_landscape: Option<bool>) -> (u32, u32) {
    let (fw, fh) = fallback_dims;
    match live_landscape {
        Some(landscape) if landscape != (fw > fh) => (fh, fw),
        _ => (fw, fh),
    }
}

const INPUT_RPC_TIMEOUT: Duration = Duration::from_secs(1);

// A timeout is ambiguous: the emulator might already have injected this
// event. Return the error without retrying the RPC.
async fn rpc<T, E: std::fmt::Display>(
    request: impl Future<Output = Result<T, E>>,
) -> Result<T, InputError> {
    timeout(INPUT_RPC_TIMEOUT, request)
        .await
        .map_err(|_| InputError::Platform("emulator input RPC timed out".into()))?
        .map_err(|e| InputError::Platform(e.to_string()))
}

#[derive(Default)]
struct Clipboard {
    read: JoinSet<Result<String, InputError>>,
    baseline: Option<String>,
}

impl Clipboard {
    fn refresh<Fut>(
        &mut self,
        runtime: &Handle,
        query: impl FnOnce() -> Fut,
    ) -> Result<Option<String>, InputError>
    where
        Fut: Future<Output = Result<String, InputError>> + Send + 'static,
    {
        let reply = self.read.try_join_next();
        if !self.read.is_empty() {
            return Ok(None);
        }
        self.read.spawn_on(query(), runtime);
        let Some(reply) = reply else {
            return Ok(None);
        };
        let text = reply.map_err(|e| InputError::Platform(e.to_string()))??;
        // The initial copy predates remote control. Learn the baseline without
        // sending it to the viewer, even if the first read was slow.
        if text.is_empty() || text.len() > MAX_CLIPBOARD_BYTES {
            self.baseline = Some(String::new());
            return Ok(None);
        }
        match &self.baseline {
            None => {
                self.baseline = Some(text);
                Ok(None)
            }
            Some(last) if last == &text => Ok(None),
            Some(_) => {
                self.baseline = Some(text.clone());
                Ok(Some(text))
            }
        }
    }

    fn written(&mut self, text: &str) {
        // Dropping the set cancels an in-flight read or discards an already
        // completed reply that still belongs to the pre-write clipboard.
        self.read = JoinSet::new();
        self.baseline = Some(text.to_owned());
    }
}

pub(crate) struct EmulatorInput {
    emulator_id: String,
    runtime: Handle,
    client: EmulatorClient,
    fallback_dims: (u32, u32),
    x: f64,
    y: f64,
    down: bool,
    clipboard: Clipboard,
}

impl EmulatorInput {
    pub(crate) fn open(emulator_id: &str, runtime: Handle) -> Result<Self, InputError> {
        let (resolved_id, mut client) = runtime
            .block_on(async { timeout(CONNECT_TIMEOUT, connect_by_id(emulator_id)).await })
            .map_err(|_| InputError::Platform("emulator input connection timed out".into()))?
            .map_err(InputError::Platform)?;
        let fallback_dims = runtime
            .block_on(rpc(client.protocol_mut().get_display_configurations(())))
            .ok()
            .and_then(|r| {
                r.into_inner()
                    .displays
                    .into_iter()
                    .find(|d| d.display == 0)
                    .map(|d| (d.width.max(2), d.height.max(2)))
            })
            .unwrap_or((1080, 2400));
        let mut input = Self {
            emulator_id: resolved_id,
            runtime,
            client,
            fallback_dims,
            x: 0.5,
            y: 0.5,
            down: false,
            clipboard: Clipboard::default(),
        };
        input.poll_clipboard()?;
        Ok(input)
    }

    fn send_touch(&mut self, pressed: bool) -> Result<(), InputError> {
        let (w, h) = touch_dimensions(
            self.fallback_dims,
            LIVE_ORIENTATION.is_landscape(&self.emulator_id),
        );
        let (x, y) = (
            (self.x.clamp(0.0, 1.0) * f64::from(w.saturating_sub(1))).round() as i32,
            (self.y.clamp(0.0, 1.0) * f64::from(h.saturating_sub(1))).round() as i32,
        );
        let req = TouchEvent {
            touches: vec![Touch {
                x,
                y,
                identifier: 0,
                pressure: if pressed { 1024 } else { 0 },
                touch_major: if pressed { 12 } else { 0 },
                touch_minor: if pressed { 12 } else { 0 },
                ..Default::default()
            }],
            display: 0,
        };
        self.runtime
            .block_on(rpc(self.client.protocol_mut().send_touch(req)))
            .map(|_| ())
    }

    fn send_phone_key(&mut self, key: &str, pressed: bool) -> Result<(), InputError> {
        let req = KeyboardEvent {
            event_type: if pressed { 0 } else { 1 },
            key: key.to_owned(),
            ..Default::default()
        };
        self.runtime
            .block_on(rpc(self.client.protocol_mut().send_key(req)))
            .map(|_| ())
    }
}

impl Backend for EmulatorInput {
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<(), InputError> {
        (self.x, self.y) = (x, y);
        if self.down {
            self.send_touch(true)
        } else {
            Ok(())
        }
    }

    fn button(&mut self, button: u8, pressed: bool) -> Result<(), InputError> {
        match button {
            0 => {
                self.down = pressed;
                self.send_touch(pressed)
            }
            1 => self.send_phone_key("GoHome", pressed),
            2 | 3 => self.send_phone_key("GoBack", pressed),
            4 => self.send_phone_key("AppSwitch", pressed),
            _ => Ok(()),
        }
    }

    fn wheel(&mut self, dx: f64, dy: f64) -> Result<(), InputError> {
        let (wdx, wdy) = (
            (-dx * 1.2).round().clamp(-2400.0, 2400.0) as i32,
            (-dy * 1.2).round().clamp(-2400.0, 2400.0) as i32,
        );
        if wdx == 0 && wdy == 0 {
            return Ok(());
        }
        let event = WheelEvent {
            dx: wdx,
            dy: wdy,
            display: 0,
        };
        self.runtime
            .block_on(rpc(self
                .client
                .protocol_mut()
                .inject_wheel(tokio_stream::once(event))))
            .map(|_| ())
    }

    fn key(&mut self, code: &str, pressed: bool, _repeat: bool) -> Result<(), InputError> {
        let evdev = deskfleet_input::evdev_key_code(code).ok_or(InputError::UnsupportedKey)?;
        let req = KeyboardEvent {
            code_type: keyboard_event::KeyCodeType::Evdev as i32,
            event_type: if pressed { 0 } else { 1 },
            key_code: evdev as i32,
            ..Default::default()
        };
        self.runtime
            .block_on(rpc(self.client.protocol_mut().send_key(req)))
            .map(|_| ())
    }

    fn set_clipboard(&mut self, text: &str) -> Result<(), InputError> {
        self.runtime
            .block_on(rpc(self.client.protocol_mut().set_clipboard(ClipData {
                text: text.to_owned(),
            })))?;
        self.clipboard.written(text);
        Ok(())
    }

    fn clipboard_unchanged(&self) -> bool {
        // Without a host change counter a poll cannot rule out a newer copy.
        false
    }

    fn poll_clipboard(&mut self) -> Result<Option<String>, InputError> {
        self.clipboard.refresh(&self.runtime, || {
            let mut reader = self.client.protocol().clone();
            async move {
                rpc(reader.get_clipboard(()))
                    .await
                    .map(|value| value.into_inner().text)
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::pending;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn clipboard_reads_are_single_flight_and_invalidated_by_a_write() {
        let mut clipboard = Clipboard::default();
        let handle = Handle::current();
        let (dropped, cancelled) = oneshot::channel::<()>();
        let result = clipboard.refresh(&handle, || async move {
            let _sender = dropped;
            pending().await
        });
        assert_eq!(result.unwrap(), None);
        for _ in 0..100 {
            assert_eq!(clipboard.refresh(&handle, pending).unwrap(), None);
        }
        assert_eq!(clipboard.read.len(), 1);
        clipboard.written("sent");
        assert!(
            timeout(Duration::from_secs(2), cancelled)
                .await
                .unwrap()
                .is_err()
        );
        assert_eq!(
            clipboard
                .refresh(&handle, || async { Ok("old".into()) })
                .unwrap(),
            None
        );
        tokio::task::yield_now().await;
        clipboard.written("new");
        assert_eq!(
            clipboard
                .refresh(&handle, || async { Ok("fresh".into()) })
                .unwrap(),
            None
        );
        let received = timeout(Duration::from_secs(2), async {
            loop {
                tokio::task::yield_now().await;
                if let Some(value) = clipboard.refresh(&handle, pending).unwrap() {
                    break value;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(received, "fresh");
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_input_rpc_times_out_without_retrying() {
        let mut attempts = 0;
        let result = rpc(async {
            attempts += 1;
            pending::<Result<(), String>>().await
        })
        .await;
        assert!(matches!(result, Err(InputError::Platform(_))));
        assert_eq!(attempts, 1);
    }

    #[test]
    fn touch_dimensions_track_ref_counted_live_orientation() {
        let id = "input-touch-dims-emu";
        let fallback = (1080, 2400);
        assert_eq!(
            touch_dimensions(fallback, LIVE_ORIENTATION.is_landscape(id)),
            (1080, 2400)
        );

        let lease1 = LIVE_ORIENTATION.acquire(id.to_owned());
        let lease2 = LIVE_ORIENTATION.acquire(id.to_owned());
        LIVE_ORIENTATION.set_landscape(id, true);
        assert_eq!(
            touch_dimensions(fallback, LIVE_ORIENTATION.is_landscape(id)),
            (2400, 1080)
        );

        drop(lease1);
        assert_eq!(
            touch_dimensions(fallback, LIVE_ORIENTATION.is_landscape(id)),
            (2400, 1080)
        );

        drop(lease2);
        assert_eq!(
            touch_dimensions(fallback, LIVE_ORIENTATION.is_landscape(id)),
            (1080, 2400)
        );
    }
}
