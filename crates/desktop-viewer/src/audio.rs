//! Native Opus playout. The output device clock determines when each 20 ms packet is decoded.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use deskfleet_native::rtc::AudioReceiver;
use tokio::sync::watch;

use crate::Error;

const RATE: u32 = 48_000;
const FRAMES: usize = 960;
const WINDOW: usize = 8;
const PREFILL: u8 = 2;

enum Block {
    Silence,
    Missing,
    Packet(Bytes),
}

#[derive(Default)]
struct JitterBuffer {
    next: Option<u16>,
    packets: [Option<(u16, Bytes)>; WINDOW],
    priming: u8,
    empty: u8,
}

impl JitterBuffer {
    fn push(&mut self, sequence: u16, data: Bytes) {
        let next = *self.next.get_or_insert_with(|| {
            self.priming = PREFILL;
            sequence
        });
        let distance = sequence.wrapping_sub(next).cast_signed();
        if distance < 0 {
            if self.priming == 0 || usize::from(distance.unsigned_abs()) >= WINDOW {
                return;
            }
            self.next = Some(sequence);
        } else if usize::from(distance.unsigned_abs()) >= WINDOW {
            // Resume at the live edge after a stall instead of playing stale audio.
            *self = Self {
                next: Some(sequence),
                priming: PREFILL,
                ..Self::default()
            };
        }
        self.packets[usize::from(sequence) % WINDOW] = Some((sequence, data));
    }

    fn pop(&mut self) -> Block {
        let Some(next) = self.next else {
            return Block::Silence;
        };
        if self.priming > 0 {
            self.priming -= 1;
            return Block::Silence;
        }
        self.next = Some(next.wrapping_add(1));
        if let Some((seq, data)) = self.packets[usize::from(next) % WINDOW].take()
            && seq == next
        {
            self.empty = 0;
            return Block::Packet(data);
        }
        self.empty += 1;
        if self.empty >= WINDOW as u8 {
            *self = Self::default();
            return Block::Silence;
        }
        Block::Missing
    }
}

struct Playout {
    buffer: Arc<Mutex<JitterBuffer>>,
    decoder: opus::Decoder,
    pcm: Box<[f32; FRAMES * 2]>,
    cursor: usize,
    // Linear interpolation from Opus's 48 kHz clock to the device rate.
    previous: [f32; 2],
    current: [f32; 2],
    phase: u64,
    rate: u64,
}

impl Playout {
    fn new(buffer: Arc<Mutex<JitterBuffer>>, rate: u32) -> Result<Self, Error> {
        Ok(Self {
            buffer,
            decoder: opus::Decoder::new(RATE, opus::Channels::Stereo)?,
            pcm: Box::new([0.0; FRAMES * 2]),
            cursor: FRAMES,
            previous: [0.0; 2],
            current: [0.0; 2],
            phase: u64::from(rate),
            rate: u64::from(rate),
        })
    }

    fn read_frame(&mut self) -> [f32; 2] {
        if self.cursor == FRAMES {
            // Never block the device callback behind the network task.
            let block = self
                .buffer
                .try_lock()
                .map_or(Block::Silence, |mut buf| buf.pop());
            self.pcm.fill(0.0);
            match block {
                Block::Silence => {}
                Block::Missing => {
                    let _ = self
                        .decoder
                        .decode_float(&[], self.pcm.as_mut_slice(), false);
                }
                Block::Packet(data) => {
                    if self
                        .decoder
                        .decode_float(&data, self.pcm.as_mut_slice(), false)
                        .is_err()
                    {
                        let _ = self
                            .decoder
                            .decode_float(&[], self.pcm.as_mut_slice(), false);
                    }
                }
            }
            self.cursor = 0;
        }
        let i = self.cursor * 2;
        self.cursor += 1;
        [self.pcm[i], self.pcm[i + 1]]
    }

