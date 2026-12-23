//! Unprompted multi-monitor Wayland capture backend based on `zwlr_screencopy_manager_v1` (zero `unsafe`).
//!
//! On compositors such as niri, Sway, and Hyprland that expose this protocol,
//! capture works without a ScreenCast consent dialog or GStreamer `pipewiresrc`.
use std::{
    fs::File,
    os::{fd::AsFd, unix::fs::FileExt},
    time::{Duration, Instant},
};

use parking_lot::Mutex;
use rustix::{
    event::{PollFd, PollFlags, Timespec, poll},
    fs::{MemfdFlags, memfd_create},
};
use wayland_client::{
    Connection, Dispatch, EventQueue, Proxy, QueueHandle, delegate_noop,
    globals::{GlobalListContents, registry_queue_init},
    protocol::{
        wl_buffer::WlBuffer,
        wl_output::{self, Transform, WlOutput},
        wl_registry,
        wl_shm::{self, WlShm},
        wl_shm_pool::WlShmPool,
    },
};
use wayland_protocols::xdg::xdg_output::zv1::client::{
    zxdg_output_manager_v1::ZxdgOutputManagerV1,
    zxdg_output_v1::{self, ZxdgOutputV1},
};
use wayland_protocols_wlr::screencopy::v1::client::{
    zwlr_screencopy_frame_v1::{self, ZwlrScreencopyFrameV1},
    zwlr_screencopy_manager_v1::ZwlrScreencopyManagerV1,
};

use crate::{Error, Result, Source, portal};

/// Packed BGRA8 frame (`stride == width * 4`).
pub struct WlrFrame {
    pub width: u32,
    pub height: u32,
    pub pixels: Vec<u8>,
    pub timestamp_ns: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct OutputGeometry {
    name: Option<String>,
    position: (i32, i32),
    size: (u32, u32),
}

struct OutputInfo {
    wl_output: WlOutput,
    name: Option<String>,
    transform: Transform,
    logical_position: Option<(i32, i32)>,
    logical_size: Option<(i32, i32)>,
}

struct ShmBuffer {
    file: File,
    pool: WlShmPool,
    buffer: WlBuffer,
    format: wl_shm::Format,
    width: u32,
    height: u32,
    stride: u32,
    length: usize,
}

impl ShmBuffer {
    fn matches(&self, format: wl_shm::Format, width: u32, height: u32, stride: u32) -> bool {
        self.format == format
            && self.width == width
            && self.height == height
            && self.stride == stride
    }

