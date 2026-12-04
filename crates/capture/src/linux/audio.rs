use std::cell::RefCell;
use std::task::Poll;
use std::time::{Duration, Instant};

use crate::{AudioFrame, CaptureError};

use super::pulse::{Connection, QUERY_TIMEOUT, REFRESH_PERIOD, Stream};

pub(super) fn supported() -> bool {
    let Ok(mut connection) = Connection::open() else {
        return false;
    };
    let deadline = Instant::now() + QUERY_TIMEOUT;
    loop {
        match connection.poll_monitor() {
            Ok(Poll::Ready(monitor)) => return monitor.is_some(),
            Ok(Poll::Pending) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(2))
            }
            _ => return false,
        }
    }
}

pub(super) struct Capture {
    rate: u32,
    channels: u16,
    epoch: Instant,
    state: RefCell<State>,
}

struct State {
    session: Option<Recording>,
    retry_at: Instant,
    stopped: bool,
}

struct Recording {
    // Drop the recording stream before releasing its PulseAudio context.
    stream: Option<Stream>,
    connection: Connection,
}

impl State {
    fn poll(&mut self, rate: u32, channels: u16) -> Result<Option<Vec<f32>>, CaptureError> {
        let session = match &mut self.session {
            Some(session) => session,
            None => self.session.insert(Recording {
                stream: None,
                connection: Connection::open()?,
            }),
        };
        session.poll(rate, channels)
    }
}

impl Recording {
    fn poll(&mut self, rate: u32, channels: u16) -> Result<Option<Vec<f32>>, CaptureError> {
        if let Poll::Ready(monitor) = self.connection.poll_monitor()?
            && self.stream.as_ref().map(|s| s.monitor.as_ref()) != monitor.as_deref()
        {
            self.stream = None;
            if let Some(name) = monitor {
                self.stream = Some(self.connection.record(name, rate, channels)?);
            }
        }
        match &self.stream {
            Some(stream) => stream.read(channels),
            None => Ok(None),
        }
    }
}

impl Capture {
    pub(super) fn new(rate: u32, channels: u16) -> Self {
        let epoch = Instant::now();
        Self {
            rate,
            channels,
            epoch,
            state: RefCell::new(State {
                session: None,
                retry_at: epoch,
                stopped: false,
            }),
        }
    }

    pub(super) fn start(&self) {
        self.state.borrow_mut().stopped = false;
    }

    pub(super) fn stop(&self) {
        let mut state = self.state.borrow_mut();
        state.stopped = true;
        state.session = None;
    }

    pub(super) fn next(&self) -> Result<AudioFrame, CaptureError> {
        loop {
            if let Some(frame) = self.try_next()? {
                return Ok(frame);
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    pub(super) fn try_next(&self) -> Result<Option<AudioFrame>, CaptureError> {
        let mut state = self.state.borrow_mut();
        if state.stopped {
            return Err(CaptureError::StreamEnded);
        }
        let now = Instant::now();
        if now < state.retry_at {
            return Ok(None);
        }
        match state.poll(self.rate, self.channels) {
            Ok(samples) => Ok(samples.map(|samples| AudioFrame {
                samples,
                channels: self.channels,
                sample_rate: self.rate,
                timestamp_ns: u64::try_from(self.epoch.elapsed().as_nanos()).unwrap_or(u64::MAX),
            })),
            Err(error) => {
                // The default device or session server may return after hotplug
                // or suspend. Keep its reconnect independent of the video path.
                tracing::debug!(%error, "desktop audio monitor unavailable");
                state.session = None;
                state.retry_at = now + REFRESH_PERIOD;
                Ok(None)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_prevents_lazy_open_or_reconnect() {
        let capture = Capture::new(48_000, 2);
        capture.stop();
        assert!(matches!(capture.try_next(), Err(CaptureError::StreamEnded)));
        assert!(matches!(capture.next(), Err(CaptureError::StreamEnded)));
    }

    #[test]
    #[ignore = "requires a private PulseAudio-compatible server playing a 440 Hz test tone on its default output"]
    fn runtime_records_stereo_tone_from_default_monitor() {
        assert!(supported(), "default output has a monitor");
        let capture = Capture::new(48_000, 2);
        let mut left = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(3);
        while left.len() < 4_800 && Instant::now() < deadline {
            if let Some(frame) = capture.try_next().unwrap() {
                assert_eq!((frame.sample_rate, frame.channels), (48_000, 2));
                for pair in frame.samples.as_chunks::<2>().0 {
                    assert!((pair[0] - pair[1]).abs() < 0.001);
                    if !left.is_empty() || pair[0].abs() > 0.01 {
                        left.push(pair[0]);
                    }
                }
            } else {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        assert!(left.len() >= 4_800, "expected at least 100 ms of tone");
        let crossings = left[..4_800]
            .windows(2)
            .filter(|w| w[0] < 0.0 && w[1] >= 0.0)
            .count();
        assert!(
            (43..=45).contains(&crossings),
            "expected 440 Hz, found {crossings} cycles in 100 ms"
        );
    }
}
