//! Ported from dsh0416/desk-fleet, commit e4b963274b4afae8a7b8065d9efe5c6770bf9339.
//!
//! Video encoding with native hardware backends and software H.264 fallback.

mod backend;
#[cfg(any(target_os = "macos", target_os = "windows", test))]
mod bitstream;
mod error;
#[cfg(target_os = "macos")]
mod macos;
mod opus_enc;
mod packet;
mod pyrowave_enc;
#[cfg(any(target_os = "macos", target_os = "windows"))]
mod software;
mod types;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "windows")]
mod windows_mf;

pub use error::EncoderError;
pub use opus_enc::{OpusEncoder, OpusEncoderConfig, OpusPacket};
pub use packet::EncodedPacket;
pub use types::{AV1Profile, Codec, EncoderConfig, H264Profile, H265Profile};

use deskfleet_capture::Frame;

/// Whether the installed VA pipeline can consume capture-owned NV12 surfaces for this codec.
#[cfg(target_os = "linux")]
pub fn supports_va_capture(codec: Codec) -> bool {
    backend::va_capture_available(codec)
}

/// Return the video codecs available for the selected display.
///
/// Windows probes both hardware backends on the adapter that owns this display.
/// Results are queried afresh so changing displays or GPUs cannot reuse another
/// adapter's capabilities. This does not start screen capture.
pub fn supported_codecs(display_id: u32) -> Result<Vec<Codec>, EncoderError> {
    let mut codecs = backend::platform_supported_codecs(display_id)?;
    if !codecs.is_empty() && pyrowave::is_available() && !codecs.contains(&Codec::PyroWave) {
        codecs.push(Codec::PyroWave);
    }
    Ok(codecs)
}

/// Probe standard video codecs (H.264/H.265/AV1) for host-side encoding of
/// non-display sources (such as Android Emulator frames) without enumerating
/// physical displays or prompting for screen-capture permissions.
pub fn supported_codecs_for_host() -> Result<Vec<Codec>, EncoderError> {
    backend::platform_supported_codecs_for_host()
}

enum EncoderImpl {
    Platform(Box<backend::PlatformEncoder>),
    PyroWave(Box<pyrowave_enc::PyroWaveVideoEncoder>),
}

/// A video encoder with hardware priority and an optional software H.264 fallback.
pub struct Encoder {
    inner: EncoderImpl,
    width: u32,
    height: u32,
}

impl Encoder {
    /// Create a new encoder with the given configuration.
    pub fn new(config: &EncoderConfig) -> Result<Self, EncoderError> {
        config.validate()?;
        let inner = if config.codec == Codec::PyroWave {
            EncoderImpl::PyroWave(Box::new(pyrowave_enc::PyroWaveVideoEncoder::new(config)?))
        } else {
            EncoderImpl::Platform(Box::new(backend::PlatformEncoder::new(config)?))
        };
        Ok(Self {
            inner,
            width: config.width,
            height: config.height,
        })
    }

    /// Encode a captured frame.
    ///
    /// Returns any encoded packets produced so far. Because hardware encoders
    /// may work asynchronously, packets from earlier frames may be returned.
    pub fn encode(&mut self, frame: &Frame) -> Result<Vec<EncodedPacket>, EncoderError> {
        let size_supported = frame.width == self.width && frame.height == self.height;
        #[cfg(target_os = "linux")]
        let size_supported = size_supported || {
            // VA can scale a capture-owned surface while keeping it in GPU memory.
            matches!(self.inner, EncoderImpl::Platform(_))
                && matches!(
                    frame.surface().linux_storage(),
                    deskfleet_capture::surface::LinuxFrameStorage::Va(_)
                )
                && frame.width >= self.width
                && frame.height >= self.height
        };
        if !size_supported {
            return Err(EncoderError::InvalidConfig(
                "frame dimensions differ from encoder configuration".into(),
            ));
        }
        match &mut self.inner {
            EncoderImpl::Platform(encoder) => encoder.encode(frame),
            EncoderImpl::PyroWave(encoder) => encoder.encode(frame),
        }
    }

    /// Collect asynchronous output even when the desktop has not produced a new frame.
    pub fn poll_output(&mut self) -> Result<Vec<EncodedPacket>, EncoderError> {
        match &mut self.inner {
            EncoderImpl::Platform(encoder) => encoder.poll_output(),
            EncoderImpl::PyroWave(_) => Ok(Vec::new()),
        }
    }

    /// Flush any pending frames from the encoder.
    pub fn flush(&mut self) -> Result<Vec<EncodedPacket>, EncoderError> {
        match &mut self.inner {
            EncoderImpl::Platform(encoder) => encoder.flush(),
            EncoderImpl::PyroWave(_) => Ok(Vec::new()),
        }
    }

    /// Request that the next encoded frame be a keyframe.
    ///
    /// Typically called in response to a WebRTC PLI or FIR signal.
    pub fn request_keyframe(&mut self) {
        match &mut self.inner {
            EncoderImpl::Platform(encoder) => encoder.request_keyframe(),
            EncoderImpl::PyroWave(_) => {}
        }
    }

    /// Change the target and/or maximum bitrate on the live encoder session.
    pub fn set_bitrate(
        &mut self,
        avg_bitrate_bps: u32,
        max_bitrate_bps: u32,
    ) -> Result<(), EncoderError> {
        types::validate_bitrate(avg_bitrate_bps, max_bitrate_bps)?;
        match &mut self.inner {
            EncoderImpl::Platform(encoder) => encoder.set_bitrate(avg_bitrate_bps, max_bitrate_bps),
            EncoderImpl::PyroWave(encoder) => {
                encoder.set_bitrate(avg_bitrate_bps, max_bitrate_bps);
                Ok(())
            }
        }
    }

    /// Change the target frame rate on the live encoder session.
    pub fn set_fps(&mut self, fps: f64) -> Result<(), EncoderError> {
        types::validate_fps(fps)?;
        match &mut self.inner {
            EncoderImpl::Platform(encoder) => encoder.set_fps(fps),
            EncoderImpl::PyroWave(encoder) => {
                encoder.set_fps(fps);
                Ok(())
            }
        }
    }
}

#[cfg(test)]
mod tests;
