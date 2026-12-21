//! Native Opus playout. The output device clock determines when each 20 ms packet is decoded.
#![cfg_attr(target_env = "ohos", allow(unsafe_code))]

use parking_lot::Mutex;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bytes::Bytes;
#[cfg(not(target_env = "ohos"))]
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
#[cfg(not(target_env = "ohos"))]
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

    #[cfg(not(target_env = "ohos"))]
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

    #[cfg(target_env = "ohos")]
    fn render_s16le(&mut self, output: &mut [u8], muted: bool) {
        for frame in output.as_chunks_mut::<4>().0 {
            while self.phase >= self.rate {
                self.phase -= self.rate;
                self.previous = self.current;
                self.current = self.read_frame();
            }
            let fraction = self.phase as f32 / self.rate as f32;
            self.phase += u64::from(RATE);
            if muted {
                frame.fill(0);
            } else {
                let left = self.previous[0] + (self.current[0] - self.previous[0]) * fraction;
                let right = self.previous[1] + (self.current[1] - self.previous[1]) * fraction;
                let l_i16 = (left.clamp(-1.0, 1.0) * 32767.0) as i16;
                let r_i16 = (right.clamp(-1.0, 1.0) * 32767.0) as i16;
                frame[0..2].copy_from_slice(&l_i16.to_le_bytes());
                frame[2..4].copy_from_slice(&r_i16.to_le_bytes());
            }
        }
    }
}

#[cfg(not(target_env = "ohos"))]
struct Output {
    _stream: cpal::Stream,
    failed: Arc<AtomicBool>,
    buffer: Arc<Mutex<JitterBuffer>>,
}

#[cfg(not(target_env = "ohos"))]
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

#[cfg(not(target_env = "ohos"))]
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

#[cfg(target_env = "ohos")]
mod ohos_audio {
    use super::*;
    use std::ffi::c_void;

    #[repr(C)]
    struct OH_AudioStreamBuilder {
        _private: [u8; 0],
    }

    #[repr(C)]
    struct OH_AudioRenderer {
        _private: [u8; 0],
    }

    type WriteDataCallback =
        extern "C" fn(*mut OH_AudioRenderer, *mut c_void, *mut c_void, i32) -> i32;

    const AUDIOSTREAM_SUCCESS: i32 = 0;
    const AUDIOSTREAM_TYPE_RENDERER: i32 = 1;
    const AUDIOSTREAM_SAMPLE_S16LE: i32 = 1;
    const AUDIOSTREAM_ENCODING_TYPE_RAW: i32 = 0;
    const AUDIOSTREAM_USAGE_GAME: i32 = 3;
    const AUDIO_DATA_CALLBACK_RESULT_INVALID: i32 = -1;
    const AUDIO_DATA_CALLBACK_RESULT_VALID: i32 = 0;

    #[link(name = "ohaudio")]
    unsafe extern "C" {
        fn OH_AudioStreamBuilder_Create(
            builder: *mut *mut OH_AudioStreamBuilder,
            stream_type: i32,
        ) -> i32;
        fn OH_AudioStreamBuilder_Destroy(builder: *mut OH_AudioStreamBuilder) -> i32;
        fn OH_AudioStreamBuilder_SetSamplingRate(
            builder: *mut OH_AudioStreamBuilder,
            rate: i32,
        ) -> i32;
        fn OH_AudioStreamBuilder_SetChannelCount(
            builder: *mut OH_AudioStreamBuilder,
            channel_count: i32,
        ) -> i32;
        fn OH_AudioStreamBuilder_SetSampleFormat(
            builder: *mut OH_AudioStreamBuilder,
            format: i32,
        ) -> i32;
        fn OH_AudioStreamBuilder_SetEncodingType(
            builder: *mut OH_AudioStreamBuilder,
            encoding_type: i32,
        ) -> i32;
        fn OH_AudioStreamBuilder_SetRendererInfo(
            builder: *mut OH_AudioStreamBuilder,
            usage: i32,
        ) -> i32;
        fn OH_AudioStreamBuilder_SetRendererWriteDataCallback(
            builder: *mut OH_AudioStreamBuilder,
            callback: WriteDataCallback,
            user_data: *mut c_void,
        ) -> i32;
        fn OH_AudioStreamBuilder_GenerateRenderer(
            builder: *mut OH_AudioStreamBuilder,
            renderer: *mut *mut OH_AudioRenderer,
        ) -> i32;
        fn OH_AudioRenderer_Start(renderer: *mut OH_AudioRenderer) -> i32;
        fn OH_AudioRenderer_Stop(renderer: *mut OH_AudioRenderer) -> i32;
        fn OH_AudioRenderer_Release(renderer: *mut OH_AudioRenderer) -> i32;
    }

