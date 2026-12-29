//! Bounded metadata frames followed by raw encoded packet bytes.

use std::io::{self, Read, Write};
use std::time::Duration;

use deskfleet_capture::Display;
use deskfleet_encoder::Codec;
use deskfleet_input::InputEvent;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::media::{DesktopConfig, Packet, budget::CaptureBudget};

const MAX_MESSAGE: usize = 256 * 1024;
const MAX_PACKET: usize = 32 * 1024 * 1024;
const MAX_BATCH: usize = 64 * 1024 * 1024;
const MAX_PACKETS: usize = 256;

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Request {
    Displays,
    AudioSupported,
    PreviewStart {
        display_id: u32,
    },
    PreviewPoll,
    Codecs {
        display_id: u32,
    },
    Start {
        config: DesktopConfig,
        codec: VideoCodec,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        audio: bool,
    },
    Poll {
        keyframe: bool,
        /// Payload targets after the shared worker reserves transport overhead
        /// and divides the peer estimate between video and enabled audio.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        budget: Option<CaptureBudget>,
        /// Stop submitting raw video while the transport is behind.
        video_paused: bool,
    },
    InputStart {
        display_id: u32,
    },
    Input {
        event: InputEvent,
    },
    RefreshInput,
    Stop,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum VideoCodec {
    H264,
    H265,
    Av1,
    PyroWave,
}

impl From<Codec> for VideoCodec {
    fn from(codec: Codec) -> Self {
        match codec {
            Codec::H264 => Self::H264,
            Codec::H265 => Self::H265,
            Codec::AV1 => Self::Av1,
            Codec::PyroWave => Self::PyroWave,
        }
    }
}

impl From<VideoCodec> for Codec {
    fn from(codec: VideoCodec) -> Self {
        match codec {
            VideoCodec::H264 => Self::H264,
            VideoCodec::H265 => Self::H265,
            VideoCodec::Av1 => Self::AV1,
            VideoCodec::PyroWave => Self::PyroWave,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct DisplayInfo {
    id: u32,
    name: Option<String>,
    display_number: Option<u32>,
    width: u32,
    height: u32,
    refresh_rate_hz: f64,
}

impl From<Display> for DisplayInfo {
    fn from(display: Display) -> Self {
        Self {
            id: display.id,
            name: display.name,
            display_number: display.display_number,
            width: display.width,
            height: display.height,
            refresh_rate_hz: display.refresh_rate_hz,
        }
    }
}

impl From<DisplayInfo> for Display {
    fn from(display: DisplayInfo) -> Self {
        Self {
            id: display.id,
            name: display.name,
            display_number: display.display_number,
            width: display.width,
            height: display.height,
            refresh_rate_hz: display.refresh_rate_hz,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Reply {
    Ready {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        clipboard: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text_input_focus: Option<deskfleet_input::TextInputFocus>,
    },
    Displays {
        displays: Vec<DisplayInfo>,
    },
    AudioSupported {
        supported: bool,
    },
    Preview {
        length: usize,
    },
    Codecs {
        codecs: Vec<String>,
    },
    Batch {
        packets: Vec<PacketInfo>,
        encoder_started: bool,
    },
    Error {
        message: String,
        encoder: bool,
    },
}

#[derive(Serialize, Deserialize)]
pub(super) struct PacketInfo {
    video: bool,
    keyframe: bool,
    length: u32,
    duration_ns: u64,
    timestamp_ns: u64,
}

pub(super) fn write_json(writer: &mut impl Write, value: &impl Serialize) -> io::Result<()> {
    let data = serde_json::to_vec(value).map_err(io::Error::other)?;
    if data.len() > MAX_MESSAGE {
        return Err(invalid("desktop IPC metadata exceeds its limit"));
    }
    writer.write_all(&(data.len() as u32).to_le_bytes())?;
    writer.write_all(&data)?;
    writer.flush()
}

pub(super) fn read_json<T: DeserializeOwned>(reader: &mut impl Read) -> io::Result<T> {
    let mut length = [0; 4];
    reader.read_exact(&mut length)?;
    let length = u32::from_le_bytes(length) as usize;
    if length == 0 || length > MAX_MESSAGE {
        return Err(invalid("invalid desktop IPC metadata length"));
    }
    let mut data = vec![0; length];
    reader.read_exact(&mut data)?;
    serde_json::from_slice(&data).map_err(|error| invalid(error.to_string()))
}

pub(super) fn write_preview(writer: &mut impl Write, jpeg: Option<&[u8]>) -> io::Result<()> {
    let bytes = jpeg.unwrap_or_default();
    write_json(
        writer,
        &Reply::Preview {
            length: bytes.len(),
        },
    )?;
    writer.write_all(bytes)?;
    writer.flush()
}

pub(super) fn read_preview(reader: &mut impl Read, length: usize) -> io::Result<Option<Vec<u8>>> {
    if length == 0 {
        return Ok(None);
    }
    if length > crate::media::preview::MAX_JPEG_BYTES {
        return Err(invalid("desktop preview exceeds its limit"));
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes)?;
    Ok(Some(bytes))
}

fn validate_packets(packets: &[PacketInfo]) -> io::Result<()> {
    if packets.len() > MAX_PACKETS {
        return Err(invalid("too many desktop packets"));
    }
    let mut total = 0usize;
    for packet in packets {
        let length = packet.length as usize;
        if length == 0 || length > MAX_PACKET {
            return Err(invalid("invalid desktop packet size"));
        }
        total = total
            .checked_add(length)
            .ok_or_else(|| invalid("desktop packet size overflow"))?;
        if total > MAX_BATCH {
            return Err(invalid("desktop packet batch exceeds its limit"));
        }
        if packet.duration_ns == 0 || packet.duration_ns > 1_000_000_000 {
            return Err(invalid("invalid desktop packet duration"));
        }
    }
    Ok(())
}

pub(super) fn write_batch(
    writer: &mut impl Write,
    packets: Vec<Packet>,
    encoder_started: bool,
) -> io::Result<()> {
    let metadata: Vec<_> = packets
        .iter()
        .map(|packet| {
            let (video, data, duration, timestamp_ns, keyframe) = match packet {
                Packet::Video(data, duration, timestamp_ns, keyframe) => {
                    (true, data, duration, *timestamp_ns, *keyframe)
                }
                Packet::Audio(data, duration, timestamp_ns) => {
                    (false, data, duration, *timestamp_ns, false)
                }
            };
            Ok(PacketInfo {
                video,
                keyframe,
                length: u32::try_from(data.len())
                    .map_err(|_| invalid("desktop packet is too large"))?,
                duration_ns: u64::try_from(duration.as_nanos())
                    .map_err(|_| invalid("desktop packet duration overflow"))?,
                timestamp_ns,
            })
        })
        .collect::<io::Result<_>>()?;
    validate_packets(&metadata)?;
    write_json(
        writer,
        &Reply::Batch {
            packets: metadata,
            encoder_started,
        },
    )?;
    for packet in packets {
        let (Packet::Video(data, ..) | Packet::Audio(data, ..)) = packet;
        writer.write_all(&data)?;
    }
    writer.flush()
}

pub(super) fn read_packets(
    reader: &mut impl Read,
    packets: Vec<PacketInfo>,
) -> io::Result<Vec<Packet>> {
    validate_packets(&packets)?;
    packets
        .into_iter()
        .map(|packet| {
            let mut data = vec![0; packet.length as usize];
            reader.read_exact(&mut data)?;
            let duration = Duration::from_nanos(packet.duration_ns);
            Ok(if packet.video {
                Packet::Video(data.into(), duration, packet.timestamp_ns, packet.keyframe)
            } else {
                Packet::Audio(data.into(), duration, packet.timestamp_ns)
            })
        })
        .collect()
}

fn invalid(message: impl Into<Box<dyn std::error::Error + Send + Sync>>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn jpeg_preview_preserves_binary_framing_and_rejects_oversized_frames() {
        let mut wire = Vec::new();
        write_preview(&mut wire, None).unwrap();
        let bytes = [0xff, 0xd8, 0, 0xff, 0xd9];
        write_preview(&mut wire, Some(&bytes)).unwrap();
        let mut reader = Cursor::new(wire);
        for expected in [None, Some(bytes.to_vec())] {
            let Reply::Preview { length } = read_json(&mut reader).unwrap() else {
                panic!("expected JPEG metadata");
            };
            assert_eq!(read_preview(&mut reader, length).unwrap(), expected);
        }
        assert_eq!(
            read_preview(&mut reader, 65_537).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn binary_video_and_audio_roundtrip_in_playback_order() {
        let bytes = vec![0, 0, 0, 1, 0xff, 0x65];
        let duration = Duration::from_millis(33);
        let timestamp_ns = 7_000_000_000;
        let mut wire = Vec::new();
        write_batch(
            &mut wire,
            vec![
                Packet::Video(bytes.clone().into(), duration, timestamp_ns, true),
                Packet::Audio(
                    vec![0xfc, 0xff, 0xfe].into(),
                    Duration::from_millis(20),
                    123_000_000,
                ),
            ],
            true,
        )
        .unwrap();
        assert!(wire.ends_with(&[0xfc, 0xff, 0xfe]));
        let mut reader = Cursor::new(wire);
        let Reply::Batch {
            packets,
            encoder_started,
        } = read_json(&mut reader).unwrap()
        else {
            panic!("expected batch")
        };
        assert!(encoder_started);
        let packets = read_packets(&mut reader, packets).unwrap();
        let Packet::Video(data, actual_duration, actual_timestamp, keyframe) = &packets[0] else {
            panic!("expected video")
        };
        assert_eq!(data, &bytes);
        assert_eq!(*actual_duration, duration);
        assert_eq!(*actual_timestamp, timestamp_ns);
        assert!(*keyframe);
        let Packet::Audio(data, duration, capture_time) = &packets[1] else {
            panic!("expected audio")
        };
        assert_eq!(data.as_ref(), &[0xfc, 0xff, 0xfe]);
        assert_eq!(*duration, Duration::from_millis(20));
        assert_eq!(*capture_time, 123_000_000);
    }

    #[test]
    fn oversized_metadata_is_rejected_before_reading_payload() {
        for length in [0u32, MAX_MESSAGE as u32 + 1, u32::MAX] {
            let result = read_json::<Request>(&mut Cursor::new(length.to_le_bytes()));
            assert_eq!(result.err().unwrap().kind(), io::ErrorKind::InvalidData);
        }
    }

    #[test]
    fn invalid_packet_batches_are_rejected_before_allocating_payloads() {
        let oversized = PacketInfo {
            video: true,
            keyframe: false,
            length: MAX_PACKET as u32 + 1,
            duration_ns: 1,
            timestamp_ns: 0,
        };
        assert_eq!(
            read_packets(&mut io::empty(), vec![oversized])
                .err()
                .unwrap()
                .kind(),
            io::ErrorKind::InvalidData
        );
        let too_many = (0..=MAX_PACKETS)
            .map(|_| PacketInfo {
                video: true,
                keyframe: false,
                length: 1,
                duration_ns: 1,
                timestamp_ns: 0,
            })
            .collect();
        assert_eq!(
            read_packets(&mut io::empty(), too_many)
                .err()
                .unwrap()
                .kind(),
            io::ErrorKind::InvalidData
        );
        let large_batch = (0..3)
            .map(|_| PacketInfo {
                video: true,
                keyframe: false,
                length: MAX_PACKET as u32,
                duration_ns: 1,
                timestamp_ns: 0,
            })
            .collect();
        assert_eq!(
            read_packets(&mut io::empty(), large_batch)
                .err()
                .unwrap()
                .kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn truncated_video_is_not_delivered_as_a_complete_packet() {
        let metadata = vec![PacketInfo {
            video: true,
            keyframe: false,
            length: 5,
            duration_ns: 1,
            timestamp_ns: 0,
        }];
        assert_eq!(
            read_packets(&mut Cursor::new([1, 2]), metadata)
                .err()
                .unwrap()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
    }

    #[test]
    fn capture_poll_carries_allocated_audio_and_video_targets_to_the_helper() {
        for audio_bps in [None, Some(16_000), Some(128_000)] {
            let budget = CaptureBudget {
                video_bps: 46_000,
                audio_bps,
            };
            let mut wire = Vec::new();
            write_json(
                &mut wire,
                &Request::Poll {
                    keyframe: true,
                    budget: Some(budget),
                    video_paused: true,
                },
            )
            .unwrap();
            let Request::Poll {
                budget: actual,
                keyframe,
                video_paused,
            } = read_json::<Request>(&mut Cursor::new(wire)).unwrap()
            else {
                panic!("expected capture poll");
            };
            assert_eq!(actual, Some(budget));
            assert!(keyframe && video_paused);
        }
    }

    #[test]
    fn protocol_accepts_only_desktop_operations() {
        let mut wire = Vec::new();
        write_json(
            &mut wire,
            &serde_json::json!({ "type": "spawn", "command": "anything" }),
        )
        .unwrap();
        assert!(read_json::<Request>(&mut Cursor::new(wire)).is_err());
    }
}
