//! GPUI pointer input. Physical keyboard capture lives in `physical_input`.
//! Local overlays consume events before this adapter.

use crate::rotation::{VideoRotation, inverse_delta, inverse_point};
use deskfleet_input::InputEvent;
use gpui::{
    Bounds, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, NavigationDirection, Pixels,
    Point, ScrollEvent, px,
};

#[derive(Default)]
pub(crate) struct Input {
    enabled: bool,
    reverse_scroll: bool,
    rotation: VideoRotation,
    buttons: u8,
    release_pending: bool,
}

impl Input {
    /// Coalesce resets at the shared keyboard/pointer forwarding boundary. A
    /// physical key can require release even when no mouse button is down.
    pub(crate) fn prepare(&mut self, event: InputEvent) -> Option<InputEvent> {
        if matches!(event, InputEvent::ReleaseAll) {
            self.buttons = 0;
            if !std::mem::take(&mut self.release_pending) {
                return None;
            }
        } else if !matches!(event, InputEvent::Clipboard { .. }) {
            self.release_pending = true;
        }
        Some(event)
    }

    /// A toolbar chord starts with its own ordered release. A separate release
    /// through Sender::send would discard earlier chords awaiting transmission.
    pub(crate) fn send_chord(
        &mut self,
        sender: &crate::input_queue::Sender,
        mut events: Vec<InputEvent>,
        clipboard: Option<InputEvent>,
    ) -> Result<(), crate::Error> {
        debug_assert_eq!(events.first(), Some(&InputEvent::ReleaseAll));
        if let Some(clipboard) = clipboard {
            events.insert(1, clipboard);
        }
        self.buttons = 0;
        self.release_pending = true;
        sender.send_sequence(events)
    }

    pub(crate) fn set_enabled(&mut self, enabled: bool) -> Option<InputEvent> {
        let was_enabled = self.enabled;
        self.enabled = enabled;
        (was_enabled && !enabled).then(|| self.release())
    }

    pub(crate) fn set_reverse_scroll(&mut self, reverse_scroll: bool) {
        self.reverse_scroll = reverse_scroll;
    }

    pub(crate) fn set_rotation(&mut self, rotation: VideoRotation) {
        self.rotation = rotation;
    }

    /// Clear remote state before local UI takes input, even while keys are held.
    pub(crate) fn release(&mut self) -> InputEvent {
        self.buttons = 0;
        InputEvent::ReleaseAll
    }

    /// Entering local UI releases captured input once. Repeated local renders
    /// must not cancel complete Hacker Keyboard chords waiting in the queue.
    pub(crate) fn release_for_local_ui(&mut self, captured_keyboard: bool) -> Option<InputEvent> {
        (captured_keyboard || self.buttons != 0).then(|| self.release())
    }

    pub(crate) fn buttons_held(&self) -> bool {
        self.buttons != 0
    }

    pub(crate) fn mouse_move(
        &mut self,
        event: &MouseMoveEvent,
        video: Bounds<Pixels>,
    ) -> Vec<InputEvent> {
        if !self.enabled {
            return Vec::new();
        }
        // Keep a captured drag alive when the pointer crosses local UI or letterbox.
        let Some(point) = normalized_point(event.position, video, self.buttons != 0) else {
            return Vec::new();
        };
        let (x, y) = inverse_point(point, self.rotation);
        vec![InputEvent::PointerMove { x, y }]
    }

    pub(crate) fn mouse_down(
        &mut self,
        event: &MouseDownEvent,
        video: Bounds<Pixels>,
    ) -> Vec<InputEvent> {
        if !self.enabled {
            return Vec::new();
        }
        let Some(point) = normalized_point(event.position, video, false) else {
            return Vec::new();
        };
        let (x, y) = inverse_point(point, self.rotation);
        let button = mouse_button(event.button);
        self.buttons |= 1 << button;
        vec![InputEvent::PointerButton {
            button,
            pressed: true,
            x,
            y,
        }]
    }