    fn allocate(
        shm: &WlShm,
        format: wl_shm::Format,
        width: u32,
        height: u32,
        stride: u32,
        qh: &QueueHandle<CaptureEvents>,
    ) -> Result<Self> {
        let row_bytes = u64::from(width) * 4;
        if width == 0 || height == 0 || u64::from(stride) < row_bytes {
            return Err(Error::Unavailable(
                "wlr-screencopy returned invalid buffer dimensions".into(),
            ));
        }
        let length_u64 = u64::from(stride) * u64::from(height);
        let length = usize::try_from(length_u64)
            .map_err(|_| Error::Unavailable("wlr-screencopy buffer overflows".into()))?;
        let pool_len = i32::try_from(length)
            .map_err(|_| Error::Unavailable("wlr-screencopy buffer exceeds i32 pool".into()))?;
        let width_i32 = i32::try_from(width)
            .map_err(|_| Error::Unavailable("wlr-screencopy width exceeds i32".into()))?;
        let height_i32 = i32::try_from(height)
            .map_err(|_| Error::Unavailable("wlr-screencopy height exceeds i32".into()))?;
        let stride_i32 = i32::try_from(stride)
            .map_err(|_| Error::Unavailable("wlr-screencopy stride exceeds i32".into()))?;

        let fd = memfd_create(c"deskfleet-wlr-screencopy", MemfdFlags::CLOEXEC)
            .map_err(|error| Error::Unavailable(format!("create screencopy memfd: {error}")))?;
        let file = File::from(fd);
        file.set_len(length_u64)
            .map_err(|error| Error::Unavailable(format!("resize screencopy memfd: {error}")))?;
        let pool = shm.create_pool(file.as_fd(), pool_len, qh, ());
        let buffer = pool.create_buffer(0, width_i32, height_i32, stride_i32, format, qh, ());
        Ok(Self {
            file,
            pool,
            buffer,
            format,
            width,
            height,
            stride,
            length,
        })
    }
}

impl Drop for ShmBuffer {
    fn drop(&mut self) {
        // Dropping wayland-client proxies does not send destroy; destroy the buffer before the pool.
        self.buffer.destroy();
        self.pool.destroy();
    }
}

#[derive(Default)]
struct DiscoveryState {
    outputs: Vec<OutputInfo>,
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for DiscoveryState {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}
delegate_noop!(DiscoveryState: ignore ZxdgOutputManagerV1);

impl Dispatch<WlOutput, usize> for DiscoveryState {
    fn event(
        state: &mut Self,
        _: &WlOutput,
        event: wl_output::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            wl_output::Event::Name { name } => output.name = Some(name),
            wl_output::Event::Geometry { transform, .. } => {
                if let Ok(transform) = transform.into_result() {
                    output.transform = transform;
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<ZxdgOutputV1, usize> for DiscoveryState {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::Name { name } => {
                output.name.get_or_insert(name);
            }
            zxdg_output_v1::Event::LogicalPosition { x, y } => {
                output.logical_position = Some((x, y));
            }
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                output.logical_size = Some((width, height));
            }
            _ => {}
        }
    }
}

struct CaptureEvents {
    outputs: Vec<OutputInfo>,
    shm: Option<WlShm>,
    wait_buffer_done: bool,
    with_damage: bool,
    frame: Option<ZwlrScreencopyFrameV1>,
    wanted: Option<(wl_shm::Format, u32, u32, u32)>,
    shm_buffer: Option<ShmBuffer>,
    copy_submitted: bool,
    y_invert: bool,
    ready: bool,
    failed: bool,
    error: Option<String>,
}

impl CaptureEvents {
    fn submit_copy(&mut self, qh: &QueueHandle<Self>) {
        if self.copy_submitted {
            return;
        }
        let Some((format, width, height, stride)) = self.wanted else {
            self.error = Some("wlr-screencopy frame did not advertise a shm buffer".into());
            return;
        };
        let Some(shm) = self.shm.as_ref() else {
            self.error = Some("wl_shm is unavailable".into());
            return;
        };
        let stale = self
            .shm_buffer
            .as_ref()
            .is_none_or(|buffer| !buffer.matches(format, width, height, stride));
        if stale {
            match ShmBuffer::allocate(shm, format, width, height, stride, qh) {
                Ok(buffer) => self.shm_buffer = Some(buffer),
                Err(error) => {
                    self.error = Some(error.to_string());
                    return;
                }
            }
        }
        if let (Some(frame), Some(buffer)) = (self.frame.as_ref(), self.shm_buffer.as_ref()) {
            if self.with_damage {
                frame.copy_with_damage(&buffer.buffer);
            } else {
                frame.copy(&buffer.buffer);
            }
            self.copy_submitted = true;
        }
    }
}

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for CaptureEvents {
    fn event(
        _: &mut Self,
        _: &wl_registry::WlRegistry,
        _: wl_registry::Event,
        _: &GlobalListContents,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
    }
}
delegate_noop!(CaptureEvents: ignore WlShm);
delegate_noop!(CaptureEvents: ignore WlShmPool);
delegate_noop!(CaptureEvents: ignore WlBuffer);
delegate_noop!(CaptureEvents: ignore ZxdgOutputManagerV1);
delegate_noop!(CaptureEvents: ignore ZwlrScreencopyManagerV1);

impl Dispatch<WlOutput, usize> for CaptureEvents {
    fn event(
        state: &mut Self,
        _: &WlOutput,
        event: wl_output::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            wl_output::Event::Name { name } => output.name = Some(name),
            wl_output::Event::Geometry { transform, .. } => {
                if let Ok(transform) = transform.into_result() {
                    output.transform = transform;
                }
            }
            _ => {}
        }
    }
}

impl Dispatch<ZxdgOutputV1, usize> for CaptureEvents {
    fn event(
        state: &mut Self,
        _: &ZxdgOutputV1,
        event: zxdg_output_v1::Event,
        index: &usize,
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let Some(output) = state.outputs.get_mut(*index) else {
            return;
        };
        match event {
            zxdg_output_v1::Event::Name { name } => {
                output.name.get_or_insert(name);
            }
            zxdg_output_v1::Event::LogicalPosition { x, y } => {
                output.logical_position = Some((x, y));
            }
            zxdg_output_v1::Event::LogicalSize { width, height } => {
                output.logical_size = Some((width, height));
            }
            _ => {}
        }
    }
}

impl Dispatch<ZwlrScreencopyFrameV1, ()> for CaptureEvents {
    fn event(
        state: &mut Self,
        _: &ZwlrScreencopyFrameV1,
        event: zwlr_screencopy_frame_v1::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        match event {
            zwlr_screencopy_frame_v1::Event::Buffer {
                format,
                width,
                height,
                stride,
            } => match format.into_result() {
                Ok(
                    format @ (wl_shm::Format::Argb8888
                    | wl_shm::Format::Xrgb8888
                    | wl_shm::Format::Abgr8888
                    | wl_shm::Format::Xbgr8888),
                ) => {
                    state.wanted = Some((format, width, height, stride));
                    if !state.wait_buffer_done {
                        state.submit_copy(qh);
                    }
                }
                Ok(other) => {
                    if state.wanted.is_none() {
                        state.error = Some(format!("unsupported wlr-screencopy format {other:?}"));
                    }
                }
                Err(_) => {
                    if state.wanted.is_none() {
                        state.error =
                            Some("wlr-screencopy advertised an unknown shm format".into());
                    }
                }
            },
            zwlr_screencopy_frame_v1::Event::BufferDone => {
                if state.wait_buffer_done {
                    if state.wanted.is_some() {
                        state.error = None;
                    }
                    state.submit_copy(qh);
                }
            }
            zwlr_screencopy_frame_v1::Event::Flags { flags } => {
                state.y_invert = flags
                    .into_result()
                    .is_ok_and(|flags| flags.contains(zwlr_screencopy_frame_v1::Flags::YInvert));
            }
            zwlr_screencopy_frame_v1::Event::Ready { .. } => state.ready = true,
            zwlr_screencopy_frame_v1::Event::Failed => state.failed = true,
            _ => {}
        }
    }
}

struct InnerCapture {
    connection: Connection,
    queue: EventQueue<CaptureEvents>,
    events: CaptureEvents,
    manager: ZwlrScreencopyManagerV1,
    output_index: usize,
    show_cursor: bool,
    frame_period: Duration,
    last_delivered: Option<Instant>,
    scratch: Vec<u8>,
    stopped: bool,
}

impl InnerCapture {
    fn clear_frame(&mut self) {
        if let Some(frame) = self.events.frame.take() {
            frame.destroy();
        }
        self.events.wanted = None;
        self.events.copy_submitted = false;
        self.events.y_invert = false;
        self.events.ready = false;
        self.events.failed = false;
        self.events.error = None;
    }

