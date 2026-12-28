//! macOS screen capture backend using `ScreenCaptureKit`.

#![allow(unsafe_code, non_snake_case)]

use parking_lot::Mutex;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{AnyThread, DefinedClass, Message, define_class, msg_send};
use objc2_core_foundation::{CFBoolean, CFDictionary, CFString};
use objc2_core_graphics::{
    CGDisplayCopyDisplayMode, CGDisplayIsAsleep, CGDisplayIsBuiltin, CGDisplayMode, CGError,
    CGGetOnlineDisplayList, kCGColorSpaceSRGB,
};
use objc2_core_media::{CMSampleBuffer, CMTime, CMTimeFlags};
use objc2_core_video::{
    CVPixelBufferGetBytesPerRow, CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeight,
    CVPixelBufferGetIOSurface, CVPixelBufferGetPixelFormatType, CVPixelBufferGetPlaneCount,
    CVPixelBufferGetWidth, kCVImageBufferYCbCrMatrix_ITU_R_709_2,
    kCVPixelFormatType_32BGRA as BGRA8,
    kCVPixelFormatType_420YpCbCr8BiPlanarFullRange as NV12_FULL_RANGE,
};
use objc2_foundation::{NSArray, NSError, NSObjectProtocol};
use objc2_io_kit::{
    IOObjectRelease, IOPMAssertionDeclareUserActivity, IOPMAssertionID, IOPMUserActiveType,
    IORegistryEntryCreateCFProperty, IOServiceGetMatchingService, IOServiceMatching,
    kIOMainPortDefault, kIOPMNullAssertionID, kIOReturnSuccess,
};
use objc2_screen_capture_kit::{
    SCContentFilter, SCDisplay, SCShareableContent, SCStream, SCStreamConfiguration,
    SCStreamDelegate, SCStreamOutput, SCStreamOutputType, SCWindow,
};

use crate::audio::AudioFrame;
use crate::error::CaptureError;
use crate::frame::{Frame, PixelFormat};
use crate::latest_frame::LatestFrame;
use crate::privacy_exclusion::{
    PRIVACY_EXCLUSION_REFRESH_INTERVAL, is_privacy_screen_title, privacy_exclusion_refresh_due,
    privacy_window_ids_changed,
};
use crate::surface::NativeSurface;
use crate::types::{CaptureConfig, Display};

#[path = "macos_audio.rs"]
mod audio_capture;
use audio_capture::audio_from_sample_buffer;

/// One replaceable raw frame; callbacks never retain an old desktop backlog.
type SharedVideo = Arc<LatestFrame<Frame>>;

/// Shared, closable sender handle for audio frames.
type SharedAudioSender = Arc<Mutex<Option<mpsc::SyncSender<AudioFrame>>>>;

/// Maximum time to wait for sleeping displays to become capturable after
/// declaring remote user activity through IOKit Power Management.
const DISPLAY_WAKE_TIMEOUT: Duration = Duration::from_secs(2);

/// Polling interval while waiting for woken displays to appear in
/// `ScreenCaptureKit`.
const DISPLAY_WAKE_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Assertion name reported to IOKit Power Management (`<= 128` characters).
const DISPLAY_WAKE_ACTIVITY_NAME: &str = "DeskFleet remote desktop capture";

/// Headroom applied to `minimumFrameInterval` so the requested rate is reached.
///
/// `minimumFrameInterval` is a floor on the gap between delivered frames, not a
/// target rate. ScreenCaptureKit aligns delivery to the display's own refresh
/// ticks, so asking for exactly 1/fps makes any tick that lands even slightly
/// early ineligible and the next eligible tick is a full refresh period later.
/// At 60 fps on a 144 Hz display that quantizes delivery to ~18 ms (~54 fps);
/// a smaller interval lets the scheduler pick the tick nearest each deadline.
const FRAME_INTERVAL_HEADROOM: f64 = 1.25;

/// Lower the `minimumFrameInterval` floor so the configured rate is attainable.
///
/// The caller still paces encoding; this only removes the quantization floor.
fn requested_frame_rate(fps: f64) -> f64 {
    if fps.is_finite() && fps > 0.0 {
        fps * FRAME_INTERVAL_HEADROOM
    } else {
        fps
    }
}

/// Process-wide assertion ID passed back to `IOPMAssertionDeclareUserActivity`
/// so repeated display-wake probes reuse one `UserIsActive` assertion in
/// `powerd` rather than accumulating entries.
static WAKE_ACTIVITY_ASSERTION: Mutex<IOPMAssertionID> = Mutex::new(kIOPMNullAssertionID);

