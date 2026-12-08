#![allow(unsafe_code)]

use std::time::{Duration, Instant};

use crate::ffi;
use crate::pipeline::{Object, Pipeline, set_property};
use crate::{Codec, Error, Result};

mod input;
pub use input::EncoderInput;

const MAX_IN_FLIGHT: usize = 4;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Conversion {
    CpuNv12,
    #[cfg(target_os = "linux")]
    VaPostproc,
    #[cfg(target_os = "linux")]
    NvencBgra,
    #[cfg(target_os = "linux")]
    VaSurface,
    #[cfg(target_os = "linux")]
    VaScale,
}

impl Conversion {
    fn candidates(
        factory: &str,
        input: EncoderInput<'_>,
        settings: &EncoderSettings,
    ) -> &'static [Self] {
        #[cfg(not(target_os = "linux"))]
        let _ = (factory, input, settings);
        #[cfg(target_os = "linux")]
        {
            if let EncoderInput::Va(frame) = input {
                // VA-backed NV12 must stay on its owning display. The capture
                // worker can reopen packed BGRA if no VA encoder accepts it.
                return if !factory.starts_with("va") {
                    &[]
                } else if (frame.width, frame.height) == (settings.width, settings.height) {
                    &[Self::VaSurface]
                } else {
                    &[Self::VaScale]
                };
            }
            if factory.starts_with("va") {
                return &[Self::VaPostproc, Self::CpuNv12];
            }
            if factory.starts_with("nv") {
                return &[Self::NvencBgra, Self::CpuNv12];
            }
        }
        &[Self::CpuNv12]
    }
}