    struct CallbackContext {
        playout: Playout,
        muted: Arc<AtomicBool>,
    }

    extern "C" fn on_write_data(
        _renderer: *mut OH_AudioRenderer,
        user_data: *mut c_void,
        audio_data: *mut c_void,
        audio_data_size: i32,
    ) -> i32 {
        if user_data.is_null() || audio_data.is_null() || audio_data_size <= 0 {
            return AUDIO_DATA_CALLBACK_RESULT_INVALID;
        }
        let len = match usize::try_from(audio_data_size) {
            Ok(len) => len,
            Err(_) => return AUDIO_DATA_CALLBACK_RESULT_INVALID,
        };
        // SAFETY: `user_data` points to `CallbackContext` kept alive until after
        // `OH_AudioRenderer_Release` joins the OHAudio callback thread; `audio_data`
        // points to `len` writable PCM bytes owned by OHAudio for this callback.
        unsafe {
            let ctx = &mut *user_data.cast::<CallbackContext>();
            let bytes = std::slice::from_raw_parts_mut(audio_data.cast::<u8>(), len);
            ctx.playout
                .render_s16le(bytes, ctx.muted.load(Ordering::Relaxed));
        }
        AUDIO_DATA_CALLBACK_RESULT_VALID
    }

    pub(super) struct OhosOutput {
        renderer: *mut OH_AudioRenderer,
        ctx: *mut CallbackContext,
        pub(super) failed: Arc<AtomicBool>,
        pub(super) buffer: Arc<Mutex<JitterBuffer>>,
    }

    // SAFETY: `OH_AudioRenderer` and `CallbackContext` are accessed only through
    // OHAudio's serialized renderer lifecycle (`Start` on open, `Stop`/`Release` on drop).
    unsafe impl Send for OhosOutput {}
    // SAFETY: Shared references only read `failed` (`AtomicBool`) and `buffer` (`Mutex`).
    unsafe impl Sync for OhosOutput {}

    impl OhosOutput {
        pub(super) fn open(muted: Arc<AtomicBool>) -> Result<Self, Error> {
            let buffer = Arc::new(Mutex::new(JitterBuffer::default()));
            let playout = Playout::new(Arc::clone(&buffer), RATE)?;
            let ctx = Box::into_raw(Box::new(CallbackContext { playout, muted }));

            let mut builder: *mut OH_AudioStreamBuilder = std::ptr::null_mut();
            // SAFETY: `builder` is an out-pointer initialized by OHAudio.
            let create_rc =
                unsafe { OH_AudioStreamBuilder_Create(&mut builder, AUDIOSTREAM_TYPE_RENDERER) };
            if create_rc != AUDIOSTREAM_SUCCESS || builder.is_null() {
                // SAFETY: `ctx` was not handed to any live renderer.
                unsafe { drop(Box::from_raw(ctx)) };
                return Err(format!("OH_AudioStreamBuilder_Create failed ({create_rc})").into());
            }

            let mut renderer: *mut OH_AudioRenderer = std::ptr::null_mut();
            let check = |name: &str, rc: i32| -> Result<(), Error> {
                if rc == AUDIOSTREAM_SUCCESS {
                    Ok(())
                } else {
                    Err(format!("{name} failed ({rc})").into())
                }
            };
            // SAFETY: `builder` is valid until `OH_AudioStreamBuilder_Destroy`.
            let build_result: Result<(), Error> = unsafe {
                let res = (|| {
                    check(
                        "OH_AudioStreamBuilder_SetSamplingRate",
                        OH_AudioStreamBuilder_SetSamplingRate(builder, RATE as i32),
                    )?;
                    check(
                        "OH_AudioStreamBuilder_SetChannelCount",
                        OH_AudioStreamBuilder_SetChannelCount(builder, 2),
                    )?;
                    check(
                        "OH_AudioStreamBuilder_SetSampleFormat",
                        OH_AudioStreamBuilder_SetSampleFormat(builder, AUDIOSTREAM_SAMPLE_S16LE),
                    )?;
                    check(
                        "OH_AudioStreamBuilder_SetEncodingType",
                        OH_AudioStreamBuilder_SetEncodingType(
                            builder,
                            AUDIOSTREAM_ENCODING_TYPE_RAW,
                        ),
                    )?;
                    check(
                        "OH_AudioStreamBuilder_SetRendererInfo",
                        OH_AudioStreamBuilder_SetRendererInfo(builder, AUDIOSTREAM_USAGE_GAME),
                    )?;
                    check(
                        "OH_AudioStreamBuilder_SetRendererWriteDataCallback",
                        OH_AudioStreamBuilder_SetRendererWriteDataCallback(
                            builder,
                            on_write_data,
                            ctx.cast::<c_void>(),
                        ),
                    )?;
                    let gen_rc = OH_AudioStreamBuilder_GenerateRenderer(builder, &mut renderer);
                    if gen_rc != AUDIOSTREAM_SUCCESS || renderer.is_null() {
                        return Err(format!(
                            "OH_AudioStreamBuilder_GenerateRenderer failed ({gen_rc})"
                        )
                        .into());
                    }
                    Ok(())
                })();
                let _ = OH_AudioStreamBuilder_Destroy(builder);
                res
            };

            if let Err(error) = build_result {
                // SAFETY: No renderer was generated, so `on_write_data` will never run.
                unsafe { drop(Box::from_raw(ctx)) };
                return Err(error);
            }

            // SAFETY: `renderer` is a valid generated `OH_AudioRenderer`.
            let start_rc = unsafe { OH_AudioRenderer_Start(renderer) };
            if start_rc != AUDIOSTREAM_SUCCESS {
                // SAFETY: Release the unstarted renderer before reclaiming `ctx`.
                unsafe {
                    let _ = OH_AudioRenderer_Release(renderer);
                    drop(Box::from_raw(ctx));
                }
                return Err(format!("OH_AudioRenderer_Start failed ({start_rc})").into());
            }

            Ok(Self {
                renderer,
                ctx,
                failed: Arc::new(AtomicBool::new(false)),
                buffer,
            })
        }
    }