/// List available displays by synchronously querying `SCShareableContent`.
///
/// When macOS has put all online displays to sleep, `SCShareableContent`
/// returns an empty list even though displays are attached. In that case,
/// declare remote user activity via IOKit Power Management so the display wakes
/// and becomes capturable—unless the MacBook lid is closed with no external
/// display and macOS clamshell sleep is active, where waking causes a repeated
/// sleep/wake and network-teardown loop.
pub fn displays() -> Result<Vec<Display>, CaptureError> {
    let displays = query_sc_displays()?;
    if !displays.is_empty() {
        return Ok(displays);
    }
    let summary = online_display_summary();
    let clamshell = read_clamshell_power_state();
    if !should_wake_asleep_displays(
        summary.has_asleep_online_display,
        summary.has_external_online_display,
        clamshell,
    ) {
        if summary.has_asleep_online_display {
            tracing::debug!(
                ?clamshell,
                "skipping display wake because closed-lid clamshell sleep is active"
            );
        }
        return Ok(displays);
    }
    wake_asleep_displays_and_query(
        DISPLAY_WAKE_TIMEOUT,
        DISPLAY_WAKE_POLL_INTERVAL,
        declare_display_wake,
        query_sc_displays,
    )
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct OnlineDisplaySummary {
    has_asleep_online_display: bool,
    has_external_online_display: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct ClamshellPowerState {
    lid_closed: bool,
    clamshell_causes_sleep: bool,
    sleep_disabled: bool,
}

const fn should_wake_asleep_displays(
    has_asleep_online_display: bool,
    has_external_online_display: bool,
    clamshell: ClamshellPowerState,
) -> bool {
    if !has_asleep_online_display {
        return false;
    }
    if has_external_online_display {
        return true;
    }
    !(clamshell.lid_closed && clamshell.clamshell_causes_sleep && !clamshell.sleep_disabled)
}

fn online_display_summary() -> OnlineDisplaySummary {
    let mut count = 0u32;
    // SAFETY: Passing a null display buffer queries the online display count.
    let status = unsafe { CGGetOnlineDisplayList(0, std::ptr::null_mut(), &raw mut count) };
    if status != CGError::Success || count == 0 {
        return OnlineDisplaySummary::default();
    }
    let mut ids = vec![0u32; count as usize];
    let mut actual = 0u32;
    // SAFETY: `ids` has capacity for `count` display IDs and `actual` is a valid out pointer.
    let status = unsafe { CGGetOnlineDisplayList(count, ids.as_mut_ptr(), &raw mut actual) };
    if status != CGError::Success {
        return OnlineDisplaySummary::default();
    }
    let online = &ids[..actual as usize];
    OnlineDisplaySummary {
        has_asleep_online_display: online.iter().any(|&id| CGDisplayIsAsleep(id)),
        has_external_online_display: online.iter().any(|&id| !CGDisplayIsBuiltin(id)),
    }
}

fn read_root_domain_bool(service: u32, key: &'static str) -> bool {
    let cf_key = CFString::from_static_str(key);
    // SAFETY: `service` is a valid IORegistry entry owned by the caller and
    // `cf_key` is a valid CFString.
    let Some(value) = (unsafe { IORegistryEntryCreateCFProperty(service, Some(&cf_key), None, 0) })
    else {
        return false;
    };
    value
        .downcast_ref::<CFBoolean>()
        .is_some_and(CFBoolean::value)
}

fn read_clamshell_power_state() -> ClamshellPowerState {
    // SAFETY: `"IOPMrootDomain"` is a static NUL-terminated C string.
    let Some(matching) = (unsafe { IOServiceMatching(c"IOPMrootDomain".as_ptr()) }) else {
        return ClamshellPowerState::default();
    };
    // SAFETY: `CFMutableDictionary` is toll-free / layout-compatible with its
    // supertype `CFDictionary`; transferring the raw pointer preserves the +1
    // retain count consumed by `IOServiceGetMatchingService`.
    let service = unsafe {
        let raw = objc2_core_foundation::CFRetained::into_raw(matching).cast::<CFDictionary>();
        let dict = objc2_core_foundation::CFRetained::from_raw(raw);
        IOServiceGetMatchingService(kIOMainPortDefault, Some(dict))
    };
    if service == 0 {
        return ClamshellPowerState::default();
    }
    let state = ClamshellPowerState {
        lid_closed: read_root_domain_bool(service, "AppleClamshellState"),
        clamshell_causes_sleep: read_root_domain_bool(service, "AppleClamshellCausesSleep"),
        sleep_disabled: read_root_domain_bool(service, "SleepDisabled"),
    };
    IOObjectRelease(service);
    state
}

fn declare_display_wake() -> bool {
    let name = CFString::from_static_str(DISPLAY_WAKE_ACTIVITY_NAME);
    let mut assertion_id = WAKE_ACTIVITY_ASSERTION.lock();
    // SAFETY: `name` is a valid non-null `CFString` reference and `assertion_id`
    // is a valid, aligned writable pointer to an initialized `IOPMAssertionID`.
    let status = unsafe {
        IOPMAssertionDeclareUserActivity(
            Some(&name),
            IOPMUserActiveType::Remote,
            std::ptr::from_mut(&mut *assertion_id),
        )
    };
    if status == kIOReturnSuccess {
        true
    } else {
        *assertion_id = kIOPMNullAssertionID;
        tracing::warn!(
            status,
            "failed to declare remote user activity for display wake"
        );
        false
    }
}

fn wake_asleep_displays_and_query(
    timeout: Duration,
    poll_interval: Duration,
    declare_wake: impl FnOnce() -> bool,
    mut query: impl FnMut() -> Result<Vec<Display>, CaptureError>,
) -> Result<Vec<Display>, CaptureError> {
    if !declare_wake() {
        return Ok(Vec::new());
    }
    let deadline = Instant::now() + timeout;
    loop {
        let displays = query()?;
        if !displays.is_empty() {
            return Ok(displays);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Ok(Vec::new());
        }
        std::thread::sleep(remaining.min(poll_interval));
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn query_sc_displays() -> Result<Vec<Display>, CaptureError> {
    let (tx, rx) = mpsc::channel::<Result<Vec<Display>, CaptureError>>();

    let handler = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            if !error.is_null() {
                // SAFETY: ScreenCaptureKit supplies a valid NSError for this callback.
                let msg = unsafe { &*error }.localizedDescription().to_string();
                let _ = tx.send(Err(CaptureError::Platform(msg)));
                return;
            }
            if content.is_null() {
                let _ = tx.send(Err(CaptureError::NoDisplays));
                return;
            }
            // SAFETY: Non-null callback content is valid until the callback returns.
            let content = unsafe { &*content };
            // SAFETY: The content is a live ScreenCaptureKit object.
            let sc_displays: Retained<NSArray<SCDisplay>> = unsafe { content.displays() };
            let mut result = Vec::new();
            for d in &sc_displays {
                // SAFETY: The retained content array owns this SCDisplay.
                let id = unsafe { d.displayID() };
                // SAFETY: SCDisplay width and height are immutable getters.
                let (width, height) = unsafe { (d.width(), d.height()) };
                let refresh_rate_hz = CGDisplayCopyDisplayMode(id)
                    .map_or(0.0, |mode| CGDisplayMode::refresh_rate(Some(&mode)));
                result.push(Display {
                    id,
                    name: None,
                    display_number: None,
                    width: width as u32,
                    height: height as u32,
                    refresh_rate_hz,
                });
            }
            let _ = tx.send(Ok(result));
        },
    );

    // SAFETY: ScreenCaptureKit copies the completion block for asynchronous use.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true,
            true,
            &handler,
        );
    }

    rx.recv()
        .map_err(|_| CaptureError::Platform("content query channel dropped".into()))?
}