    pub(crate) fn mouse_up(
        &mut self,
        event: &MouseUpEvent,
        video: Bounds<Pixels>,
    ) -> Vec<InputEvent> {
        let button = mouse_button(event.button);
        if !self.enabled || self.buttons & (1 << button) == 0 {
            return Vec::new();
        }
        self.buttons &= !(1 << button);
        // A drag may end in the letterbox. Release its remote button there too.
        let Some(point) = normalized_point(event.position, video, true) else {
            return vec![self.release()];
        };
        let (x, y) = inverse_point(point, self.rotation);
        vec![InputEvent::PointerButton {
            button,
            pressed: false,
            x,
            y,
        }]
    }

    pub(crate) fn scroll(&mut self, event: &ScrollEvent, video: Bounds<Pixels>) -> Vec<InputEvent> {
        if !self.enabled || normalized_point(event.position, video, false).is_none() {
            return Vec::new();
        }
        let delta = event.delta.pixel_delta(px(40.));
        let (x, y) = (f64::from(delta.x), f64::from(delta.y));
        let (dx, dy) = if self.reverse_scroll {
            (x, y)
        } else {
            (-x, -y)
        };
        let (dx, dy) = inverse_delta((dx, dy), self.rotation);
        vec![InputEvent::Wheel {
            delta_x: dx.clamp(-10_000., 10_000.),
            delta_y: dy.clamp(-10_000., 10_000.),
        }]
    }
}

fn mouse_button(button: MouseButton) -> u8 {
    match button {
        MouseButton::Left => 0,
        MouseButton::Middle => 1,
        MouseButton::Right => 2,
        MouseButton::Navigate(NavigationDirection::Back) => 3,
        MouseButton::Navigate(NavigationDirection::Forward) => 4,
    }
}