    fn shutdown(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.clear_frame();
        self.events.shm_buffer = None;
        let _ = self.connection.flush();
    }
}

/// Continuous unprompted `zwlr_screencopy_v1` capturer for a single Wayland output.
pub struct WlrCapture {
    inner: Mutex<InnerCapture>,
}

impl WlrCapture {
    pub fn open(source: &Source, fps: f64, show_cursor: bool) -> Result<Self> {
        if !fps.is_finite() || fps <= 0.0 {
            return Err(Error::Unavailable("capture fps must be positive".into()));
        }
        let connection = Connection::connect_to_env().map_err(unavailable)?;
        let (globals, mut queue) =
            registry_queue_init::<CaptureEvents>(&connection).map_err(unavailable)?;
        let qh = queue.handle();
        let manager: ZwlrScreencopyManagerV1 = globals.bind(&qh, 1..=3, ()).map_err(unavailable)?;
        let shm: WlShm = globals.bind(&qh, 1..=1, ()).map_err(unavailable)?;
        let output_manager: ZxdgOutputManagerV1 =
            globals.bind(&qh, 1..=3, ()).map_err(unavailable)?;

        let mut events = CaptureEvents {
            outputs: Vec::new(),
            shm: Some(shm),
            wait_buffer_done: manager.version() >= 3,
            with_damage: false,
            frame: None,
            wanted: None,
            shm_buffer: None,
            copy_submitted: false,
            y_invert: false,
            ready: false,
            failed: false,
            error: None,
        };
        for (index, global) in globals
            .contents()
            .clone_list()
            .into_iter()
            .filter(|global| global.interface == "wl_output")
            .enumerate()
        {
            events.outputs.push(OutputInfo {
                wl_output: globals.registry().bind::<WlOutput, _, _>(
                    global.name,
                    global.version.min(4),
                    &qh,
                    index,
                ),
                name: None,
                transform: Transform::Normal,
                logical_position: None,
                logical_size: None,
            });
        }
        if events.outputs.is_empty() {
            return Err(Error::StaleSource);
        }
        let xdg_outputs: Vec<_> = events
            .outputs
            .iter()
            .enumerate()
            .map(|(index, output)| output_manager.get_xdg_output(&output.wl_output, &qh, index))
            .collect();
        queue.roundtrip(&mut events).map_err(unavailable)?;
        for xdg_output in xdg_outputs {
            xdg_output.destroy();
        }

        let geometries = collect_geometries(&events.outputs)?;
        let output_index = match_output(source, &geometries).ok_or(Error::StaleSource)?;
        Ok(Self {
            inner: Mutex::new(InnerCapture {
                connection,
                queue,
                events,
                manager,
                output_index,
                show_cursor,
                frame_period: Duration::from_secs_f64(1.0 / fps),
                last_delivered: None,
                scratch: Vec::new(),
                stopped: false,
            }),
        })
    }