struct OutputDelegateIvars {
    video: SharedVideo,
    audio_tx: SharedAudioSender,
    audio_sample_rate: u32,
    audio_channels: u16,
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements; we don't implement Drop.
    #[unsafe(super(objc2_foundation::NSObject))]
    #[ivars = OutputDelegateIvars]
    #[name = "DFCaptureOutputDelegate"]
    #[allow(non_snake_case)]
    struct OutputDelegate;

    // SAFETY: OutputDelegate is an NSObject subclass with no custom deallocation.
    unsafe impl NSObjectProtocol for OutputDelegate {}

    // SAFETY: The declared method signature matches SCStreamOutput exactly.
    unsafe impl SCStreamOutput for OutputDelegate {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        unsafe fn stream_didOutputSampleBuffer_ofType(
            &self,
            _stream: &SCStream,
            sample_buffer: &CMSampleBuffer,
            output_type: SCStreamOutputType,
        ) {
            if output_type == SCStreamOutputType::Screen {
                if let Some(frame) = frame_from_sample_buffer(sample_buffer) {
                    self.ivars().video.publish(frame);
                }
            } else if output_type == SCStreamOutputType::Audio {
                let ivars = self.ivars();
                if let Some(audio) = audio_from_sample_buffer(
                    sample_buffer,
                    ivars.audio_sample_rate,
                    ivars.audio_channels,
                ) && let Some(tx) = ivars.audio_tx.lock().as_ref()
                {
                    let _ = tx.try_send(audio);
                }
            }
        }
    }