fn encoder_candidates(
    factories: &[&'static str],
    frame: EncoderInput<'_>,
    settings: &EncoderSettings,
    has_factory: impl Fn(&str) -> bool,
) -> Vec<(&'static str, Conversion)> {
    let mut candidates = Vec::new();
    for &factory in factories.iter().filter(|name| has_factory(name)) {
        for &conversion in Conversion::candidates(factory, frame, settings) {
            candidates.push((factory, conversion));
        }
    }
    // On mixed-GPU systems exhaust GPU input paths before any software color
    // conversion. The stable sort preserves codec factory preference in each group.
    candidates.sort_by_key(|(_, conversion)| *conversion == Conversion::CpuNv12);
    candidates
}

#[derive(Clone, Debug)]
pub struct EncoderSettings {
    pub codec: Codec,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub bitrate_bps: u32,
    pub max_bitrate_bps: u32,
    pub profile: &'static str,
}

#[derive(Debug)]
pub struct EncodedFrame {
    pub data: Vec<u8>,
    pub timestamp_ns: u64,
    pub duration_ns: u64,
    pub is_keyframe: bool,
}

/// Video encoder owned and polled on the native capture worker.
pub struct Encoder {
    pipeline: Pipeline,
    input: Object,
    element: Object,
    factory: &'static str,
    conversion: Conversion,
    #[cfg(target_os = "linux")]
    va_input: Option<crate::pipeline::VaInput>,
    settings: EncoderSettings,
    in_flight: usize,
    force_keyframe: bool,
    draining: bool,
}

impl Encoder {
    /// Verify encoder candidates in priority order using the first real frame.
    pub fn start(
        settings: &EncoderSettings,
        pixels: &[u8],
        timestamp_ns: u64,
    ) -> Result<(Self, Vec<EncodedFrame>)> {
        Self::start_frame(settings, EncoderInput::Bgra(pixels), timestamp_ns)
    }

    /// Start the best available encoder for the frame's storage and negotiated profile.
    pub fn start_frame(
        settings: &EncoderSettings,
        frame: EncoderInput<'_>,
        timestamp_ns: u64,
    ) -> Result<(Self, Vec<EncodedFrame>)> {
        Self::start_with(settings.codec.factories(), settings, frame, timestamp_ns)
    }

    /// Whether the capture worker can request NV12 VA surfaces for this codec.
    /// A real frame still has to pass the encoder's first-packet probe.
    #[cfg(target_os = "linux")]
    #[must_use]
    pub fn va_capture_available(codec: Codec) -> bool {
        ffi::api().is_ok_and(|api| {
            ["vapostproc", "appsrc", "appsink", codec.parser()]
                .iter()
                .all(|name| api.has_factory(name))
                && codec
                    .factories()
                    .iter()
                    .any(|name| name.starts_with("va") && api.has_factory(name))
        })
    }

    /// Start only x264 after the caller has exhausted its native hardware backends.
    pub fn start_x264(
        settings: &EncoderSettings,
        pixels: &[u8],
        timestamp_ns: u64,
    ) -> Result<(Self, Vec<EncodedFrame>)> {
        if settings.codec != Codec::H264 {
            return Err(Error::Pipeline("x264 only supports H.264".into()));
        }
        Self::start_with(
            &["x264enc"],
            settings,
            EncoderInput::Bgra(pixels),
            timestamp_ns,
        )
    }

    fn start_with(
        factories: &[&'static str],
        settings: &EncoderSettings,
        frame: EncoderInput<'_>,
        timestamp_ns: u64,
    ) -> Result<(Self, Vec<EncodedFrame>)> {
        validate(settings, frame)?;
        let api = ffi::api()?;
        let mut errors = Vec::new();
        for (factory, conversion) in
            encoder_candidates(factories, frame, settings, |name| api.has_factory(name))
        {
            match Self::open(settings, factory, conversion, frame, timestamp_ns) {
                Ok(value) => {
                    tracing::info!(factory, ?conversion, codec = ?settings.codec, "GStreamer video encoder started");
                    return Ok(value);
                }
                Err(error) => {
                    tracing::debug!(factory, ?conversion, %error, "GStreamer encoder candidate failed");
                    errors.push(format!("{factory} ({conversion:?}): {error}"));
                }
            }
        }
        if errors.is_empty() {
            Err(Error::Unavailable(format!(
                "no supported {:?} video encoder is installed",
                settings.codec
            )))
        } else {
            Err(Error::Pipeline(errors.join("; ")))
        }
    }

    fn open(
        settings: &EncoderSettings,
        factory: &'static str,
        conversion: Conversion,
        frame: EncoderInput<'_>,
        timestamp_ns: u64,
    ) -> Result<(Self, Vec<EncodedFrame>)> {
        let description = description(settings, factory, conversion);
        let pipeline = match frame {
            #[cfg(target_os = "linux")]
            EncoderInput::Va(surface) => Pipeline::new_with_va_frame(&description, surface)?,
            _ => Pipeline::new(&description)?,
        };
        let input = pipeline.child(c"input")?;
        let element = pipeline.child(c"encoder")?;
        let mut encoder = Self {
            pipeline,
            input,
            element,
            factory,
            conversion,
            #[cfg(target_os = "linux")]
            va_input: match frame {
                EncoderInput::Va(surface) => Some(crate::pipeline::VaInput::new(surface)),
                _ => None,
            },
            settings: settings.clone(),
            in_flight: 0,
            force_keyframe: false,
            draining: false,
        };
        let mut packets = encoder.encode_frame(frame, timestamp_ns)?;
        let deadline = Instant::now() + Duration::from_secs(1);
        while packets.is_empty() && Instant::now() < deadline {
            packets.extend(encoder.pull(Duration::from_millis(20))?);
        }
        if packets.is_empty() {
            return Err(Error::Pipeline(
                "video encoder produced no first packet".into(),
            ));
        }
        Ok((encoder, packets))
    }

    pub fn encode(&mut self, pixels: &[u8], timestamp_ns: u64) -> Result<Vec<EncodedFrame>> {
        self.encode_frame(EncoderInput::Bgra(pixels), timestamp_ns)
    }

    pub fn encode_frame(
        &mut self,
        frame: EncoderInput<'_>,
        timestamp_ns: u64,
    ) -> Result<Vec<EncodedFrame>> {
        validate(&self.settings, frame)?;
        if !Conversion::candidates(self.factory, frame, &self.settings).contains(&self.conversion) {
            return Err(Error::Pipeline("encoder input memory type changed".into()));
        }
        let packets = self.poll_output()?;
        if self.draining {
            return Err(Error::Ended);
        }
        // Drop the new input under pressure; the caller retains its newest owned
        // desktop frame. Never accumulate unbounded raw frames inside appsrc.
        if self.in_flight >= MAX_IN_FLIGHT {
            return Ok(packets);
        }
        #[cfg(target_os = "linux")]
        if let (EncoderInput::Va(surface), Some(va_input)) = (frame, self.va_input.as_mut()) {
            // A running preview can retain its target size through a source
            // mode change. Queue the negotiated caps before the matching frame.
            va_input.configure(surface, &self.input, self.settings.fps)?;
        }
        let api = self.input.api;
        if self.force_keyframe {
            // SAFETY: The constructor transfers a valid upstream event. Sending
            // transfers its ownership even when the element rejects the event.
            let event = unsafe { (api.force_key_unit)(ffi::CLOCK_TIME_NONE, 1, 0) };
            if event.is_null() {
                return Err(Error::Pipeline("cannot allocate keyframe request".into()));
            }
            // SAFETY: element is a live encoder; event is owned above.
            if unsafe { (api.element_send_event)(self.element.ptr.as_ptr(), event) } == 0 {
                return Err(Error::Pipeline(
                    "video encoder rejected keyframe request".into(),
                ));
            }
            self.force_keyframe = false;
        }
        let (width, height) = input_size(&self.settings, self.factory);
        let mut buffer = frame.buffer(
            api,
            self.settings.width,
            self.settings.height,
            width,
            height,
        )?;
        // SAFETY: Each input owns a new writable GstBuffer header. Shared
        // pixel memory and the retained capture frame remain untouched.
        unsafe {
            let header = buffer.as_mut();
            header.pts = timestamp_ns;
            header.dts = timestamp_ns;
            header.duration = self.frame_duration();
        }
        // SAFETY: input is appsrc and takes buffer ownership for every return code.
        let flow = unsafe { (api.source_push_buffer)(self.input.ptr.as_ptr(), buffer.as_ptr()) };
        if flow < 0 {
            self.pipeline.check_error()?;
            return Err(Error::Pipeline(format!(
                "encoder input flow failed ({flow})"
            )));
        }
        self.in_flight += 1;
        Ok(packets)
    }

    fn frame_duration(&self) -> u64 {
        Duration::from_secs_f64(1.0 / self.settings.fps).as_nanos() as u64
    }

    fn pull(&mut self, timeout: Duration) -> Result<Option<EncodedFrame>> {
        let Some(sample) = self.pipeline.pull(timeout)? else {
            return Ok(None);
        };
        let (timestamp_ns, duration_ns, is_keyframe) = sample.timing()?;
        if timestamp_ns == ffi::CLOCK_TIME_NONE {
            return Err(Error::Pipeline("encoded frame has no timestamp".into()));
        }
        let timestamp_ns = sample.running_time(timestamp_ns)?;
        let data = sample.bytes()?;
        if data.is_empty() {
            return Ok(None);
        }
        self.in_flight = self.in_flight.saturating_sub(1);
        Ok(Some(EncodedFrame {
            data,
            timestamp_ns,
            is_keyframe,
            duration_ns: if duration_ns == ffi::CLOCK_TIME_NONE {
                self.frame_duration()
            } else {
                duration_ns
            },
        }))
    }

    pub fn poll_output(&mut self) -> Result<Vec<EncodedFrame>> {
        let mut packets = Vec::new();
        while let Some(packet) = self.pull(Duration::ZERO)? {
            packets.push(packet);
        }
        Ok(packets)
    }

    pub fn request_keyframe(&mut self) {
        self.force_keyframe = true;
    }

    pub fn set_bitrate(&self, average: u32, maximum: u32) -> Result<()> {
        if average == 0 || (maximum != 0 && maximum < average) {
            return Err(Error::Pipeline("invalid encoder bitrate".into()));
        }
        set_property(
            &self.element,
            c"bitrate",
            &bitrate_property(self.factory, average).to_string(),
        )?;
        if self.factory.starts_with("nv") {
            set_property(
                &self.element,
                c"max-bitrate",
                &bitrate_property(self.factory, maximum).to_string(),
            )?;
        }
        self.pipeline.check_error()
    }

    pub fn flush(&mut self) -> Result<Vec<EncodedFrame>> {
        if !self.draining {
            // SAFETY: input is a retained appsrc; EOS is sent only once.
            if unsafe { (self.input.api.source_end_of_stream)(self.input.ptr.as_ptr()) } < 0 {
                return Err(Error::Pipeline("cannot finish encoder input".into()));
            }
            self.draining = true;
        }
        let mut packets = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            match self.pull(Duration::from_millis(20)) {
                Ok(Some(packet)) => packets.push(packet),
                Err(Error::Ended) => return Ok(packets),
                Err(error) => return Err(error),
                Ok(None) => {}
            }
            if Instant::now() >= deadline {
                return Err(Error::Pipeline("video encoder did not finish".into()));
            }
        }
    }
}

fn validate(settings: &EncoderSettings, frame: EncoderInput<'_>) -> Result<()> {
    frame.validate_layout(settings.width, settings.height)?;
    if settings.width == 0
        || settings.height == 0
        || !settings.fps.is_finite()
        || !(0.001..=1000.0).contains(&settings.fps)
        || settings.bitrate_bps == 0
        || (settings.max_bitrate_bps != 0 && settings.max_bitrate_bps < settings.bitrate_bps)
        || !settings.codec.accepts_profile(settings.profile)
    {
        return Err(Error::Pipeline("invalid video encoder input".into()));
    }
    Ok(())
}

// nvcodec labels these properties "kbit/sec" but multiplies them by 1024;
// VA and x264 use decimal kbps for the bitrate property.
// See GStreamer's sys/nvcodec/gstnvh264encoder.cpp (set_format/check_reconfigure):
// https://github.com/GStreamer/gstreamer/blob/1.26/subprojects/gst-plugins-bad/sys/nvcodec/gstnvh264encoder.cpp
fn bitrate_property(factory: &str, bits_per_second: u32) -> u32 {
    let unit = if factory.starts_with("nv") {
        1024
    } else {
        1000
    };
    bits_per_second.div_ceil(unit)
}

// x264 rejects odd 4:2:0 dimensions, so its input drops a trailing odd column
// and row.
fn input_size(settings: &EncoderSettings, factory: &str) -> (u32, u32) {
    let mask = if factory == "x264enc" { !1 } else { !0 };
    (settings.width & mask, settings.height & mask)
}

fn description(settings: &EncoderSettings, factory: &str, conversion: Conversion) -> String {
    let bitrate = bitrate_property(factory, settings.bitrate_bps);
    let baseline = settings.profile == "constrained-baseline";
    let (width, height) = input_size(settings, factory);
    let encoder = if factory == "x264enc" {
        // Explicit properties override the preset and tuning, so CABAC and 8x8
        // transforms follow the negotiated profile. Zero-latency tuning turns
        // the two threads into slice threads, which add no frame delay.
        format!(
            "x264enc name=encoder bitrate={bitrate} speed-preset=ultrafast \
             tune=zerolatency threads=2 byte-stream=true bframes=0 cabac={} dct8x8={}",
            !baseline,
            settings.profile == "high"
        )
    } else if factory.starts_with("nv") {
        let codec_options = match settings.codec {
            Codec::H264 => format!("bframes=0 cabac={}", !baseline),
            Codec::H265 | Codec::Av1 => "bframes=0".into(),
        };
        format!(
            "{factory} name=encoder bitrate={bitrate} max-bitrate={} rc-mode=cbr \
            rc-lookahead=0 zerolatency=true {codec_options}",
            bitrate_property(factory, settings.max_bitrate_bps),
        )
    } else {
        let codec_options = match settings.codec {
            // Three references (the VA default) can bottleneck 4K H.264
            // encoding on Intel Arc. One keeps inter-frame prediction fast.
            Codec::H264 => format!(
                "b-frames=0 ref-frames=1 cabac={} dct8x8={}",
                !baseline,
                settings.profile == "high"
            ),
            Codec::H265 => "b-frames=0".into(),
            // Unlike H26x, VA AV1 uses hierarchical golden-frame groups. Level
            // one disables future references so an idle desktop emits promptly.
            Codec::Av1 => "hierarchical-level=1".into(),
        };
        format!("{factory} name=encoder bitrate={bitrate} rate-control=cbr {codec_options}")
    };
    let media_type = settings.codec.media_type();
    let parser = settings.codec.parser();
    let parser_options = match settings.codec {
        Codec::H264 | Codec::H265 => " config-interval=-1",
        Codec::Av1 => "",
    };
    let output_caps = settings.codec.output_caps();
    let input = match conversion {
        Conversion::CpuNv12 => {
            // Split rows of one frame across a bounded number of workers.
            let threads = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
            format!("videoconvert n-threads={threads} ! video/x-raw,format=NV12 ! ")
        }
        #[cfg(target_os = "linux")]
        Conversion::VaPostproc => "vapostproc ! video/x-raw(memory:VAMemory),format=NV12 ! ".into(),
        #[cfg(target_os = "linux")]
        Conversion::VaScale => format!(
            "vapostproc add-borders=false ! video/x-raw(memory:VAMemory),format=NV12,width={width},height={height},pixel-aspect-ratio=1/1 ! "
        ),
        #[cfg(target_os = "linux")]
        Conversion::VaSurface | Conversion::NvencBgra => String::new(),
    };
    let source_caps = match conversion {
        // Each submitted surface carries its negotiated caps, including colorimetry.
        #[cfg(target_os = "linux")]
        Conversion::VaSurface | Conversion::VaScale => String::new(),
        _ => format!(
            "caps=video/x-raw,format=BGRA,width={width},height={height},framerate={}/1000",
            (settings.fps * 1000.0).round() as u32,
        ),
    };
    format!(
        "appsrc name=input is-live=true format=time block=false max-buffers=4 {source_caps} ! \
         {input}{encoder} ! {media_type},profile={} ! {parser}{parser_options} ! {output_caps} ! \
         appsink name=frames sync=false max-buffers=4 drop=false \
         enable-last-sample=false wait-on-eos=false",
        settings.profile
    )
}

#[cfg(test)]
mod tests;