    impl Drop for OhosOutput {
        fn drop(&mut self) {
            // SAFETY: `Stop` + `Release` terminates the OHAudio callback thread before `ctx` drops.
            unsafe {
                let _ = OH_AudioRenderer_Stop(self.renderer);
                let _ = OH_AudioRenderer_Release(self.renderer);
                drop(Box::from_raw(self.ctx));
            }
        }
    }
}

#[cfg(target_env = "ohos")]
use ohos_audio::OhosOutput as Output;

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
        buffer.push(4 + WINDOW as u16, data); // Exactly one window ahead of the next packet.
        assert!(matches!(buffer.pop(), Block::Silence));
        assert!(matches!(buffer.pop(), Block::Silence));
        assert!(matches!(buffer.pop(), Block::Packet(_)));
    }

    #[test]
    fn late_packets_cannot_overwrite_reused_slots_across_sequence_wrap() {
        let mut buffer = JitterBuffer::default();
        let window = WINDOW as u16;
        let push = |buffer: &mut JitterBuffer, offset: u16| {
            let sequence = (u16::MAX - 2).wrapping_add(offset);
            buffer.push(sequence, Bytes::copy_from_slice(&offset.to_be_bytes()));
        };
        push(&mut buffer, 0);
        for offset in (1..window).rev() {
            push(&mut buffer, offset);
        }
        for _ in 0..PREFILL {
            assert!(matches!(buffer.pop(), Block::Silence));
        }
        for offset in 0..2 * window {
            let Block::Packet(data) = buffer.pop() else {
                panic!("expected packet at offset {offset}");
            };
            assert_eq!(data.as_ref(), offset.to_be_bytes());
            if offset < window {
                push(&mut buffer, offset + window);
                push(&mut buffer, offset); // Late duplicate maps to the same slot.
            }
        }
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
                .push(seq, Bytes::copy_from_slice(&packet[..n]));
        }
        let mut player = Playout::new(buffer.clone(), 44_100).unwrap();
        let mut out = [0i16; 882]; // 20 ms on a mono 44.1 kHz device.
        player.render(&mut out, 1, true);
        player.render(&mut out, 1, true);
        player.render(&mut out, 1, true);
        assert!(out.iter().all(|&sample| sample == 0));
        let before = buffer.lock().next;
        player.render(&mut out, 1, true);
        assert_ne!(buffer.lock().next, before);
        player.render(&mut out, 1, false);
        assert!(out.iter().any(|&sample| sample.abs() > 100));
    }
}