    // SAFETY: The declared method signature matches SCStreamDelegate exactly.
    unsafe impl SCStreamDelegate for OutputDelegate {
        #[unsafe(method(stream:didStopWithError:))]
        unsafe fn stream_didStopWithError(&self, _stream: &SCStream, _error: &NSError) {
            // Close capture delivery so consumers observe StreamEnded after an OS failure.
            self.ivars().video.close();
            *self.ivars().audio_tx.lock() = None;
        }
    }
);

impl OutputDelegate {
    fn new(
        video: SharedVideo,
        audio_tx: SharedAudioSender,
        audio_sample_rate: u32,
        audio_channels: u16,
    ) -> Retained<Self> {
        let this = Self::alloc().set_ivars(OutputDelegateIvars {
            video,
            audio_tx,
            audio_sample_rate,
            audio_channels,
        });
        // SAFETY: NSObject init initializes this allocated NSObject subclass.
        unsafe { msg_send![super(this), init] }
    }
}

/// Extract a [`Frame`] from a `CMSampleBuffer` via its backing `IOSurface`.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn frame_from_sample_buffer(sample_buffer: &CMSampleBuffer) -> Option<Frame> {
    // SAFETY: ScreenCaptureKit supplies a valid sample buffer for this callback.
    let pixel_buffer = unsafe { sample_buffer.image_buffer()? };

    // SAFETY: The retained pixel buffer carries the format configured on SCStream.
    unsafe {
        let io_surface = CVPixelBufferGetIOSurface(Some(&*pixel_buffer))?;

        let width = CVPixelBufferGetWidth(&pixel_buffer);
        let height = CVPixelBufferGetHeight(&pixel_buffer);
        // The NV12 encoder and receiver both expect full-range BT.709.
        let (pixel_format, stride) = match (
            CVPixelBufferGetPixelFormatType(&pixel_buffer),
            CVPixelBufferGetPlaneCount(&pixel_buffer),
        ) {
            (NV12_FULL_RANGE, 2) => (
                PixelFormat::Nv12,
                CVPixelBufferGetBytesPerRowOfPlane(&pixel_buffer, 0),
            ),
            (BGRA8, 0) => (
                PixelFormat::Bgra8,
                CVPixelBufferGetBytesPerRow(&pixel_buffer),
            ),
            _ => return None,
        };

        let pts: CMTime = sample_buffer.presentation_time_stamp();
        let timestamp_ns = timestamp_ns(pts);

        let surface = NativeSurface {
            inner: crate::surface::macos::PlatformInner {
                surface: io_surface,
                pixel_buffer,
            },
        };

        Some(Frame::new(
            width as u32,
            height as u32,
            stride as u32,
            pixel_format,
            timestamp_ns,
            surface,
        ))
    }
}

/// Tracks privacy-screen window IDs excluded from the live `SCContentFilter`.
struct PrivacyExclusionState {
    last_refresh: Instant,
    window_ids: Vec<u32>,
}

/// macOS capture stream backed by `SCStream`.
pub struct MacOSStream {
    stream: Retained<SCStream>,
    display_id: u32,
    privacy_exclusions: Mutex<PrivacyExclusionState>,
    _delegate: Retained<OutputDelegate>,
    video: SharedVideo,
    audio_tx_handle: SharedAudioSender,
    audio_rx: Option<mpsc::Receiver<AudioFrame>>,
    started: AtomicBool,
    fps: f64,
}

// SAFETY: SCStream is thread-safe (reference-counted, documented for use from any thread).
#[allow(clippy::non_send_fields_in_send_ty)]
unsafe impl Send for MacOSStream {}

