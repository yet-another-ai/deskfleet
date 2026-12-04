//! System playback captured from the current console's default render endpoint.
//! WASAPI owns the channel matrix and sample-rate conversion.

use std::cell::RefCell;
use std::ops::ControlFlow;
use std::sync::mpsc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use deskfleet_windows_desktop::desktop::bind_input_desktop;
use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
use windows::Win32::Media::Audio::{
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, IAudioCaptureClient,
    IAudioClient, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, WAVEFORMATEX, eMultimedia,
    eRender,
};
use windows::Win32::Media::Multimedia::WAVE_FORMAT_IEEE_FLOAT;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
    CoUninitialize,
};
use windows::Win32::System::RemoteDesktop::{ProcessIdToSessionId, WTSGetActiveConsoleSessionId};
use windows::Win32::System::Threading::GetCurrentProcessId;

use crate::{AudioFrame, CaptureError};

mod queue;

struct Com(bool);

impl Com {
    fn enter() -> windows::core::Result<Self> {
        // SAFETY: the reserved parameter must be null. This guard stays on this thread.
        let result = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if result == RPC_E_CHANGED_MODE {
            // A capability probe can run on an already-initialized STA.
            return Ok(Self(false));
        }
        result.ok()?;
        Ok(Self(true))
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: balances this thread's successful CoInitializeEx after COM clients drop.
            unsafe { CoUninitialize() };
        }
    }
}

fn enumerator() -> windows::core::Result<IMMDeviceEnumerator> {
    // SAFETY: COM is initialized and this class implements IMMDeviceEnumerator.
    unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER) }
}

fn process_session() -> windows::core::Result<u32> {
    let mut session = 0;
    // SAFETY: the process ID is ours and session is writable DWORD storage.
    unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session)? };
    Ok(session)
}

fn in_console(session: u32) -> bool {
    // SAFETY: this query takes no pointers. Session zero hosts system services.
    session != 0 && session != u32::MAX && session == unsafe { WTSGetActiveConsoleSessionId() }
}

/// Probe for an available default playback endpoint without starting audio capture.
#[must_use]
pub fn windows_audio_supported() -> bool {
    let Ok(_com) = Com::enter() else { return false };
    process_session().is_ok_and(in_console)
        && enumerator()
            .and_then(|devices| {
                // SAFETY: this queries an endpoint, without activating its audio client.
                unsafe { devices.GetDefaultAudioEndpoint(eRender, eMultimedia) }
            })
            .is_ok()
}

struct EndpointStream {
    id: Vec<u16>,
    audio: IAudioClient,
    capture: IAudioCaptureClient,
    rate: u32,
    channels: u16,
    pending: Option<AudioFrame>,
}

impl EndpointStream {
    fn open(
        device: &IMMDevice,
        id: Vec<u16>,
        rate: u32,
        channels: u16,
    ) -> windows::core::Result<Self> {
        let block = channels * 4;
        let format = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
            nChannels: channels,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: rate * u32::from(block),
            nBlockAlign: block,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
            | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
        // SAFETY: the live render endpoint supports IAudioClient. The format, valid for
        // the entire call, describes exactly the interleaved f32 read by packet().
        unsafe {
            let audio: IAudioClient = device.Activate(CLSCTX_INPROC_SERVER, None)?;
            audio.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                1_000_000,
                0,
                &raw const format,
                None,
            )?;
            let capture = audio.GetService()?;
            audio.Start()?;
            Ok(Self {
                id,
                audio,
                capture,
                rate,
                channels,
                pending: None,
            })
        }
    }

    fn packet(&self) -> windows::core::Result<Option<AudioFrame>> {
        // SAFETY: all access to this capture client is serialized on its owning thread.
        unsafe {
            if self.capture.GetNextPacketSize()? == 0 {
                return Ok(None);
            }
            let mut data = std::ptr::null_mut();
            let mut frames = 0;
            let mut flags = 0;
            let mut timestamp = 0;
            self.capture.GetBuffer(
                &raw mut data,
                &raw mut frames,
                &raw mut flags,
                None,
                Some(&raw mut timestamp),
            )?;
            if frames == 0 {
                // AUDCLNT_S_BUFFER_EMPTY acquires no frames.
                return Ok(None);
            }
            let count = frames as usize * usize::from(self.channels);
            let samples = if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
                vec![0.0; count]
            } else {
                // WASAPI owns this aligned float buffer until ReleaseBuffer.
                std::slice::from_raw_parts(data.cast::<f32>(), count).to_vec()
            };
            self.capture.ReleaseBuffer(frames)?;
            Ok(Some(AudioFrame {
                samples,
                sample_rate: self.rate,
                channels: self.channels,
                // WASAPI reports the packet's QPC position in units of 100 ns.
                timestamp_ns: timestamp.saturating_mul(100),
            }))
        }
    }

    fn deliver(
        &mut self,
        samples: &mpsc::SyncSender<AudioFrame>,
    ) -> windows::core::Result<ControlFlow<()>> {
        let mut pending = self.pending.take();
        let result = queue::deliver(samples, &mut pending, || self.packet());
        self.pending = pending;
        result
    }
}

impl Drop for EndpointStream {
    fn drop(&mut self) {
        // SAFETY: this is the same worker which initialized and started the client.
        unsafe {
            let _ = self.audio.Stop();
        }
    }
}

