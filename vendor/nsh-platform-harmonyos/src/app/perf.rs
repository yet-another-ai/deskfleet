//! Pure formatting helpers for `nsh::fps` performance snapshots.

/// Formats a [`nsh_engine::perf::PerfSnapshot`] into a concise single-line summary
/// for the `nsh::fps` log target.
pub(crate) fn format_perf_snapshot(snap: &nsh_engine::perf::PerfSnapshot) -> String {
    let rss_mib = snap
        .process
        .memory
        .map_or(0.0, |b| b as f64 / (1024.0 * 1024.0));
    let cpu_pct = snap.process.cpu.unwrap_or(0.0);
    format!(
        "fps={:.1} max={:.1} frame={:.2}/{:.2}/{:.2}ms drop={:.1}% commits={:.1}/s js={:.2}ms layout={:.2}ms busy={:.1}% cpu={:.1}% rss={:.1}MiB",
        snap.fps,
        snap.max_fps,
        snap.frame.p50.as_secs_f64() * 1000.0,
        snap.frame.p95.as_secs_f64() * 1000.0,
        snap.frame.max.as_secs_f64() * 1000.0,
        snap.dropped * 100.0,
        snap.commits,
        snap.js.p95.as_secs_f64() * 1000.0,
        snap.layout.p95.as_secs_f64() * 1000.0,
        snap.engine_busy,
        cpu_pct,
        rss_mib,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn formats_perf_snapshot_metrics_and_defaults() {
        let mut snap = nsh_engine::perf::PerfSnapshot {
            fps: 59.8,
            max_fps: 120.0,
            frame: nsh_engine::perf::Stat {
                mean: Duration::from_micros(2100),
                p50: Duration::from_micros(1750),
                p95: Duration::from_micros(3250),
                max: Duration::from_micros(6500),
            },
            dropped: 0.025,
            commits: 12.4,
            js: nsh_engine::perf::Stat {
                p95: Duration::from_micros(900),
                ..Default::default()
            },
            layout: nsh_engine::perf::Stat {
                p95: Duration::from_micros(450),
                ..Default::default()
            },
            engine_busy: 14.2,
            process: nsh_engine::perf::ProcessSample {
                cpu: Some(18.5),
                memory: Some(128 * 1024 * 1024),
                gpu: None,
            },
            ..Default::default()
        };
        assert_eq!(
            format_perf_snapshot(&snap),
            "fps=59.8 max=120.0 frame=1.75/3.25/6.50ms drop=2.5% commits=12.4/s js=0.90ms layout=0.45ms busy=14.2% cpu=18.5% rss=128.0MiB"
        );

        snap.process = nsh_engine::perf::ProcessSample::default();
        let line = format_perf_snapshot(&snap);
        assert!(line.ends_with("cpu=0.0% rss=0.0MiB"), "{line}");
    }
}