impl MacOSStream {
    #[allow(clippy::cast_possible_truncation)]
    pub fn new(display: &Display, config: &CaptureConfig) -> Result<Self, CaptureError> {
        let (sc_display, excluded_windows, excluded_ids) =
            find_sc_display_and_exclusions(display.id)?;
        let (audio_tx, audio_rx) = if config.capture_audio {
            let (tx, rx) = mpsc::sync_channel::<AudioFrame>(8);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };

        // SAFETY: The display and exclusions are live retained objects.
        let filter = unsafe {
            SCContentFilter::initWithDisplay_excludingWindows(
                SCContentFilter::alloc(),
                &sc_display,
                &excluded_windows,
            )
        };

        // SAFETY: Configuration is exclusively owned until passed to SCStream;
        // dimensions, FPS and audio format were validated before backend creation.
        let sc_config = unsafe {
            let c = SCStreamConfiguration::new();
            let width = config.width.unwrap_or(display.width) as usize;
            let height = config.height.unwrap_or(display.height) as usize;
            c.setWidth(width);
            c.setHeight(height);
            // Preserve fractional FPS (e.g. 59.94) with a high-resolution
            // CMTime instead of truncating to integer timescales.
            const CM_TIME_TIMESCALE: i32 = 1_000_000;
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let frame_interval_value = ((f64::from(CM_TIME_TIMESCALE))
                / requested_frame_rate(config.fps).max(1.0))
            .round() as i64;
            c.setMinimumFrameInterval(CMTime {
                value: frame_interval_value.max(1),
                timescale: CM_TIME_TIMESCALE,
                flags: CMTimeFlags::Valid,
                epoch: 0,
            });
            c.setShowsCursor(config.show_cursor);
            match config.pixel_format {
                PixelFormat::Bgra8 => c.setPixelFormat(BGRA8),
                PixelFormat::Nv12 => {
                    c.setPixelFormat(NV12_FULL_RANGE);
                    c.setColorMatrix(kCVImageBufferYCbCrMatrix_ITU_R_709_2);
                }
            }
            c.setColorSpaceName(kCGColorSpaceSRGB);

            // Enable audio capture if requested.
            if config.capture_audio {
                c.setCapturesAudio(true);
                #[allow(clippy::cast_possible_wrap)]
                c.setSampleRate(config.audio_sample_rate as isize);
                #[allow(clippy::cast_possible_wrap)]
                c.setChannelCount(config.audio_channels as isize);
                c.setExcludesCurrentProcessAudio(true);
            }

            c
        };

        // Video retains only the newest surface; audio keeps its bounded channel.
        #[allow(clippy::arc_with_non_send_sync)]
        let video: SharedVideo = Arc::new(LatestFrame::new());
        #[allow(clippy::arc_with_non_send_sync)]
        let audio_tx_handle: SharedAudioSender = Arc::new(Mutex::new(audio_tx));

        let delegate = OutputDelegate::new(
            Arc::clone(&video),
            Arc::clone(&audio_tx_handle),
            config.audio_sample_rate,
            config.audio_channels,
        );

        // SAFETY: All arguments are retained for construction and SCStream retains
        // the configuration and delegate as required by its initializer.
        let stream = unsafe {
            SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &sc_config,
                Some(ProtocolObject::from_ref(&*delegate)),
            )
        };

        let queue = DispatchQueue::new("com.deskfleet.capture", None);
        // SAFETY: The stream/delegate and queue are live; SCStream retains the output.
        unsafe {
            // Register for screen (video) output.
            stream
                .addStreamOutput_type_sampleHandlerQueue_error(
                    ProtocolObject::from_ref(&*delegate),
                    SCStreamOutputType::Screen,
                    Some(&queue),
                )
                .map_err(|e| CaptureError::Platform(e.localizedDescription().to_string()))?;

            // Register for audio output if enabled.
            if config.capture_audio {
                stream
                    .addStreamOutput_type_sampleHandlerQueue_error(
                        ProtocolObject::from_ref(&*delegate),
                        SCStreamOutputType::Audio,
                        Some(&queue),
                    )
                    .map_err(|e| CaptureError::Platform(e.localizedDescription().to_string()))?;
            }
        }