fn default_endpoint(devices: &IMMDeviceEnumerator) -> windows::core::Result<(IMMDevice, Vec<u16>)> {
    // SAFETY: GetId allocates a NUL-terminated endpoint ID with the COM allocator.
    unsafe {
        let device = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
        let id = device.GetId()?;
        let name = id.as_wide().to_owned();
        CoTaskMemFree(Some(id.0.cast()));
        Ok((device, name))
    }
}

struct Worker {
    frames: mpsc::Receiver<AudioFrame>,
    stop: mpsc::Sender<()>,
    thread: JoinHandle<()>,
}

pub(super) struct SystemAudio {
    rate: u32,
    channels: u16,
    worker: RefCell<Option<Worker>>,
}

impl SystemAudio {
    pub(super) fn new(rate: u32, channels: u16) -> Self {
        Self {
            rate,
            channels,
            worker: RefCell::new(None),
        }
    }

    pub(super) fn start(&self) -> Result<(), CaptureError> {
        if self
            .worker
            .borrow()
            .as_ref()
            .is_some_and(|worker| !worker.thread.is_finished())
        {
            return Ok(());
        }
        self.stop();
        let (samples, frames) = mpsc::sync_channel(128);
        let (stop, stopping) = mpsc::channel();
        let (ready, started) = mpsc::sync_channel(1);
        let (rate, channels) = (self.rate, self.channels);
        let thread = thread::Builder::new()
            .name("wasapi-loopback".into())
            .spawn(move || {
                if let Err(error) = capture(rate, channels, samples, stopping, &ready) {
                    let _ = ready.send(Err(CaptureError::Platform(format!(
                        "WASAPI loopback: {error}"
                    ))));
                }
            })
            .map_err(|e| CaptureError::Platform(format!("spawn WASAPI audio thread: {e}")))?;
        started.recv().map_err(|_| CaptureError::StreamEnded)??;
        *self.worker.borrow_mut() = Some(Worker {
            frames,
            stop,
            thread,
        });
        Ok(())
    }

    pub(super) fn stop(&self) {
        if let Some(worker) = self.worker.borrow_mut().take() {
            drop(worker.stop);
            let _ = worker.thread.join();
        }
    }

    pub(super) fn next(&self) -> Result<AudioFrame, CaptureError> {
        let worker = self.worker.borrow();
        worker
            .as_ref()
            .ok_or(CaptureError::StreamEnded)?
            .frames
            .recv()
            .map_err(|_| CaptureError::StreamEnded)
    }

    pub(super) fn try_next(&self) -> Result<Option<AudioFrame>, CaptureError> {
        let worker = self.worker.borrow();
        match worker
            .as_ref()
            .ok_or(CaptureError::StreamEnded)?
            .frames
            .try_recv()
        {
            Ok(frame) => Ok(Some(frame)),
            Err(mpsc::TryRecvError::Empty) => Ok(None),
            // start() reaps a finished worker on the next poll.
            Err(mpsc::TryRecvError::Disconnected) => Ok(None),
        }
    }
}

fn capture(
    rate: u32,
    channels: u16,
    samples: mpsc::SyncSender<AudioFrame>,
    stopping: mpsc::Receiver<()>,
    ready: &mpsc::SyncSender<Result<(), CaptureError>>,
) -> windows::core::Result<()> {
    let _com = Com::enter()?;
    let session = process_session()?;
    if ready.send(Ok(())).is_err() {
        return Ok(());
    }
    let mut check_endpoint = Instant::now();
    poll_console(
        &stopping,
        || in_console(session),
        |stream: &mut Option<EndpointStream>| {
            if Instant::now() >= check_endpoint {
                check_endpoint = Instant::now() + Duration::from_secs(1);
                // The worker remains scoped to the original console on every poll.
                // Revalidate desktop access before opening/reopening its playback endpoint.
                if bind_input_desktop().is_err() {
                    *stream = None;
                    return ControlFlow::Continue(());
                }
                match enumerator().and_then(|devices| default_endpoint(&devices)) {
                    Ok((endpoint, id))
                        if !stream.as_ref().is_some_and(|active| active.id == id) =>
                    {
                        *stream = EndpointStream::open(&endpoint, id, rate, channels)
                            .inspect_err(|error| {
                                tracing::debug!(%error, "waiting for Windows playback endpoint");
                            })
                            .ok();
                    }
                    Err(_) => *stream = None,
                    Ok(_) => {}
                }
            }
            if let Some(source) = stream {
                match source.deliver(&samples) {
                    Ok(flow) => return flow,
                    Err(error) => {
                        tracing::debug!(%error, "reopening Windows playback endpoint");
                        *stream = None;
                    }
                }
            }
            ControlFlow::Continue(())
        },
    );
    Ok(())
}

/// Release the playback endpoint while another session owns the console.
/// Keep the worker and its receiver alive until our session returns or capture stops.
fn poll_console<T>(
    stopping: &mpsc::Receiver<()>,
    mut active: impl FnMut() -> bool,
    mut poll: impl FnMut(&mut Option<T>) -> ControlFlow<()>,
) {
    let mut endpoint = None;
    while let Err(mpsc::RecvTimeoutError::Timeout) = stopping.recv_timeout(Duration::from_millis(8))
    {
        if !active() {
            endpoint = None;
        } else if poll(&mut endpoint).is_break() {
            break;
        }
    }
}

#[cfg(test)]
mod tests;