    fn render<T: SizedSample + FromSample<f32>>(
        &mut self,
        output: &mut [T],
        channels: usize,
        muted: bool,
    ) {
        for frame in output.chunks_exact_mut(channels) {
            while self.phase >= self.rate {
                self.phase -= self.rate;
                self.previous = self.current;
                self.current = self.read_frame();
            }
            let fraction = self.phase as f32 / self.rate as f32;
            self.phase += u64::from(RATE);
            frame.fill(T::EQUILIBRIUM);
            if !muted {
                let [left, right] = std::array::from_fn(|i| {
                    self.previous[i] + (self.current[i] - self.previous[i]) * fraction
                });
                frame[0] = T::from_sample(if channels == 1 {
                    (left + right) * 0.5
                } else {
                    left
                });
                if channels >= 2 {
                    frame[1] = T::from_sample(right);
                }
            }
        }
    }
}

struct Output {
    _stream: cpal::Stream,
    failed: Arc<AtomicBool>,
    buffer: Arc<Mutex<JitterBuffer>>,
}

impl Output {
    fn open(muted: Arc<AtomicBool>) -> Result<Self, Error> {
        #[cfg(target_os = "android")]
        if !crate::nsh_android::ANDROID_CONTEXT_READY.load(Ordering::Acquire) {
            return Err("waiting for Android audio context".into());
        }
        let device = cpal::default_host()
            .default_output_device()
            .ok_or("no audio output device")?;
        let config = device.default_output_config()?;
        let format = config.sample_format();
        let config: cpal::StreamConfig = config.into();
        let buffer = Arc::new(Mutex::new(JitterBuffer::default()));
        let playback = Playout::new(buffer.clone(), config.sample_rate)?;
        let failed = Arc::new(AtomicBool::new(false));
        let invalid = failed.clone();
        let on_error = move |error: cpal::Error| {
            if !matches!(
                error.kind(),
                cpal::ErrorKind::DeviceChanged
                    | cpal::ErrorKind::Xrun
                    | cpal::ErrorKind::RealtimeDenied
            ) {
                invalid.store(true, Ordering::Release);
            }
        };
        let stream = match format {
            SampleFormat::F32 => stream::<f32>(&device, config, playback, muted, on_error),
            SampleFormat::F64 => stream::<f64>(&device, config, playback, muted, on_error),
            SampleFormat::I8 => stream::<i8>(&device, config, playback, muted, on_error),
            SampleFormat::I16 => stream::<i16>(&device, config, playback, muted, on_error),
            SampleFormat::I24 => stream::<cpal::I24>(&device, config, playback, muted, on_error),
            SampleFormat::I32 => stream::<i32>(&device, config, playback, muted, on_error),
            SampleFormat::I64 => stream::<i64>(&device, config, playback, muted, on_error),
            SampleFormat::U8 => stream::<u8>(&device, config, playback, muted, on_error),
            SampleFormat::U16 => stream::<u16>(&device, config, playback, muted, on_error),
            SampleFormat::U24 => stream::<cpal::U24>(&device, config, playback, muted, on_error),
            SampleFormat::U32 => stream::<u32>(&device, config, playback, muted, on_error),
            SampleFormat::U64 => stream::<u64>(&device, config, playback, muted, on_error),
            _ => return Err(format!("unsupported audio output sample format {format}").into()),
        }?;
        stream.play()?;
        Ok(Self {
            _stream: stream,
            failed,
            buffer,
        })
    }
}

fn stream<T: SizedSample + FromSample<f32>>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    mut playout: Playout,
    muted: Arc<AtomicBool>,
    on_error: impl FnMut(cpal::Error) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error> {
    let channels = usize::from(config.channels);
    device.build_output_stream(
        config,
        move |out: &mut [T], _| {
            playout.render(out, channels, muted.load(Ordering::Relaxed));
        },
        on_error,
        None,
    )
}