        Ok(Self {
            stream,
            display_id: display.id,
            privacy_exclusions: Mutex::new(PrivacyExclusionState {
                // Allow an early refresh so covers created after stream start
                // (viewer-count race / mid-session toggle) enter the filter.
                last_refresh: Instant::now()
                    .checked_sub(PRIVACY_EXCLUSION_REFRESH_INTERVAL)
                    .unwrap_or_else(Instant::now),
                window_ids: excluded_ids,
            }),
            _delegate: delegate,
            video,
            audio_tx_handle,
            audio_rx,
            started: AtomicBool::new(false),
            fps: config.fps,
        })
    }

    /// Returns the configured capture frame rate.
    pub fn fps(&self) -> f64 {
        self.fps
    }

    /// Start the capture stream if not already started (idempotent).
    ///
    /// This is used by the `poll_frame()` path so that the caller does
    /// not need to call [`start()`](Self::start) explicitly.
    pub fn ensure_started(&self) -> Result<(), CaptureError> {
        if self
            .started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .is_ok()
            && let Err(e) = self.start_inner()
        {
            self.started.store(false, Ordering::Release);
            return Err(e);
        }
        Ok(())
    }

    /// Start capture.
    pub fn start(&self) -> Result<(), CaptureError> {
        if self
            .started
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return Ok(());
        }
        if let Err(e) = self.start_inner() {
            self.started.store(false, Ordering::Release);
            return Err(e);
        }
        Ok(())
    }

    fn start_inner(&self) -> Result<(), CaptureError> {
        let (tx, rx) = mpsc::channel::<Result<(), CaptureError>>();

        let handler = RcBlock::new(move |error: *mut NSError| {
            if error.is_null() {
                let _ = tx.send(Ok(()));
            } else {
                // SAFETY: ScreenCaptureKit supplies a valid NSError for this callback.
                let msg = unsafe { &*error }.localizedDescription().to_string();
                let _ = tx.send(Err(CaptureError::Platform(msg)));
            }
        });

        // SAFETY: SCStream is retained and copies the completion block.
        unsafe {
            self.stream
                .startCaptureWithCompletionHandler(Some(&handler));
        }

        rx.recv()
            .map_err(|_| CaptureError::Platform("start capture channel dropped".into()))?
    }

    /// Poll for a single frame from `ScreenCaptureKit`.
    ///
    /// Starts capture automatically on first call. Also refreshes the
    /// privacy-screen exclusion filter when cover windows appear or change
    /// after stream creation.
    pub fn poll_frame(&self) -> Result<Option<Frame>, CaptureError> {
        self.ensure_started()?;
        self.refresh_privacy_exclusions_if_due();
        let timeout = Duration::from_secs_f64((1.0 / self.fps()).max(0.001));
        self.video.receive(Some(timeout))
    }

    /// Re-query shareable content and update `SCContentFilter` when privacy
    /// cover windows appear after `MacOSStream::new` (or change mid-session).
    ///
    /// Failures are logged and ignored so capture keeps delivering frames.
    fn refresh_privacy_exclusions_if_due(&self) {
        let now = Instant::now();
        {
            let state = self.privacy_exclusions.lock();
            if !privacy_exclusion_refresh_due(
                Some(state.last_refresh),
                now,
                PRIVACY_EXCLUSION_REFRESH_INTERVAL,
            ) {
                return;
            }
        }

        let (sc_display, excluded_windows, window_ids) =
            match find_sc_display_and_exclusions(self.display_id) {
                Ok(result) => result,
                Err(error) => {
                    // Advance the gate even on failure so a missing display or
                    // query error cannot force a blocking refresh every frame.
                    self.privacy_exclusions.lock().last_refresh = now;
                    tracing::debug!(%error, "privacy exclusion refresh skipped");
                    return;
                }
            };

        {
            let mut state = self.privacy_exclusions.lock();
            state.last_refresh = now;
            if !privacy_window_ids_changed(&state.window_ids, &window_ids) {
                return;
            }
        }

        // SAFETY: The display and exclusions are live retained objects.
        let filter = unsafe {
            SCContentFilter::initWithDisplay_excludingWindows(
                SCContentFilter::alloc(),
                &sc_display,
                &excluded_windows,
            )
        };

        // Drop frames captured under the previous filter before switching.
        // Do this before the update completion waits, so a recovery frame
        // published under the new filter is not discarded afterward.
        self.video.discard();

        let (tx, rx) = mpsc::channel::<Result<(), CaptureError>>();
        let handler = RcBlock::new(move |error: *mut NSError| {
            if error.is_null() {
                let _ = tx.send(Ok(()));
            } else {
                // SAFETY: ScreenCaptureKit supplies a valid NSError for this callback.
                let msg = unsafe { &*error }.localizedDescription().to_string();
                let _ = tx.send(Err(CaptureError::Platform(msg)));
            }
        });

        // SAFETY: SCStream is retained and copies the completion block.
        unsafe {
            self.stream
                .updateContentFilter_completionHandler(&filter, Some(&handler));
        }

        match rx.recv() {
            Ok(Ok(())) => {
                self.privacy_exclusions.lock().window_ids = window_ids;
            }
            Ok(Err(error)) => {
                tracing::warn!(%error, "failed to update privacy exclusion filter");
            }
            Err(_) => {
                tracing::warn!("privacy exclusion filter update channel dropped");
            }
        }
    }

    pub fn next_frame(&self) -> Result<Frame, CaptureError> {
        self.video.receive(None)?.ok_or(CaptureError::StreamEnded)
    }

    pub fn try_next_frame(&self) -> Result<Option<Frame>, CaptureError> {
        self.video.receive(Some(Duration::ZERO))
    }

    pub fn next_frame_timeout(&self, timeout: Duration) -> Result<Option<Frame>, CaptureError> {
        self.video.receive(Some(timeout))
    }

    pub fn next_audio_frame(&self) -> Result<AudioFrame, CaptureError> {
        let rx = self
            .audio_rx
            .as_ref()
            .ok_or(CaptureError::Unsupported("audio capture not enabled"))?;
        rx.recv().map_err(|_| CaptureError::StreamEnded)
    }

    pub fn try_next_audio_frame(&self) -> Result<Option<AudioFrame>, CaptureError> {
        let rx = self
            .audio_rx
            .as_ref()
            .ok_or(CaptureError::Unsupported("audio capture not enabled"))?;
        match rx.try_recv() {
            Ok(frame) => Ok(Some(frame)),
            Err(mpsc::TryRecvError::Empty) => Ok(None),
            Err(mpsc::TryRecvError::Disconnected) => Err(CaptureError::StreamEnded),
        }
    }

    #[must_use]
    pub fn has_audio(&self) -> bool {
        self.audio_rx.is_some()
    }

    /// Stop capture.
    ///
    /// Closing delivery wakes blocked readers with `StreamEnded` once the last
    /// pending frame has been consumed.
    pub fn stop(&self) -> Result<(), CaptureError> {
        if !self.started.swap(false, Ordering::AcqRel) {
            return Ok(());
        }
        let (tx, rx) = mpsc::channel::<Result<(), CaptureError>>();

        let handler = RcBlock::new(move |error: *mut NSError| {
            if error.is_null() {
                let _ = tx.send(Ok(()));
            } else {
                // SAFETY: ScreenCaptureKit supplies a valid NSError for this callback.
                let msg = unsafe { &*error }.localizedDescription().to_string();
                let _ = tx.send(Err(CaptureError::Platform(msg)));
            }
        });

        // SAFETY: SCStream is retained and copies the completion block.
        unsafe {
            self.stream.stopCaptureWithCompletionHandler(Some(&handler));
        }

        let result = rx
            .recv()
            .map_err(|_| CaptureError::Platform("stop capture channel dropped".into()))?;

        // Close delivery and wake blocked video/audio readers.
        self.video.close();
        *self.audio_tx_handle.lock() = None;

        result
    }
}