    pub fn next_frame(&self, timeout: Duration, origin: Instant) -> Result<Option<WlrFrame>> {
        let mut inner = self.inner.lock();
        if inner.stopped {
            return Err(Error::Stopped);
        }
        let deadline = Instant::now() + timeout;
        if let Some(last) = inner.last_delivered {
            let next_due = last + inner.frame_period;
            let now = Instant::now();
            if now < next_due {
                if next_due > deadline {
                    std::thread::sleep(deadline.saturating_duration_since(now));
                    return Ok(None);
                }
                std::thread::sleep(next_due.saturating_duration_since(now));
            }
        }
        if inner.events.frame.is_none() {
            let qh = inner.queue.handle();
            // Use `copy` for the first frame to grab immediately, then `copy_with_damage` to save CPU when idle.
            inner.events.with_damage = inner.last_delivered.is_some();
            let output = &inner.events.outputs[inner.output_index].wl_output;
            let frame = inner
                .manager
                .capture_output(i32::from(inner.show_cursor), output, &qh, ());
            inner.events.frame = Some(frame);
            inner.connection.flush().map_err(unavailable)?;
        }

        loop {
            let InnerCapture {
                connection,
                queue,
                events,
                ..
            } = &mut *inner;
            queue.dispatch_pending(events).map_err(unavailable)?;
            // Flush immediately so copy/copy_with_damage queued inside BufferDone reaches the compositor.
            connection.flush().map_err(unavailable)?;
            if events.ready || events.failed || events.error.is_some() {
                break;
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                // Keep the in-flight copy_with_damage request so the next poll continues waiting on it.
                return Ok(None);
            };
            let Some(guard) = queue.prepare_read() else {
                continue;
            };
            let timespec = Timespec {
                tv_sec: i64::try_from(remaining.as_secs()).unwrap_or(i64::MAX),
                tv_nsec: i64::from(remaining.subsec_nanos()),
            };
            let fd = guard.connection_fd();
            let mut fds = [PollFd::new(&fd, PollFlags::IN)];
            match poll(&mut fds, Some(&timespec)) {
                Ok(0) => {
                    drop(guard);
                    return Ok(None);
                }
                Ok(_) => {
                    guard.read().map_err(unavailable)?;
                    queue.dispatch_pending(events).map_err(unavailable)?;
                    connection.flush().map_err(unavailable)?;
                }
                Err(rustix::io::Errno::INTR) => {
                    drop(guard);
                }
                Err(error) => {
                    drop(guard);
                    return Err(unavailable(error));
                }
            }
        }

        if let Some(error) = inner.events.error.take() {
            inner.clear_frame();
            return Err(Error::Unavailable(error));
        }
        if inner.events.failed {
            inner.clear_frame();
            return Err(Error::Stopped);
        }

        let transform = inner.events.outputs[inner.output_index].transform;
        let y_invert = inner.events.y_invert;
        let (format, width, height, stride, length) = {
            let buffer = inner.events.shm_buffer.as_ref().ok_or_else(|| {
                Error::Unavailable("wlr-screencopy finished without buffer".into())
            })?;
            (
                buffer.format,
                buffer.width,
                buffer.height,
                buffer.stride,
                buffer.length,
            )
        };
        let InnerCapture {
            events, scratch, ..
        } = &mut *inner;
        if scratch.len() != length {
            scratch.resize(length, 0);
        }
        events
            .shm_buffer
            .as_ref()
            .ok_or_else(|| Error::Unavailable("wlr-screencopy buffer missing".into()))?
            .file
            .read_exact_at(&mut scratch[..length], 0)
            .map_err(unavailable)?;
        let (pixels, out_width, out_height) = crate::wlr_pixel::decode_shm_to_bgra(
            &scratch[..length],
            format,
            width,
            height,
            stride,
            y_invert,
            transform,
        )?;
        inner.clear_frame();
        inner.last_delivered = Some(Instant::now());
        let timestamp_ns = u64::try_from(origin.elapsed().as_nanos()).unwrap_or(u64::MAX);
        Ok(Some(WlrFrame {
            width: out_width,
            height: out_height,
            pixels,
            timestamp_ns,
        }))
    }

