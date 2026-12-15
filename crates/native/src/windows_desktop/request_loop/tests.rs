use std::io::Cursor;

use deskfleet_input::{InputError, InputEvent};

use super::*;

struct MemoryPipe {
    input: Cursor<Vec<u8>>,
    output: Vec<u8>,
}

impl MemoryPipe {
    fn new(requests: &[Request]) -> Self {
        let mut bytes = Vec::new();
        for request in requests {
            protocol::write_json(&mut bytes, request).unwrap();
        }
        Self {
            input: Cursor::new(bytes),
            output: Vec::new(),
        }
    }
}

impl Read for MemoryPipe {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.input.read(buffer)
    }
}

impl Write for MemoryPipe {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.output.write(buffer)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn unsupported_input_reports_an_error_and_accepts_the_next_event_on_the_same_pipe() {
    let movement = InputEvent::PointerMove { x: 0.5, y: 0.25 };
    let mut pipe = MemoryPipe::new(&[
        Request::Input {
            event: InputEvent::SecureAttention,
        },
        Request::Input {
            event: movement.clone(),
        },
        Request::Stop,
    ]);
    let mut received = Vec::new();
    serve_requests(
        &mut pipe,
        |_| Ok(()),
        |request, pipe| {
            match request {
                Request::Input {
                    event: InputEvent::SecureAttention,
                } => {
                    return Err(MediaError::Service {
                        message: InputError::Unsupported("secure attention").to_string(),
                        encoder: false,
                    }
                    .into());
                }
                Request::Input { event } => received.push(event),
                Request::Stop => {}
                _ => panic!("unexpected request"),
            }
            protocol::write_json(
                pipe,
                &Reply::Ready {
                    clipboard: None,
                    text_input_focus: None,
                },
            )
            .map_err(Failure::Transport)
        },
    )
    .unwrap();
    assert_eq!(received, [movement]);
    let mut replies = Cursor::new(pipe.output);
    assert!(matches!(
        protocol::read_json::<Reply>(&mut replies).unwrap(),
        Reply::Error { message, encoder: false } if message.contains("secure attention")
    ));
    for _ in 0..2 {
        assert!(matches!(
            protocol::read_json::<Reply>(&mut replies).unwrap(),
            Reply::Ready {
                clipboard: None,
                text_input_focus: None,
            }
        ));
    }
    assert_eq!(replies.position() as usize, replies.get_ref().len());
}

#[test]
fn capture_failure_still_ends_the_helper_before_queued_requests() {
    let mut pipe = MemoryPipe::new(&[
        Request::Poll {
            keyframe: false,
            target_bitrate_bps: None,
            video_paused: false,
        },
        Request::Stop,
    ]);
    serve_requests(
        &mut pipe,
        |_| Ok(()),
        |request, _| {
            assert!(matches!(request, Request::Poll { .. }));
            Err(MediaError::InvalidConfig("capture failed").into())
        },
    )
    .unwrap();
    let reply = protocol::read_json::<Reply>(&mut Cursor::new(pipe.output)).unwrap();
    assert!(matches!(reply, Reply::Error { message, .. } if message.contains("capture failed")));
    assert!(pipe.input.position() < pipe.input.get_ref().len() as u64);
}

#[test]
fn transport_and_session_failures_do_not_continue_or_append_error_replies() {
    let mut pipe = MemoryPipe::new(&[Request::RefreshInput, Request::Stop]);
    let failure = serve_requests(
        &mut pipe,
        |_| Ok(()),
        |_, pipe| {
            pipe.write_all(&[1, 2]).unwrap();
            Err(Failure::Transport(io::ErrorKind::BrokenPipe.into()))
        },
    )
    .unwrap_err();
    assert_eq!(failure.kind(), io::ErrorKind::BrokenPipe);
    assert_eq!(pipe.output, [1, 2]);
    assert!(pipe.input.position() < pipe.input.get_ref().len() as u64);

    let mut pipe = MemoryPipe::new(&[Request::RefreshInput, Request::Stop]);
    let failure = serve_requests(
        &mut pipe,
        |_| Err(io::ErrorKind::PermissionDenied.into()),
        |_, _| panic!("session authorization must precede execution"),
    )
    .unwrap_err();
    assert_eq!(failure.kind(), io::ErrorKind::PermissionDenied);
    assert!(pipe.output.is_empty());
}