/// Find the `SCDisplay` matching the given display ID and collect local privacy
/// screen cover windows that must stay out of the captured desktop.
///
/// Also returns stable `CGWindowID` values so callers can detect when the
/// exclusion set changes and call `SCStream::updateContentFilter`.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn find_sc_display_and_exclusions(
    display_id: u32,
) -> Result<(Retained<SCDisplay>, Retained<NSArray<SCWindow>>, Vec<u32>), CaptureError> {
    let (tx, rx) = mpsc::channel();

    let handler = RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            if !error.is_null() {
                // SAFETY: ScreenCaptureKit supplies a valid NSError for this callback.
                let msg = unsafe { &*error }.localizedDescription().to_string();
                let _ = tx.send(Err(CaptureError::Platform(msg)));
                return;
            }
            if content.is_null() {
                let _ = tx.send(Err(CaptureError::NoDisplays));
                return;
            }
            // SAFETY: Non-null callback content is valid until the callback returns.
            let content = unsafe { &*content };
            // SAFETY: The content is a live ScreenCaptureKit object.
            let sc_displays: Retained<NSArray<SCDisplay>> = unsafe { content.displays() };
            let mut found = None;
            for d in &sc_displays {
                // SAFETY: The retained content array owns this SCDisplay.
                let id = unsafe { d.displayID() };
                if id == display_id {
                    found = Some(d.retain());
                    break;
                }
            }
            let Some(sc_display) = found else {
                let _ = tx.send(Err(CaptureError::Platform(format!(
                    "display {display_id} not found"
                ))));
                return;
            };
            // SAFETY: The content is a live ScreenCaptureKit object.
            let sc_windows: Retained<NSArray<SCWindow>> = unsafe { content.windows() };
            let mut excluded: Vec<Retained<SCWindow>> = Vec::new();
            let mut excluded_ids: Vec<u32> = Vec::new();
            for window in &sc_windows {
                // SAFETY: The retained content array owns this SCWindow.
                let matches = unsafe { window.title() }
                    .is_some_and(|title| is_privacy_screen_title(&title.to_string()));
                if !matches {
                    continue;
                }
                // SAFETY: The retained content array owns this SCWindow.
                excluded_ids.push(unsafe { window.windowID() });
                excluded.push(window.retain());
            }
            excluded_ids.sort_unstable();
            let excluded_windows = NSArray::from_retained_slice(&excluded);
            let _ = tx.send(Ok((sc_display, excluded_windows, excluded_ids)));
        },
    );

    // SAFETY: ScreenCaptureKit copies the completion block for asynchronous use.
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true,
            true,
            &handler,
        );
    }

    rx.recv()
        .map_err(|_| CaptureError::Platform("display query channel dropped".into()))?
}

impl Drop for MacOSStream {
    fn drop(&mut self) {
        if let Err(error) = self.stop() {
            tracing::warn!(%error, "failed to stop capture during drop");
        }
    }
}