    pub fn stop(&self) {
        self.inner.lock().shutdown();
    }
}

impl Drop for WlrCapture {
    fn drop(&mut self) {
        self.inner.get_mut().shutdown();
    }
}

/// Checks whether the compositor exposes `zwlr_screencopy_manager_v1`, `wl_shm`, `zxdg_output_manager_v1`, and outputs.
pub fn available() -> bool {
    let Ok(connection) = Connection::connect_to_env() else {
        return false;
    };
    let Ok((globals, _queue)) = registry_queue_init::<DiscoveryState>(&connection) else {
        return false;
    };
    let list = globals.contents().clone_list();
    list.iter()
        .any(|global| global.interface == "zwlr_screencopy_manager_v1")
        && list.iter().any(|global| global.interface == "wl_shm")
        && list
            .iter()
            .any(|global| global.interface == "zxdg_output_manager_v1")
        && list.iter().any(|global| global.interface == "wl_output")
}

/// Enumerates available Wayland outputs via `xdg-output` without prompting for consent.
pub fn list_sources(next_id: &mut u32) -> Result<Vec<Source>> {
    let connection = Connection::connect_to_env().map_err(unavailable)?;
    let (globals, mut queue) =
        registry_queue_init::<DiscoveryState>(&connection).map_err(unavailable)?;
    let qh = queue.handle();
    let output_manager: ZxdgOutputManagerV1 = globals.bind(&qh, 1..=3, ()).map_err(unavailable)?;
    let mut state = DiscoveryState::default();
    for (index, global) in globals
        .contents()
        .clone_list()
        .into_iter()
        .filter(|global| global.interface == "wl_output")
        .enumerate()
    {
        state.outputs.push(OutputInfo {
            wl_output: globals.registry().bind::<WlOutput, _, _>(
                global.name,
                global.version.min(4),
                &qh,
                index,
            ),
            name: None,
            transform: Transform::Normal,
            logical_position: None,
            logical_size: None,
        });
    }
    if state.outputs.is_empty() {
        return Ok(Vec::new());
    }
    let xdg_outputs: Vec<_> = state
        .outputs
        .iter()
        .enumerate()
        .map(|(index, output)| output_manager.get_xdg_output(&output.wl_output, &qh, index))
        .collect();
    queue.roundtrip(&mut state).map_err(unavailable)?;
    for xdg_output in xdg_outputs {
        xdg_output.destroy();
    }

    let geometries = collect_geometries(&state.outputs)?;
    let mut sources = Vec::with_capacity(geometries.len());
    for (index, output) in geometries.into_iter().enumerate() {
        let id = portal::allocate_id(next_id)?;
        let display_number = u32::try_from(index + 1)
            .map_err(|_| Error::Unavailable("too many screen sources".into()))?;
        sources.push(Source {
            id,
            display_number,
            name: output.name.clone(),
            width: output.size.0,
            height: output.size.1,
            node_id: 0,
            pipewire_serial: None,
            mapping_id: output.name,
            position: Some(output.position),
        });
    }
    Ok(sources)
}

fn collect_geometries(outputs: &[OutputInfo]) -> Result<Vec<OutputGeometry>> {
    let mut geometries = Vec::with_capacity(outputs.len());
    for output in outputs {
        let position = output
            .logical_position
            .ok_or_else(|| Error::Unavailable("Wayland output missing logical position".into()))?;
        let (width, height) = output
            .logical_size
            .ok_or_else(|| Error::Unavailable("Wayland output missing logical size".into()))?;
        let (Ok(width), Ok(height)) = (u32::try_from(width), u32::try_from(height)) else {
            return Err(Error::Unavailable(
                "Wayland output has invalid logical size".into(),
            ));
        };
        if width == 0 || height == 0 {
            return Err(Error::Unavailable(
                "Wayland output has zero logical size".into(),
            ));
        }
        geometries.push(OutputGeometry {
            name: output.name.clone(),
            position,
            size: (width, height),
        });
    }
    Ok(geometries)
}

fn match_output(source: &Source, outputs: &[OutputGeometry]) -> Option<usize> {
    if let Some(mapping) = source.mapping_id.as_deref()
        && let Some(index) = outputs
            .iter()
            .position(|output| output.name.as_deref() == Some(mapping))
    {
        return Some(index);
    }
    if let Some(name) = source.name.as_deref()
        && let Some(index) = outputs
            .iter()
            .position(|output| output.name.as_deref() == Some(name))
    {
        return Some(index);
    }
    if let Some(position) = source.position {
        if let Some(index) = outputs.iter().position(|output| {
            output.position == position && output.size == (source.width, source.height)
        }) {
            return Some(index);
        }
        // niri ScreenCast/Mutter sizes can differ from xdg-output by 1px due to fractional-scale rounding.
        if let Some(index) = outputs.iter().position(|output| {
            output.position == position
                && output.size.0.abs_diff(source.width) <= 1
                && output.size.1.abs_diff(source.height) <= 1
        }) {
            return Some(index);
        }
    }
    None
}

fn unavailable(error: impl std::fmt::Display) -> Error {
    Error::Unavailable(error.to_string())
}

#[cfg(test)]
#[path = "wlr_screencopy_tests.rs"]
mod tests;
