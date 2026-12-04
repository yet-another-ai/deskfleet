use std::ops::ControlFlow;
use std::sync::mpsc::{SyncSender, TrySendError};

use crate::AudioFrame;

// Even a continuously readable device must yield to stop and session checks.
const MAX_PACKETS_PER_POLL: usize = 16;

pub(super) fn deliver<E>(
    output: &SyncSender<AudioFrame>,
    pending: &mut Option<AudioFrame>,
    mut read: impl FnMut() -> Result<Option<AudioFrame>, E>,
) -> Result<ControlFlow<()>, E> {
    for _ in 0..MAX_PACKETS_PER_POLL {
        let frame = match pending.take() {
            Some(frame) => frame,
            None => match read()? {
                Some(frame) => frame,
                None => break,
            },
        };
        match output.try_send(frame) {
            Ok(()) => {}
            Err(TrySendError::Full(frame)) => {
                // WASAPI already released this packet. Retain it on the endpoint
                // and leave subsequent packets in WASAPI until the queue drains.
                *pending = Some(frame);
                break;
            }
            Err(TrySendError::Disconnected(_)) => return Ok(ControlFlow::Break(())),
        }
    }
    Ok(ControlFlow::Continue(()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::convert::Infallible;
    use std::sync::mpsc;

    fn frame(timestamp_ns: u64) -> AudioFrame {
        AudioFrame {
            samples: vec![0.0],
            sample_rate: 48_000,
            channels: 1,
            timestamp_ns,
        }
    }

    #[test]
    fn full_queue_retries_held_frame_before_reading_the_next_packet() {
        let (tx, rx) = mpsc::sync_channel(1);
        let mut pending = None;
        let read_count = Cell::new(0);
        let read = || {
            let sequence = read_count.get() + 1;
            read_count.set(sequence);
            Ok::<_, Infallible>(Some(frame(sequence)))
        };
        assert!(deliver(&tx, &mut pending, read).unwrap().is_continue());
        assert_eq!(read_count.get(), 2);
        assert_eq!(pending.as_ref().unwrap().timestamp_ns, 2);
        for _ in 0..4 {
            assert!(deliver(&tx, &mut pending, read).unwrap().is_continue());
        }
        assert_eq!(read_count.get(), 2);
        assert_eq!(rx.try_recv().unwrap().timestamp_ns, 1);
        assert!(deliver(&tx, &mut pending, read).unwrap().is_continue());
        assert_eq!(rx.try_recv().unwrap().timestamp_ns, 2);
        assert_eq!(pending.as_ref().unwrap().timestamp_ns, 3);

        drop(rx);
        assert!(deliver(&tx, &mut pending, read).unwrap().is_break());
        assert_eq!(read_count.get(), 3);
    }

    #[test]
    fn continuously_readable_endpoint_yields_for_shutdown_and_console_checks() {
        let (tx, rx) = mpsc::sync_channel(MAX_PACKETS_PER_POLL + 1);
        let result = deliver(&tx, &mut None, || Ok::<_, Infallible>(Some(frame(0))));
        assert!(result.unwrap().is_continue());
        assert_eq!(rx.try_iter().count(), MAX_PACKETS_PER_POLL);
    }
}