fn timestamp_ns(time: CMTime) -> u64 {
    if !time.flags.contains(CMTimeFlags::Valid) || time.value < 0 || time.timescale <= 0 {
        return 0;
    }
    // Convert before narrowing; multiplying a nanosecond timebase in u64 would
    // wrap after approximately 18 seconds of capture.
    let ns = i128::from(time.value) * 1_000_000_000 / i128::from(time.timescale);
    u64::try_from(ns).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_display() -> Display {
        Display {
            id: 1,
            name: None,
            display_number: None,
            width: 1920,
            height: 1200,
            refresh_rate_hz: 60.0,
        }
    }

    /// `minimumFrameInterval` is a floor, so requesting exactly 1/fps loses any
    /// refresh tick that lands early and quantizes delivery to a lower rate.
    #[test]
    fn frame_interval_floor_leaves_room_to_reach_the_requested_rate() {
        for fps in [30.0, 60.0, 59.94, 144.0] {
            let requested = requested_frame_rate(fps);
            assert!(
                requested > fps,
                "{fps} fps needs a shorter interval than its own period"
            );
            // Enough slack to clear a 144 Hz tick boundary at 60 fps, without
            // asking for so many frames that capture wastes work.
            assert!(requested <= fps * 1.5, "{fps} fps asked for {requested}");
        }
    }

    #[test]
    fn invalid_frame_rates_are_left_for_configuration_validation() {
        for fps in [0.0, -1.0, f64::NAN, f64::INFINITY] {
            let requested = requested_frame_rate(fps);
            assert!(
                requested.is_nan() == fps.is_nan() && (fps.is_nan() || requested == fps),
                "{fps} must pass through unchanged"
            );
        }
    }

    #[test]
    fn nanosecond_timebase_does_not_wrap_after_seconds() {
        let time = CMTime {
            value: 60_000_000_000,
            timescale: 1_000_000_000,
            flags: CMTimeFlags::Valid,
            epoch: 0,
        };
        assert_eq!(timestamp_ns(time), 60_000_000_000);
    }

    #[test]
    fn wake_asleep_displays_polls_until_ready_and_propagates_errors() {
        let mut queries = 0usize;
        let displays = wake_asleep_displays_and_query(
            Duration::from_millis(200),
            Duration::from_millis(1),
            || true,
            || {
                queries += 1;
                Ok(if queries < 2 {
                    Vec::new()
                } else {
                    vec![sample_display()]
                })
            },
        )
        .expect("wake query succeeds");
        assert_eq!(displays.len(), 1);
        assert_eq!(queries, 2);

        let err = wake_asleep_displays_and_query(
            Duration::from_millis(50),
            Duration::from_millis(1),
            || true,
            || Err(CaptureError::Platform("permission denied".into())),
        )
        .expect_err("query error propagates");
        assert!(matches!(err, CaptureError::Platform(msg) if msg == "permission denied"));
    }

    #[test]
    fn wake_asleep_displays_returns_empty_on_failed_wake_or_timeout() {
        let mut queries = 0usize;
        let failed = wake_asleep_displays_and_query(
            Duration::from_millis(50),
            Duration::from_millis(1),
            || false,
            || {
                queries += 1;
                Ok(vec![sample_display()])
            },
        )
        .expect("failed wake returns empty");
        assert!(failed.is_empty());
        assert_eq!(queries, 0);

        let timed_out = wake_asleep_displays_and_query(
            Duration::from_millis(5),
            Duration::from_millis(1),
            || true,
            || Ok(Vec::new()),
        )
        .expect("timeout returns empty");
        assert!(timed_out.is_empty());
    }

    #[test]
    fn closed_lid_clamshell_sleep_blocks_display_wake_without_external_display() {
        let active_clamshell_sleep = ClamshellPowerState {
            lid_closed: true,
            clamshell_causes_sleep: true,
            sleep_disabled: false,
        };
        assert!(!should_wake_asleep_displays(
            true,
            false,
            active_clamshell_sleep
        ));
        assert!(should_wake_asleep_displays(
            true,
            true,
            active_clamshell_sleep
        ));
        assert!(should_wake_asleep_displays(
            true,
            false,
            ClamshellPowerState {
                lid_closed: true,
                clamshell_causes_sleep: true,
                sleep_disabled: true,
            }
        ));
        assert!(should_wake_asleep_displays(
            true,
            false,
            ClamshellPowerState {
                lid_closed: false,
                clamshell_causes_sleep: true,
                sleep_disabled: false,
            }
        ));
        assert!(!should_wake_asleep_displays(
            false,
            true,
            ClamshellPowerState::default()
        ));
    }
}
