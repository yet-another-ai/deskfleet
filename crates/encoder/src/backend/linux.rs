use deskfleet_capture::{Frame, surface::LinuxFrameStorage};
use deskfleet_gstreamer_media::{Codec as MediaCodec, EncodedFrame, EncoderInput, EncoderSettings};

use crate::{Codec, EncodedPacket, EncoderConfig, EncoderError, H264Profile, H265Profile};

pub(crate) fn supported_codecs() -> Vec<Codec> {
    Codec::ALL
        .into_iter()
        .filter(|codec| deskfleet_gstreamer_media::has_encoder(media_codec(*codec)))
        .collect()
}

pub(crate) fn va_capture_available(codec: Codec) -> bool {
    codec != Codec::PyroWave
        && deskfleet_gstreamer_media::Encoder::va_capture_available(media_codec(codec))
}

fn media_codec(codec: Codec) -> MediaCodec {
    match codec {
        Codec::H264 => MediaCodec::H264,
        Codec::H265 => MediaCodec::H265,
        Codec::AV1 => MediaCodec::Av1,
        Codec::PyroWave => unreachable!("PyroWave uses its own Vulkan encoder"),
    }
}

pub(crate) struct PlatformEncoder {
    settings: EncoderSettings,
    active: Option<deskfleet_gstreamer_media::Encoder>,
    va_dimensions: Option<(u32, u32)>,
    keyframe: bool,
}

impl PlatformEncoder {
    pub(crate) fn new(config: &EncoderConfig) -> Result<Self, EncoderError> {
        if config.codec == Codec::H265 && config.h265_profile != H265Profile::Main {
            return Err(EncoderError::Unsupported(
                "Linux H.265 encoding requires the 8-bit Main profile",
            ));
        }
        Ok(Self {
            settings: EncoderSettings {
                codec: media_codec(config.codec),
                width: config.width,
                height: config.height,
                fps: config.fps,
                bitrate_bps: config.bitrate_bps,
                max_bitrate_bps: config.max_bitrate_bps,
                profile: match config.codec {
                    Codec::H264 => match config.h264_profile {
                        H264Profile::ConstrainedBaseline => "constrained-baseline",
                        H264Profile::Main => "main",
                        H264Profile::High => "high",
                    },
                    Codec::H265 | Codec::AV1 | Codec::PyroWave => "main",
                },
            },
            active: None,
            va_dimensions: None,
            keyframe: false,
        })
    }

    pub(crate) fn encode(&mut self, frame: &Frame) -> Result<Vec<EncodedPacket>, EncoderError> {
        let input = match frame.surface().linux_storage() {
            LinuxFrameStorage::Bgra(pixels) => EncoderInput::SharedBgra(pixels),
            LinuxFrameStorage::Va(surface) => EncoderInput::Va(surface),
        };
        let va_dimensions = match input {
            EncoderInput::Va(surface) => Some((surface.width, surface.height)),
            _ => None,
        };
        if self.va_dimensions != va_dimensions {
            // The target size can stay fixed while the portal source changes.
            // Reselect direct surface handoff or VA scaling for the new input.
            self.active = None;
            self.va_dimensions = va_dimensions;
        }
        let packets = if let Some(active) = self.active.as_mut() {
            if std::mem::take(&mut self.keyframe) {
                active.request_keyframe();
            }
            active
                .encode_frame(input, frame.timestamp_ns)
                .map_err(map_error)?
        } else {
            let (active, packets) = deskfleet_gstreamer_media::Encoder::start_frame(
                &self.settings,
                input,
                frame.timestamp_ns,
            )
            .map_err(map_error)?;
            self.active = Some(active);
            self.keyframe = false; // The initial output is already a keyframe.
            packets
        };
        Ok(convert(packets))
    }

    pub(crate) fn poll_output(&mut self) -> Result<Vec<EncodedPacket>, EncoderError> {
        self.active.as_mut().map_or_else(
            || Ok(Vec::new()),
            |active| active.poll_output().map(convert).map_err(map_error),
        )
    }

    pub(crate) fn flush(&mut self) -> Result<Vec<EncodedPacket>, EncoderError> {
        self.active.as_mut().map_or_else(
            || Ok(Vec::new()),
            |active| active.flush().map(convert).map_err(map_error),
        )
    }

    pub(crate) fn request_keyframe(&mut self) {
        self.keyframe = true;
    }

    pub(crate) fn set_bitrate(&mut self, average: u32, maximum: u32) -> Result<(), EncoderError> {
        self.active
            .as_ref()
            .ok_or(EncoderError::Unsupported(
                "encoder has not received its first frame",
            ))?
            .set_bitrate(average, maximum)
            .map_err(map_error)?;
        self.settings.bitrate_bps = average;
        self.settings.max_bitrate_bps = maximum;
        Ok(())
    }

    pub(crate) fn set_fps(&mut self, fps: f64) -> Result<(), EncoderError> {
        if self.active.is_some() {
            return Err(EncoderError::Unsupported(
                "live Linux frame-rate reconfiguration",
            ));
        }
        self.settings.fps = fps;
        Ok(())
    }
}

fn convert(packets: Vec<EncodedFrame>) -> Vec<EncodedPacket> {
    packets
        .into_iter()
        .map(|packet| EncodedPacket {
            data: packet.data,
            timestamp_ns: packet.timestamp_ns,
            duration_ns: packet.duration_ns,
            is_keyframe: packet.is_keyframe,
        })
        .collect()
}

fn map_error(error: deskfleet_gstreamer_media::Error) -> EncoderError {
    EncoderError::Platform(error.to_string())
}
