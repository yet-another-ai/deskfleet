use parking_lot::{Condvar, Mutex};
use std::os::fd::AsFd;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use x11rb::connection::Connection;
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::{ConnectionExt as _, ImageFormat, VisualClass};
use x11rb::rust_connection::RustConnection;

use crate::{Error, Result, Source, display, pixels, platform, shm::SharedImage};

#[derive(Debug)]
pub struct VideoFrame {
    pub width: u32,
    pub height: u32,
    pub timestamp_ns: u64,
    pub pixels: Vec<u8>,
}

#[derive(Default)]
struct State {
    latest: Option<VideoFrame>,
    error: Option<Error>,
    stopped: bool,
}

#[derive(Default)]
struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

/// A producer owns the X connection and replaces one queued frame. Blocking X
/// requests never run in the bounded/zero-timeout consumer poll.
pub struct Capture {
    shared: Arc<Shared>,
    worker: Mutex<Option<JoinHandle<()>>>,
    socket: socket2::Socket,
}

impl Capture {
    /// Check stream state without consuming the pending frame.
    pub fn start(&self) -> Result<()> {
        let state = self.shared.state.lock();
        if state.stopped {
            return Err(Error::Stopped);
        }
        state.error.clone().map_or(Ok(()), Err)
    }

    pub fn new(source_id: u32, fps: f64, show_cursor: bool) -> Result<Self> {
        if !fps.is_finite() || !(1.0..=1000.0).contains(&fps) {
            return Err(Error::Unavailable("invalid X11 capture frame rate".into()));
        }
        let (connection, deadline) = display::connect_with_deadline()?;
        let source = deadline.finish(display::select(&connection, source_id))?;
        let format = deadline.finish(prepare(&connection, &source, show_cursor))?;
        drop(deadline);
        let shared = Arc::new(Shared::default());
        let socket = socket2::Socket::from(
            connection
                .stream()
                .as_fd()
                .try_clone_to_owned()
                .map_err(platform)?,
        );
        let worker_shared = Arc::clone(&shared);
        let worker = thread::Builder::new()
            .name("deskfleet-x11-capture".into())
            .spawn(move || {
                let result = produce(
                    &connection,
                    &source,
                    format,
                    show_cursor,
                    fps,
                    &worker_shared,
                );
                if let Err(error) = result {
                    let mut state = worker_shared.state.lock();
                    state.latest = None;
                    state.error = Some(error);
                    worker_shared.changed.notify_all();
                }
            })
            .map_err(platform)?;
        Ok(Self {
            shared,
            worker: Mutex::new(Some(worker)),
            socket,
        })
    }

    pub fn next_frame(&self, timeout: Duration) -> Result<Option<VideoFrame>> {
        let mut state = self.shared.state.lock();
        self.shared.changed.wait_while_for(
            &mut state,
            |state| !state.stopped && state.error.is_none() && state.latest.is_none(),
            timeout,
        );
        if state.stopped {
            return Err(Error::Stopped);
        }
        if let Some(error) = &state.error {
            return Err(error.clone());
        }
        Ok(state.latest.take())
    }

    pub fn stop(&self) -> Result<()> {
        {
            let mut state = self.shared.state.lock();
            state.stopped = true;
            state.latest = None;
            self.shared.changed.notify_all();
        }
        // Wake a producer waiting for an X reply before joining it. The clone
        // shares the transport, so shutdown also interrupts its original fd.
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
        if let Some(worker) = self.worker.lock().take() {
            worker
                .join()
                .map_err(|_| Error::Platform("X11 capture worker panicked".into()))?;
        }
        Ok(())
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        if let Err(error) = self.stop() {
            tracing::warn!(%error, "X11 capture cleanup failed");
        }
    }
}