pub(crate) async fn receive(
    mut receiver: AudioReceiver,
    muted: Arc<AtomicBool>,
    mut shutdown: watch::Receiver<bool>,
) -> Result<(), Error> {
    let mut output: Option<Output> = None;
    let mut retry = Instant::now();
    let mut reported_failure = false;
    loop {
        let packet = tokio::select! {
            biased;
            _ = shutdown.changed() => break,
            packet = receiver.next_packet() => packet?,
        };
        let Some(packet) = packet else { break };
        if output
            .as_ref()
            .is_some_and(|output| output.failed.load(Ordering::Acquire))
        {
            output = None;
        }
        if output.is_none() && Instant::now() >= retry {
            let muted = muted.clone();
            match tokio::task::spawn_blocking(move || Output::open(muted)).await? {
                Ok(device) => {
                    reported_failure = false;
                    output = Some(device);
                }
                Err(error) => {
                    if !reported_failure {
                        tracing::warn!(%error, "cannot open native viewer audio output");
                        reported_failure = true;
                    }
                    retry = Instant::now() + Duration::from_secs(1);
                }
            }
        }
        if let Some(output) = &output {
            output
                .buffer
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(packet.header.sequence_number, packet.payload);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reorders_across_wrap_conceals_loss_and_skips_stale_audio() {
        let mut buffer = JitterBuffer::default();
        let data = Bytes::from_static(&[1]);
        for sequence in [0, u16::MAX, 2] {
            buffer.push(sequence, data.clone());
        }
        assert!(matches!(buffer.pop(), Block::Silence));
        assert!(matches!(buffer.pop(), Block::Silence));
        assert!(matches!(buffer.pop(), Block::Packet(_))); // 65535
        assert!(matches!(buffer.pop(), Block::Packet(_))); // 0
        assert!(matches!(buffer.pop(), Block::Missing)); // 1
        assert!(matches!(buffer.pop(), Block::Packet(_))); // 2
        buffer.push(1, data.clone());
        assert!(matches!(buffer.pop(), Block::Missing));
        buffer.push(40, data);
        assert!(matches!(buffer.pop(), Block::Silence));
        assert!(matches!(buffer.pop(), Block::Silence));
        assert!(matches!(buffer.pop(), Block::Packet(_)));
    }

    /// Run together with deskfleet-capture's runtime_records_stereo_tone_from_default_monitor.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires a private ALSA default device routed to the deskfleet_test PulseAudio sink"]
    fn runtime_plays_opus_tone_on_private_output() {
        assert_eq!(std::env::var("PULSE_SINK").as_deref(), Ok("deskfleet_test"));
        assert!(std::env::var_os("ALSA_CONFIG_PATH").is_some());
        let output = Output::open(Arc::new(AtomicBool::new(false))).unwrap();
        let mut encoder =
            opus::Encoder::new(RATE, opus::Channels::Stereo, opus::Application::Audio).unwrap();
        let mut packet = [0; 4_000];
        let mut pcm = [0.0; FRAMES * 2];
        let started = Instant::now();
        for seq in 0..100_u16 {
            for (i, frame) in pcm.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                let sample = usize::from(seq) * FRAMES + i;
                let phase = std::f32::consts::TAU * 440.0 * sample as f32 / RATE as f32;
                frame.fill(phase.sin() * 0.4);
            }
            let size = encoder.encode_float(&pcm, &mut packet).unwrap();
            output
                .buffer
                .lock()
                .unwrap()
                .push(seq, Bytes::copy_from_slice(&packet[..size]));
            let next = started + Duration::from_millis(20 * (u64::from(seq) + 1));
            std::thread::sleep(next.saturating_duration_since(Instant::now()));
        }
        assert!(!output.failed.load(Ordering::Acquire));
    }

    #[test]
    fn plays_opus_at_device_rate_and_mute_keeps_consuming() {
        let buffer = Arc::new(Mutex::new(JitterBuffer::default()));
        let mut encoder =
            opus::Encoder::new(RATE, opus::Channels::Stereo, opus::Application::Audio).unwrap();
        let mut packet = [0; 4000];
        let samples: Vec<_> = (0..FRAMES)
            .flat_map(|i| [((i as f32) * 0.2).sin() * 0.5; 2])
            .collect();
        for seq in 0..WINDOW as u16 {
            let n = encoder.encode_float(&samples, &mut packet).unwrap();
            buffer
                .lock()
                .unwrap()
                .push(seq, Bytes::copy_from_slice(&packet[..n]));
        }
        let mut player = Playout::new(buffer.clone(), 44_100).unwrap();
        let mut out = [0i16; 882]; // 20 ms on a mono 44.1 kHz device.
        player.render(&mut out, 1, true);
        player.render(&mut out, 1, true);
        player.render(&mut out, 1, true);
        assert!(out.iter().all(|&sample| sample == 0));
        let before = buffer.lock().unwrap().next;
        player.render(&mut out, 1, true);
        assert_ne!(buffer.lock().unwrap().next, before);
        player.render(&mut out, 1, false);
        assert!(out.iter().any(|&sample| sample.abs() > 100));
    }
}