fn normalized_point(
    position: Point<Pixels>,
    video: Bounds<Pixels>,
    clamp: bool,
) -> Option<(f64, f64)> {
    let width = f64::from(video.size.width);
    let height = f64::from(video.size.height);
    if width <= 0. || height <= 0. {
        return None;
    }
    let x = f64::from(position.x - video.origin.x) / width;
    let y = f64::from(position.y - video.origin.y) / height;
    if !clamp && (!(0. ..=1.).contains(&x) || !(0. ..=1.).contains(&y)) {
        return None;
    }
    Some((x.clamp(0., 1.), y.clamp(0., 1.)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{ScrollDelta, point, size};

    fn active() -> Input {
        let mut input = Input::default();
        input.set_enabled(true);
        input
    }

    fn video() -> Bounds<Pixels> {
        // A 16:9 image letterboxed in an 800×600 logical-pixel window.
        Bounds::new(point(px(0.), px(75.)), size(px(800.), px(450.)))
    }

    #[tokio::test]
    async fn local_ui_updates_preserve_complete_hacker_chords_in_the_session_queue() {
        let mut input = active();
        let (sender, mut receiver) = crate::input_queue::channel();
        let held = InputEvent::Key {
            code: "AltLeft".into(),
            pressed: true,
            repeat: false,
        };
        sender.send(input.prepare(held).unwrap()).unwrap();
        // Opening local UI cancels a captured physical press before a new chord.
        let release = input.release_for_local_ui(true).unwrap();
        sender.send(input.prepare(release).unwrap()).unwrap();
        let chord = crate::nsh_keyboard::chord_events(&["ControlLeft", "Tab"]);
        let clipboard = InputEvent::Clipboard {
            text: "local".into(),
        };
        input.send_chord(&sender, chord.clone(), None).unwrap();
        input
            .send_chord(&sender, chord.clone(), Some(clipboard.clone()))
            .unwrap();
        // FrameReady, layout updates, and pointer motion inside the keyboard
        // leave physical capture disabled while the session drains the chord.
        for _ in 0..100 {
            if let Some(event) = input.release_for_local_ui(false) {
                sender.send(input.prepare(event).unwrap()).unwrap();
            }
        }
        drop(sender);
        let mut expected = vec![InputEvent::ReleaseAll];
        expected.extend(chord.clone());
        expected.extend([InputEvent::ReleaseAll, clipboard]);
        expected.extend(chord.into_iter().skip(1));
        for event in expected {
            assert_eq!(receiver.recv().await.unwrap(), Some(event));
        }
        assert_eq!(receiver.recv().await.unwrap(), None);
    }

    #[test]
    fn local_ui_releases_a_remote_drag_without_physical_keyboard_capture() {
        let mut input = active();
        input.mouse_down(
            &MouseDownEvent {
                position: point(px(400.), px(300.)),
                ..Default::default()
            },
            video(),
        );
        assert_eq!(
            input.release_for_local_ui(false),
            Some(InputEvent::ReleaseAll)
        );
        assert_eq!(input.release_for_local_ui(false), None);
    }

    #[test]
    fn release_clears_buttons_before_local_ui_takes_input() {
        let mut input = active();
        let press = MouseDownEvent {
            position: point(px(400.), px(300.)),
            ..Default::default()
        };
        input.mouse_down(&press, video());
        assert_eq!(input.release(), InputEvent::ReleaseAll);
        assert!(
            input
                .mouse_up(
                    &MouseUpEvent {
                        position: press.position,
                        ..Default::default()
                    },
                    video()
                )
                .is_empty()
        );
        assert_eq!(input.set_enabled(false), Some(InputEvent::ReleaseAll));
        assert!(input.mouse_down(&press, video()).is_empty());
        assert_eq!(input.set_enabled(false), None);
    }

    #[test]
    fn repeated_local_hover_releases_physical_input_once_until_remote_input_resumes() {
        let mut input = active();
        let key = InputEvent::Key {
            code: "ControlRight".into(),
            pressed: true,
            repeat: false,
        };
        assert_eq!(input.prepare(key.clone()), Some(key.clone()));
        let mut sent = Vec::new();
        for _ in 0..100 {
            let release = input.release();
            sent.extend(input.prepare(release));
        }
        assert_eq!(sent, [InputEvent::ReleaseAll]);
        // Resume restores a held physical modifier before the next click.
        assert_eq!(input.prepare(key.clone()), Some(key));
        let press = MouseDownEvent {
            position: point(px(400.), px(300.)),
            ..Default::default()
        };
        for event in input.mouse_down(&press, video()) {
            assert!(input.prepare(event).is_some());
        }
        let release = input.release();
        assert_eq!(input.prepare(release), Some(InputEvent::ReleaseAll));
        assert!(
            input
                .mouse_up(
                    &MouseUpEvent {
                        position: press.position,
                        ..Default::default()
                    },
                    video()
                )
                .is_empty()
        );
        let release = input.release();
        assert_eq!(input.prepare(release), None);
    }

    #[test]
    fn letterbox_rejects_presses_but_releases_a_remote_drag() {
        let mut input = active();
        assert!(
            input
                .mouse_down(
                    &MouseDownEvent {
                        position: point(px(400.), px(10.)),
                        ..Default::default()
                    },
                    video()
                )
                .is_empty()
        );
        assert_eq!(
            input.mouse_move(
                &MouseMoveEvent {
                    position: point(px(400.), px(300.)),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::PointerMove { x: 0.5, y: 0.5 }]
        );
        assert_eq!(
            input.mouse_down(
                &MouseDownEvent {
                    position: point(px(400.), px(300.)),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::PointerButton {
                button: 0,
                pressed: true,
                x: 0.5,
                y: 0.5
            }]
        );
        assert_eq!(
            input.mouse_up(
                &MouseUpEvent {
                    position: point(px(400.), px(10.)),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::PointerButton {
                button: 0,
                pressed: false,
                x: 0.5,
                y: 0.
            }]
        );
    }

    #[test]
    fn captured_drag_clamps_motion_outside_the_video() {
        let mut input = active();
        input.mouse_down(
            &MouseDownEvent {
                position: point(px(400.), px(300.)),
                ..Default::default()
            },
            video(),
        );
        assert!(input.buttons_held());
        assert_eq!(
            input.mouse_move(
                &MouseMoveEvent {
                    position: point(px(400.), px(10.)),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::PointerMove { x: 0.5, y: 0. }]
        );
        input.mouse_up(
            &MouseUpEvent {
                position: point(px(400.), px(10.)),
                ..Default::default()
            },
            video(),
        );
        assert!(!input.buttons_held());
        assert!(
            input
                .mouse_move(
                    &MouseMoveEvent {
                        position: point(px(400.), px(10.)),
                        ..Default::default()
                    },
                    video()
                )
                .is_empty()
        );
    }

    #[test]
    fn wheel_uses_logical_pixels_and_remote_scroll_direction() {
        let mut input = active();
        assert_eq!(
            input.scroll(
                &ScrollEvent {
                    position: point(px(400.), px(300.)),
                    delta: ScrollDelta::Pixels(point(px(2.), px(-12.))),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::Wheel {
                delta_x: -2.,
                delta_y: 12.
            }]
        );
        assert_eq!(
            input.scroll(
                &ScrollEvent {
                    position: point(px(400.), px(300.)),
                    delta: ScrollDelta::Lines(point(1., -2.)),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::Wheel {
                delta_x: -40.,
                delta_y: 80.
            }]
        );
        input.set_reverse_scroll(true);
        assert_eq!(
            input.scroll(
                &ScrollEvent {
                    position: point(px(400.), px(300.)),
                    delta: ScrollDelta::Pixels(point(px(2.), px(-12.))),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::Wheel {
                delta_x: 2.,
                delta_y: -12.
            }]
        );
        assert_eq!(
            input.scroll(
                &ScrollEvent {
                    position: point(px(400.), px(300.)),
                    delta: ScrollDelta::Lines(point(1., -2.)),
                    ..Default::default()
                },
                video()
            ),
            vec![InputEvent::Wheel {
                delta_x: 40.,
                delta_y: -80.
            }]
        );
    }

    #[test]
    fn pointer_and_wheel_inverse_rotate_for_all_quarter_turns() {
        let mut input = active();
        // Displayed normalized (0.25, 0.2) inside 800×450 starting at (0, 75).
        let pos = point(px(200.), px(165.));
        let wheel = ScrollEvent {
            position: point(px(400.), px(300.)),
            delta: ScrollDelta::Pixels(point(px(2.), px(-12.))),
            ..Default::default()
        };
        for (rotation, expected_pt, expected_wheel) in [
            (VideoRotation::Deg0, (0.25, 0.2), (-2., 12.)),
            (VideoRotation::Deg90, (0.2, 0.75), (12., 2.)),
            (VideoRotation::Deg180, (0.75, 0.8), (2., -12.)),
            (VideoRotation::Deg270, (0.8, 0.25), (-12., -2.)),
        ] {
            input.set_rotation(rotation);
            input.set_reverse_scroll(false);
            let close = |(x, y): (f64, f64), (ex, ey): (f64, f64)| {
                assert!((x - ex).abs() < 1e-9 && (y - ey).abs() < 1e-9);
            };
            let InputEvent::PointerMove { x, y } = input.mouse_move(
                &MouseMoveEvent {
                    position: pos,
                    ..Default::default()
                },
                video(),
            )[0] else {
                panic!("expected PointerMove");
            };
            close((x, y), expected_pt);
            input.mouse_down(
                &MouseDownEvent {
                    position: pos,
                    ..Default::default()
                },
                video(),
            );
            let InputEvent::PointerButton {
                button: 0,
                pressed: false,
                x,
                y,
            } = input.mouse_up(
                &MouseUpEvent {
                    position: point(px(200.), px(10.)),
                    ..Default::default()
                },
                video(),
            )[0]
            else {
                panic!("expected PointerButton release");
            };
            close((x, y), inverse_point((0.25, 0.), rotation));
            assert_eq!(
                input.scroll(&wheel, video()),
                vec![InputEvent::Wheel {
                    delta_x: expected_wheel.0,
                    delta_y: expected_wheel.1,
                }]
            );
            input.set_reverse_scroll(true);
            assert_eq!(
                input.scroll(&wheel, video()),
                vec![InputEvent::Wheel {
                    delta_x: -expected_wheel.0,
                    delta_y: -expected_wheel.1,
                }]
            );
        }
    }
}