fn produce(
    connection: &RustConnection,
    source: &Source,
    format: pixels::Format,
    show_cursor: bool,
    fps: f64,
    shared: &Shared,
) -> Result<()> {
    let start = Instant::now();
    let period = Duration::from_secs_f64(1.0 / fps);
    let mut shared_image = SharedImage::new(connection, source, format)
        .inspect_err(
            |error| tracing::debug!(%error, "X11 shared image unavailable, using GetImage"),
        )
        .ok();
    let mut deadline = Instant::now();
    loop {
        deadline = next_capture_deadline(deadline, Instant::now(), period);
        if shared.state.lock().stopped {
            return Ok(());
        }
        display::check_changes(connection, source)?;
        let mut pixels = read_pixels(connection, source, format, &mut shared_image)?;
        if show_cursor {
            // QueryPointer identifies the cursor's root on multi-X-screen setups;
            // XFixes coordinates alone would otherwise overlay the wrong root.
            let pointer = connection
                .query_pointer(source.root)
                .map_err(platform)?
                .reply()
                .map_err(platform)?;
            if pointer.same_screen {
                let cursor = connection
                    .xfixes_get_cursor_image()
                    .map_err(platform)?
                    .reply()
                    .map_err(platform)?;
                pixels::cursor(
                    &mut pixels,
                    source.width,
                    source.height,
                    (source.x, source.y),
                    &cursor,
                );
            }
        }
        display::check_changes(connection, source)?;
        let mut state = shared.state.lock();
        if state.stopped {
            return Ok(());
        }
        state.latest = Some(VideoFrame {
            width: source.width,
            height: source.height,
            timestamp_ns: start.elapsed().as_nanos().try_into().unwrap_or(u64::MAX),
            pixels,
        });
        shared.changed.notify_all();
        shared
            .changed
            .wait_while_until(&mut state, |state| !state.stopped, deadline);
        if state.stopped {
            return Ok(());
        }
    }
}

/// Keep timer wakeup latency off the frame period. After a missed period,
/// capture the current desktop once and start a fresh schedule.
fn next_capture_deadline(scheduled: Instant, actual: Instant, period: Duration) -> Instant {
    let next = scheduled + period;
    if next <= actual {
        actual + period
    } else {
        next
    }
}

fn read_pixels(
    connection: &RustConnection,
    source: &Source,
    format: pixels::Format,
    shared_image: &mut Option<SharedImage<'_>>,
) -> Result<Vec<u8>> {
    if let Some(image) = shared_image {
        match image.read(connection, source) {
            Ok(bytes) => return pixels::bgra(bytes, source.width, source.height, format),
            Err(error) => {
                tracing::debug!(%error, "X11 shared capture failed, switching to GetImage");
                *shared_image = None;
            }
        }
    }
    let image = connection
        .get_image(
            ImageFormat::Z_PIXMAP,
            source.root,
            source.x,
            source.y,
            source.width as u16,
            source.height as u16,
            u32::MAX,
        )
        .map_err(platform)?
        .reply()
        .map_err(platform)?;
    pixels::bgra(&image.data, source.width, source.height, format)
}

/// Shared prerequisites for default capture and read-only capability probing.
pub(crate) fn prepare(
    connection: &RustConnection,
    source: &Source,
    show_cursor: bool,
) -> Result<pixels::Format> {
    let screen = connection
        .setup()
        .roots
        .iter()
        .find(|screen| screen.root == source.root)
        .ok_or(Error::StaleSource)?;
    let visual = screen
        .allowed_depths
        .iter()
        .flat_map(|depth| &depth.visuals)
        .find(|visual| visual.visual_id == screen.root_visual)
        .ok_or_else(|| Error::Unavailable("X11 root visual is missing".into()))?;
    if visual.class != VisualClass::TRUE_COLOR {
        return Err(Error::Unavailable(
            "X11 capture requires a TrueColor root visual".into(),
        ));
    }
    let format = connection
        .setup()
        .pixmap_formats
        .iter()
        .find(|format| format.depth == screen.root_depth)
        .ok_or_else(|| Error::Unavailable("X11 root pixel format is missing".into()))?;
    let format = pixels::Format {
        bits: format.bits_per_pixel,
        scanline_pad: format.scanline_pad,
        order: connection.setup().image_byte_order,
        red: visual.red_mask,
        green: visual.green_mask,
        blue: visual.blue_mask,
    };
    if show_cursor {
        connection
            .xfixes_query_version(2, 0)
            .map_err(platform)?
            .reply()
            .map_err(platform)?;
    }
    if !matches!(format.bits, 16 | 24 | 32) || !matches!(format.scanline_pad, 8 | 16 | 32) {
        return Err(Error::Unavailable("unsupported X11 pixel layout".into()));
    }
    Ok(format)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_deadlines_absorb_wakeup_jitter_and_reset_after_stalls() {
        let start = Instant::now();
        let period = Duration::from_secs_f64(1.0 / 60.0);
        let jitter = Duration::from_micros(200);
        let mut deadline = start;
        for step in 1..=120 {
            deadline = next_capture_deadline(deadline, deadline + jitter, period);
            assert_eq!(deadline, start + period * step);
        }
        let resumed = deadline + period * 4 + jitter;
        deadline = next_capture_deadline(deadline, resumed, period);
        assert_eq!(deadline, resumed + period);
        assert_eq!(
            next_capture_deadline(deadline, deadline + jitter, period),
            resumed + period * 2
        );
    }
}
