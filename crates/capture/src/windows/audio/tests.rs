use super::*;
use windows::Win32::Media::Audio::{PlaySoundW, SND_MEMORY, SND_NODEFAULT, SND_SYNC};
use windows::core::PCWSTR;

#[test]
fn console_loss_releases_the_endpoint_and_resumes_in_the_same_worker() {
    let (_stop, stopping) = mpsc::channel();
    let mut console = [true, true, false, false, true].into_iter();
    let mut opens = Vec::new();
    poll_console(
        &stopping,
        || console.next().expect("worker should have stopped"),
        |endpoint| {
            opens.push(endpoint.replace(()).is_none());
            if opens.len() == 3 {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        },
    );
    assert_eq!(opens, [true, false, true]);
}

#[test]
#[ignore = "plays a short test tone on the Windows console's default playback endpoint"]
fn captures_playback_at_requested_rate_and_channels() {
    // Play mono 44.1 kHz PCM and request stereo 48 kHz output for Opus.
    let pcm: Vec<u8> = (0..17_640)
        .map(|i| (std::f64::consts::TAU * 735.0 * f64::from(i) / 44_100.0).sin())
        .flat_map(|sample| ((sample * 8000.0) as i16).to_le_bytes())
        .collect();
    let data_len = u32::try_from(pcm.len()).unwrap();
    let mut wav = Vec::from(*b"RIFF");
    wav.extend((36 + data_len).to_le_bytes());
    wav.extend(b"WAVEfmt ");
    wav.extend(16u32.to_le_bytes());
    wav.extend(1u16.to_le_bytes()); // signed PCM
    wav.extend(1u16.to_le_bytes()); // mono
    wav.extend(44_100u32.to_le_bytes());
    wav.extend(88_200u32.to_le_bytes());
    wav.extend(2u16.to_le_bytes());
    wav.extend(16u16.to_le_bytes());
    wav.extend(b"data");
    wav.extend(data_len.to_le_bytes());
    wav.extend(pcm);

    let capture = SystemAudio::new(48_000, 2);
    capture.start().expect("start loopback on default output");
    // SAFETY: with SND_MEMORY this pointer is the whole WAV, not a string.
    // SND_SYNC keeps the call from returning until Windows finishes reading it.
    assert!(unsafe {
        PlaySoundW(
            PCWSTR(wav.as_ptr().cast()),
            None,
            SND_MEMORY | SND_SYNC | SND_NODEFAULT,
        )
        .as_bool()
    });

    let deadline = Instant::now() + Duration::from_secs(2);
    let mut left = Vec::new();
    while Instant::now() < deadline {
        if let Some(frame) = capture.try_next().expect("read loopback") {
            assert_eq!(frame.sample_rate, 48_000);
            assert_eq!(frame.channels, 2);
            let (pairs, remainder) = frame.samples.as_chunks::<2>();
            assert!(remainder.is_empty());
            left.extend(pairs.iter().map(|pair| pair[0]));
        } else {
            thread::sleep(Duration::from_millis(8));
        }
        if left.len() >= 19_200 {
            break;
        }
    }
    capture.stop();

    // Goertzel energy at the transmitted tone versus two nearby frequencies.
    let energy = |frequency: f64| {
        let coeff = 2.0 * (std::f64::consts::TAU * frequency / 48_000.0).cos();
        let (mut prev, mut older) = (0.0, 0.0);
        for &sample in &left {
            (prev, older) = (f64::from(sample) + coeff * prev - older, prev);
        }
        prev * prev + older * older - coeff * prev * older
    };
    assert!(left.len() >= 4_800, "expected at least 100 ms of audio");
    assert!(
        energy(735.0) > 10.0 * energy(580.0).max(energy(860.0)),
        "missing playback tone"
    );
}
