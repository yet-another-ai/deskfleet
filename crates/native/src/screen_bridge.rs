//! Opt-in external TCP screen and input bridge across Linux, macOS, and Windows.
//!
//! Configured via `DESKFLEET_SCREEN_BRIDGE_ADDR` (optional
//! `DESKFLEET_SCREEN_BRIDGE_TOKEN` and `DESKFLEET_SCREEN_BRIDGE_SCOPE`). Each
//! bridge self-describes its `scope` (`"self"` or `"external"`), displays,
//! codecs (`h264`, `h265`, `av1`), and input capability over `INFO`.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use bytes::Bytes;
use deskfleet_capture::{CaptureError, Display};
use deskfleet_encoder::{Codec, EncoderError};
use deskfleet_input::{Backend, InputError};
use serde::Deserialize;

use crate::desktop_access::DesktopAccess;
use crate::media::{
    DesktopConfig, MediaError, Packet, budget::CaptureBudget, pipeline::CaptureBatch,
};
use crate::rtc::BitrateController;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_TIMEOUT: Duration = Duration::from_millis(15);
const MAX_LINE_BYTES: usize = 64 * 1024;
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const FRAME_KIND_KEEPALIVE: u8 = 0;
const FRAME_KIND_VIDEO: u8 = 1;
const FRAME_FLAG_KEYFRAME: u8 = 1;
const CMD_KEYFRAME: u8 = 1;
const CMD_BITRATE: u8 = 2;
const BITRATE_UPDATE_INTERVAL: Duration = Duration::from_millis(400);

/// Ownership scope of a bridge's screen and input signal.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BridgeScope {
    /// Represents the machine running this daemon (e.g. a mobile host VM).
    #[default]
    #[serde(rename = "self")]
    SelfHost,
    /// Represents an external target machine attached via hardware/bridge (e.g. HDMI + USB HID).
    External,
}

/// Configured TCP bridge endpoint supplied by environment variables.
#[derive(Debug, Clone, PartialEq, Eq)]
struct BridgeEndpoint {
    addr: String,
    token: String,
    /// Optional explicit scope override; `None` defers to the bridge's `INFO` response.
    scope: Option<BridgeScope>,
}

fn env_bridge_from(
    addr: Option<&str>,
    token: Option<&str>,
    scope: Option<&str>,
) -> Option<BridgeEndpoint> {
    let addr = addr.map(str::trim).filter(|v| !v.is_empty())?.to_owned();
    let token = token.unwrap_or_default().trim().to_owned();
    let scope = match scope.map(str::trim) {
        Some("self") => Some(BridgeScope::SelfHost),
        Some("external") => Some(BridgeScope::External),
        _ => None,
    };
    Some(BridgeEndpoint { addr, token, scope })
}

fn env_bridge() -> Option<BridgeEndpoint> {
    let addr = std::env::var("DESKFLEET_SCREEN_BRIDGE_ADDR").ok();
    let token = std::env::var("DESKFLEET_SCREEN_BRIDGE_TOKEN").ok();
    let scope = std::env::var("DESKFLEET_SCREEN_BRIDGE_SCOPE").ok();
    env_bridge_from(addr.as_deref(), token.as_deref(), scope.as_deref())
}

/// Fast non-blocking check for whether the configured bridge may own this machine's `self` desktop.
pub(crate) fn has_self_bridge_candidate() -> bool {
    env_bridge().is_some_and(|bridge| bridge.scope != Some(BridgeScope::External))
}

#[derive(Debug, Clone, Deserialize)]
struct HostDisplayInfo {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    width: u32,
    #[serde(default)]
    height: u32,
    #[serde(default = "default_fps")]
    fps: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct HostScreenInfo {
    pub(crate) available: bool,
    #[serde(default)]
    pub(crate) scope: BridgeScope,
    #[serde(default)]
    pub(crate) control: bool,
    #[serde(default)]
    pub(crate) name: Option<String>,
    #[serde(default)]
    pub(crate) width: u32,
    #[serde(default)]
    pub(crate) height: u32,
    #[serde(default = "default_fps")]
    pub(crate) fps: f64,
    #[serde(default)]
    pub(crate) codecs: Vec<String>,
    #[serde(default)]
    displays: Vec<HostDisplayInfo>,
}

fn default_fps() -> f64 {
    60.0
}

fn sanitize_fps(fps: f64) -> f64 {
    if fps.is_finite() && (1.0..=240.0).contains(&fps) {
        fps
    } else {
        60.0
    }
}

fn sanitize_name(name: Option<&str>) -> Option<String> {
    name.map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn is_supported_codec(codec: &str) -> bool {
    matches!(codec, "h264" | "h265" | "av1")
}

impl HostScreenInfo {
    fn displays(&self) -> Vec<Display> {
        if !self.available {
            return Vec::new();
        }
        if !self.displays.is_empty() {
            return self
                .displays
                .iter()
                .enumerate()
                .filter(|(_, item)| item.width > 0 && item.height > 0)
                .map(|(index, item)| Display {
                    id: item.id,
                    name: sanitize_name(item.name.as_deref()),
                    display_number: u32::try_from(index + 1).ok(),
                    width: item.width,
                    height: item.height,
                    refresh_rate_hz: sanitize_fps(item.fps),
                })
                .collect();
        }
        if self.width == 0 || self.height == 0 {
            return Vec::new();
        }
        vec![Display {
            id: 0,
            name: sanitize_name(self.name.as_deref()),
            display_number: Some(1),
            width: self.width,
            height: self.height,
            refresh_rate_hz: sanitize_fps(self.fps),
        }]
    }

    fn supported_codecs(&self) -> Vec<String> {
        if !self.available {
            return Vec::new();
        }
        self.codecs
            .iter()
            .filter(|codec| is_supported_codec(codec.as_str()))
            .cloned()
            .collect()
    }
}

enum SelfBridgeResolution {
    /// No bridge claims this machine's `self` desktop; fall back to local OS desktop.
    None,
    /// A `self` bridge is configured and reachable.
    Ready(BridgeEndpoint, HostScreenInfo),
    /// A `self` bridge candidate is configured but currently unreachable.
    Unavailable(String),
}

fn resolve_self_bridge_from(bridge: &BridgeEndpoint) -> SelfBridgeResolution {
    if bridge.scope == Some(BridgeScope::External) {
        return SelfBridgeResolution::None;
    }
    match query_info_from(&bridge.addr, &bridge.token) {
        Ok(info) => {
            let effective_scope = bridge.scope.unwrap_or(info.scope);
            if effective_scope == BridgeScope::SelfHost {
                SelfBridgeResolution::Ready(bridge.clone(), info)
            } else {
                SelfBridgeResolution::None
            }
        }
        Err(error) => SelfBridgeResolution::Unavailable(error),
    }
}

fn resolve_self_bridge() -> SelfBridgeResolution {
    match env_bridge() {
        Some(bridge) => resolve_self_bridge_from(&bridge),
        None => SelfBridgeResolution::None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FrameHeader {
    kind: u8,
    flags: u8,
    pts_ns: u64,
    len: usize,
}

fn parse_frame_header(hdr: &[u8; 14]) -> io::Result<FrameHeader> {
    let [kind, flags, p0, p1, p2, p3, p4, p5, p6, p7, l0, l1, l2, l3] = *hdr;
    let pts_ns = u64::from_be_bytes([p0, p1, p2, p3, p4, p5, p6, p7]);
    let len = u32::from_be_bytes([l0, l1, l2, l3]) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "oversized screen bridge frame",
        ));
    }
    Ok(FrameHeader {
        kind,
        flags,
        pts_ns,
        len,
    })
}

fn connect_authenticated(addr: &str, token: &str) -> Result<TcpStream, String> {
    let sock_addr: SocketAddr = addr
        .parse()
        .map_err(|e| format!("invalid screen bridge address '{addr}': {e}"))?;
    let mut stream = TcpStream::connect_timeout(&sock_addr, CONNECT_TIMEOUT)
        .map_err(|e| format!("failed to connect to screen bridge {addr}: {e}"))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));
    writeln!(stream, "AUTH {token}")
        .map_err(|e| format!("failed writing screen bridge auth: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("failed flushing screen bridge auth: {e}"))?;
    let reply = read_line_raw(&mut stream)?;
    if reply != "OK" {
        return Err(format!("screen bridge rejected auth: {reply}"));
    }
    Ok(stream)
}

fn read_line_raw(reader: &mut impl Read) -> Result<String, String> {
    let mut buf = Vec::with_capacity(128);
    let mut byte = [0u8; 1];
    loop {
        match reader.read(&mut byte) {
            Ok(0) => return Err("screen bridge closed unexpectedly".to_owned()),
            Ok(_) => {
                if byte[0] == b'\n' {
                    break;
                }
                if byte[0] != b'\r' {
                    buf.push(byte[0]);
                }
                if buf.len() > MAX_LINE_BYTES {
                    return Err("screen bridge response line too long".to_owned());
                }
            }
            Err(e) => return Err(format!("screen bridge read failed: {e}")),
        }
    }
    String::from_utf8(buf).map_err(|e| format!("invalid UTF-8 from screen bridge: {e}"))
}

fn query_info_from(addr: &str, token: &str) -> Result<HostScreenInfo, String> {
    let mut stream = connect_authenticated(addr, token)?;
    writeln!(stream, "INFO").map_err(|e| format!("failed sending INFO: {e}"))?;
    stream
        .flush()
        .map_err(|e| format!("failed flushing INFO: {e}"))?;
    let line = read_line_raw(&mut stream)?;
    serde_json::from_str::<HostScreenInfo>(&line)
        .map_err(|e| format!("invalid screen bridge INFO payload: {e}"))
}

/// Probe `self` bridge displays; returns `Ok(None)` when no `self` bridge applies.
pub(crate) fn displays_sync() -> Result<Option<Vec<Display>>, CaptureError> {
    match resolve_self_bridge() {
        SelfBridgeResolution::None => Ok(None),
        SelfBridgeResolution::Ready(_, info) => Ok(Some(info.displays())),
        SelfBridgeResolution::Unavailable(error) => Err(CaptureError::Platform(error)),
    }
}

/// Probe `self` bridge codecs; returns `Ok(None)` when no `self` bridge applies.
pub(crate) fn supported_video_codecs_sync(
    display_id: u32,
) -> Result<Option<Vec<String>>, MediaError> {
    match resolve_self_bridge() {
        SelfBridgeResolution::None => Ok(None),
        SelfBridgeResolution::Ready(_, info) => {
            let displays = info.displays();
            if !displays.iter().any(|display| display.id == display_id) {
                return Err(MediaError::DisplayNotFound(display_id));
            }
            Ok(Some(info.supported_codecs()))
        }
        SelfBridgeResolution::Unavailable(error) => Err(CaptureError::Platform(error).into()),
    }
}

/// Probe `self` bridge permission status; returns `Ok(None)` when no `self` bridge applies.
pub(crate) async fn check_access() -> Result<Option<DesktopAccess>, String> {
    if !has_self_bridge_candidate() {
        return Ok(None);
    }
    tokio::task::spawn_blocking(|| match resolve_self_bridge() {
        SelfBridgeResolution::None => Ok(None),
        SelfBridgeResolution::Ready(_, info) => Ok(Some(DesktopAccess {
            screen_capture: !info.displays().is_empty() && !info.supported_codecs().is_empty(),
            control: info.available && info.control,
        })),
        SelfBridgeResolution::Unavailable(error) => {
            tracing::warn!(%error, "screen bridge access probe failed");
            Ok(Some(DesktopAccess::default()))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Probe `self` bridge support; returns `Ok(None)` when no `self` bridge applies.
pub(crate) async fn supported() -> Result<Option<bool>, String> {
    if !has_self_bridge_candidate() {
        return Ok(None);
    }
    tokio::task::spawn_blocking(|| match resolve_self_bridge() {
        SelfBridgeResolution::None => Ok(None),
        SelfBridgeResolution::Ready(_, info) => Ok(Some(
            !info.displays().is_empty() && !info.supported_codecs().is_empty(),
        )),
        SelfBridgeResolution::Unavailable(error) => {
            tracing::warn!(%error, "screen bridge support probe failed");
            Ok(Some(false))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) struct ScreenBridgeCapture {
    stream: TcpStream,
    frame_duration: Duration,
    resume_keyframe: bool,
    has_video: bool,
    bitrate: BitrateController,
    last_bitrate_at: Instant,
}

impl ScreenBridgeCapture {
    /// Open a `self` bridge capture stream if one is configured; `Ok(None)` falls back to local OS capture.
    pub(crate) fn open_self(
        config: &DesktopConfig,
        codec: Codec,
        audio: bool,
    ) -> Result<Option<Self>, MediaError> {
        let (bridge, info) = match resolve_self_bridge() {
            SelfBridgeResolution::None => return Ok(None),
            SelfBridgeResolution::Ready(bridge, info) => (bridge, info),
            SelfBridgeResolution::Unavailable(error) => {
                return Err(CaptureError::Platform(error).into());
            }
        };
        if audio {
            return Err(MediaError::InvalidConfig(
                "system audio streaming is unavailable over screen bridge",
            ));
        }
        if !info
            .displays()
            .iter()
            .any(|display| display.id == config.display_id)
        {
            return Err(MediaError::DisplayNotFound(config.display_id));
        }
        Self::open_at(&bridge.addr, &bridge.token, config.clone(), codec).map(Some)
    }

    fn open_at(
        addr: &str,
        token: &str,
        config: DesktopConfig,
        codec: Codec,
    ) -> Result<Self, MediaError> {
        let mut stream = connect_authenticated(addr, token)
            .map_err(|e| MediaError::VideoEncoder(EncoderError::Platform(e)))?;
        let fps = config.fps;
        let max_w = config.max_width.unwrap_or(0);
        let max_h = config.max_height.unwrap_or(0);
        let bitrate = BitrateController::with_initial(
            config.bitrate_ceiling(),
            CaptureBudget::initial(false, codec == Codec::PyroWave).video_bps,
        );
        if config.display_id == 0 {
            writeln!(
                stream,
                "VIDEO {} {} {} {} {}",
                codec.as_str(),
                fps.round() as u32,
                bitrate.encoder_open_bitrate_bps(),
                max_w,
                max_h,
            )
        } else {
            writeln!(
                stream,
                "VIDEO {} {} {} {} {} {}",
                codec.as_str(),
                fps.round() as u32,
                bitrate.encoder_open_bitrate_bps(),
                max_w,
                max_h,
                config.display_id,
            )
        }
        .map_err(|e| MediaError::VideoEncoder(EncoderError::Platform(e.to_string())))?;
        stream
            .flush()
            .map_err(|e| MediaError::VideoEncoder(EncoderError::Platform(e.to_string())))?;
        let reply = read_line_raw(&mut stream)
            .map_err(|e| MediaError::VideoEncoder(EncoderError::Platform(e)))?;
        if !reply.starts_with("OK") {
            return Err(MediaError::VideoEncoder(EncoderError::Platform(
                reply.strip_prefix("ERR ").unwrap_or(&reply).to_owned(),
            )));
        }
        stream
            .set_read_timeout(Some(POLL_TIMEOUT))
            .map_err(|e| CaptureError::Platform(e.to_string()))?;
        Ok(Self {
            stream,
            frame_duration: Duration::from_secs_f64(1.0 / fps),
            resume_keyframe: true,
            has_video: false,
            bitrate,
            last_bitrate_at: Instant::now(),
        })
    }

    pub(crate) fn poll(
        &mut self,
        keyframe: bool,
        estimate_bps: Option<f64>,
        video_paused: bool,
    ) -> Result<CaptureBatch, MediaError> {
        if keyframe && let Err(error) = self.stream.write_all(&[CMD_KEYFRAME]) {
            tracing::warn!(%error, "failed to send screen bridge keyframe command");
        }
        if let Some(estimate) = estimate_bps
            && self.last_bitrate_at.elapsed() >= BITRATE_UPDATE_INTERVAL
        {
            // Commit the controller only after the command succeeds, allowing
            // a failed write to retry without consuming the target change.
            let mut next = self.bitrate.clone();
            if let Some(target) = next.observe_estimate(estimate) {
                let mut cmd = [0u8; 5];
                cmd[0] = CMD_BITRATE;
                cmd[1..5].copy_from_slice(&target.to_be_bytes());
                match self.stream.write_all(&cmd) {
                    Ok(()) => {
                        self.bitrate = next;
                        self.last_bitrate_at = Instant::now();
                    }
                    Err(error) => {
                        tracing::warn!(%error, target_bps = target, "failed to send screen bridge bitrate command");
                    }
                }
            }
        }

        let mut packets = Vec::new();
        for _ in 0..8 {
            let Some((header, data)) = self.read_frame()? else {
                break;
            };
            if header.kind == FRAME_KIND_KEEPALIVE {
                continue;
            }
            if header.kind != FRAME_KIND_VIDEO || data.is_empty() {
                continue;
            }
            if video_paused {
                self.resume_keyframe = true;
                continue;
            }
            let is_key = (header.flags & FRAME_FLAG_KEYFRAME) != 0;
            if self.resume_keyframe && !is_key {
                continue;
            }
            self.resume_keyframe = false;
            self.has_video = true;
            packets.push(Packet::Video(
                Bytes::from(data),
                self.frame_duration,
                header.pts_ns,
                is_key,
            ));
            break;
        }
        Ok(CaptureBatch {
            packets,
            encoder_started: true,
        })
    }

    fn read_frame(&mut self) -> Result<Option<(FrameHeader, Vec<u8>)>, MediaError> {
        let mut hdr = [0u8; 14];
        match self.stream.read(&mut hdr[..1]) {
            Ok(0) => return Err(self.fail("screen bridge video stream closed")),
            Ok(_) => {}
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock
                        | io::ErrorKind::TimedOut
                        | io::ErrorKind::Interrupted
                ) =>
            {
                return Ok(None);
            }
            Err(e) => return Err(self.fail(&e.to_string())),
        }
        self.stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .map_err(|e| self.fail(&e.to_string()))?;
        let res = (|| -> io::Result<(FrameHeader, Vec<u8>)> {
            self.stream.read_exact(&mut hdr[1..])?;
            let header = parse_frame_header(&hdr)?;
            let mut buf = vec![0u8; header.len];
            if header.len > 0 {
                self.stream.read_exact(&mut buf)?;
            }
            Ok((header, buf))
        })();
        let restore = self.stream.set_read_timeout(Some(POLL_TIMEOUT));
        let frame = res.map_err(|e| self.fail(&e.to_string()))?;
        restore.map_err(|e| self.fail(&e.to_string()))?;
        Ok(Some(frame))
    }

    fn fail(&self, msg: &str) -> MediaError {
        if self.has_video {
            CaptureError::Platform(msg.to_owned()).into()
        } else {
            MediaError::VideoEncoder(EncoderError::Platform(msg.to_owned()))
        }
    }

    pub(crate) fn stop(self) -> Result<(), MediaError> {
        Ok(())
    }
}

pub(crate) struct ScreenBridgeInput {
    writer: TcpStream,
    reader: BufReader<TcpStream>,
}

#[derive(Deserialize)]
struct HostInputEvent {
    t: String,
    #[serde(default)]
    s: String,
}

impl ScreenBridgeInput {
    /// Open a `self` bridge input session if one is configured; `Ok(None)` falls back to local OS input.
    pub(crate) fn open_self(display_id: u32) -> Result<Option<Self>, InputError> {
        let (bridge, info) = match resolve_self_bridge() {
            SelfBridgeResolution::None => return Ok(None),
            SelfBridgeResolution::Ready(bridge, info) => (bridge, info),
            SelfBridgeResolution::Unavailable(error) => return Err(InputError::Platform(error)),
        };
        if !info
            .displays()
            .iter()
            .any(|display| display.id == display_id)
        {
            return Err(InputError::Unsupported("display was not found"));
        }
        Self::open_at(&bridge.addr, &bridge.token, display_id).map(Some)
    }

    fn open_at(addr: &str, token: &str, display_id: u32) -> Result<Self, InputError> {
        let mut stream = connect_authenticated(addr, token).map_err(InputError::Platform)?;
        if display_id == 0 {
            writeln!(stream, "INPUT")
        } else {
            writeln!(stream, "INPUT {display_id}")
        }
        .map_err(|e| InputError::Platform(e.to_string()))?;
        stream
            .flush()
            .map_err(|e| InputError::Platform(e.to_string()))?;
        let reply = read_line_raw(&mut stream).map_err(InputError::Platform)?;
        if reply != "OK" {
            let reason = reply.strip_prefix("ERR ").unwrap_or(&reply);
            return Err(InputError::Platform(reason.to_owned()));
        }
        let reader_stream = stream
            .try_clone()
            .map_err(|e| InputError::Platform(e.to_string()))?;
        reader_stream
            .set_read_timeout(Some(POLL_TIMEOUT))
            .map_err(|e| InputError::Platform(e.to_string()))?;
        Ok(Self {
            writer: stream,
            reader: BufReader::new(reader_stream),
        })
    }

    fn send_json(&mut self, value: serde_json::Value) -> Result<(), InputError> {
        let mut line =
            serde_json::to_string(&value).map_err(|e| InputError::Platform(e.to_string()))?;
        line.push('\n');
        self.writer
            .write_all(line.as_bytes())
            .map_err(|e| InputError::Platform(e.to_string()))
    }
}

impl Backend for ScreenBridgeInput {
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<(), InputError> {
        self.send_json(serde_json::json!({ "t": "move", "x": x, "y": y }))
    }

    fn button(&mut self, button: u8, pressed: bool) -> Result<(), InputError> {
        self.send_json(serde_json::json!({ "t": "btn", "b": button, "p": pressed }))
    }

    fn wheel(&mut self, dx: f64, dy: f64) -> Result<(), InputError> {
        self.send_json(serde_json::json!({ "t": "wheel", "dx": dx, "dy": dy }))
    }

    fn key(&mut self, code: &str, pressed: bool, repeat: bool) -> Result<(), InputError> {
        self.send_json(serde_json::json!({ "t": "key", "c": code, "p": pressed, "r": repeat }))
    }

    fn set_clipboard(&mut self, text: &str) -> Result<(), InputError> {
        self.send_json(serde_json::json!({ "t": "clip", "s": text }))
    }

    fn poll_clipboard(&mut self) -> Result<Option<String>, InputError> {
        let mut latest = None;
        loop {
            let mut line = String::new();
            match self.reader.read_line(&mut line) {
                Ok(0) => return Ok(latest),
                Ok(_) => {
                    if let Ok(event) = serde_json::from_str::<HostInputEvent>(line.trim())
                        && event.t == "clip"
                        && !event.s.is_empty()
                        && event.s.len() <= deskfleet_input::MAX_CLIPBOARD_BYTES
                    {
                        latest = Some(event.s);
                    }
                }
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock
                            | io::ErrorKind::TimedOut
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    return Ok(latest);
                }
                Err(e) => return Err(InputError::Platform(e.to_string())),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;
    use std::net::TcpListener;

    use super::*;

    #[test]
    fn checks_is_configured_and_parses_protocol_frames() {
        assert!(env_bridge_from(None, None, None).is_none());
        assert!(env_bridge_from(Some(""), Some("tok"), None).is_none());
        assert!(env_bridge_from(Some("  \t\n"), Some("tok"), None).is_none());
        let parsed = env_bridge_from(Some(" 127.0.0.1:4242 "), Some(" sec "), Some("external"))
            .expect("expected configured env bridge");
        assert_eq!(parsed.addr, "127.0.0.1:4242");
        assert_eq!(parsed.token, "sec");
        assert_eq!(parsed.scope, Some(BridgeScope::External));

        assert_eq!(
            read_line_raw(&mut Cursor::new(b"OK h265 1179 2556\r\n")).unwrap(),
            "OK h265 1179 2556"
        );
        assert!(read_line_raw(&mut Cursor::new(b"OK")).is_err());
        assert!(read_line_raw(&mut Cursor::new(vec![b'a'; MAX_LINE_BYTES + 2])).is_err());

        let mut hdr = [0u8; 14];
        hdr[0] = FRAME_KIND_VIDEO;
        hdr[1] = FRAME_FLAG_KEYFRAME;
        hdr[2..10].copy_from_slice(&42_000u64.to_be_bytes());
        hdr[10..14].copy_from_slice(&(MAX_FRAME_BYTES as u32).to_be_bytes());
        assert_eq!(
            parse_frame_header(&hdr).unwrap(),
            FrameHeader {
                kind: FRAME_KIND_VIDEO,
                flags: FRAME_FLAG_KEYFRAME,
                pts_ns: 42_000,
                len: MAX_FRAME_BYTES,
            }
        );
        hdr[10..14].copy_from_slice(&((MAX_FRAME_BYTES as u32) + 1).to_be_bytes());
        assert_eq!(
            parse_frame_header(&hdr).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn separates_self_and_external_bridges_and_supports_multidisplay_av1() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = std::thread::spawn(move || {
            for scope in ["external", "self"] {
                let (mut s, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert_eq!(line.trim(), "AUTH secret-123");
                s.write_all(b"OK\n").unwrap();
                line.clear();
                reader.read_line(&mut line).unwrap();
                assert_eq!(line.trim(), "INFO");
                writeln!(
                    s,
                    r#"{{"available":true,"scope":"{scope}","control":true,"name":"HDMI 1","codecs":["av1","h265","vp9"],"displays":[{{"id":0,"name":"HDMI 1","width":1920,"height":1080,"fps":60}},{{"id":1,"width":1280,"height":720,"fps":30}}]}}"#,
                )
                .unwrap();
            }
        });

        let endpoint = BridgeEndpoint {
            addr,
            token: "secret-123".into(),
            scope: None,
        };
        assert!(matches!(
            resolve_self_bridge_from(&endpoint),
            SelfBridgeResolution::None
        ));
        let SelfBridgeResolution::Ready(_, info) = resolve_self_bridge_from(&endpoint) else {
            panic!("expected self bridge");
        };
        server.join().unwrap();
        assert_eq!(info.name.as_deref(), Some("HDMI 1"));
        assert!(info.control);
        assert_eq!(info.supported_codecs(), vec!["av1", "h265"]);
        let displays = info.displays();
        assert_eq!(displays.len(), 2);
        assert_eq!((displays[1].id, displays[1].width), (1, 1280));
    }

    #[test]
    fn streams_annex_b_video_and_forwards_control_commands() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "AUTH tok");
            s.write_all(b"OK\n").unwrap();
            line.clear();
            reader.read_line(&mut line).unwrap();
            assert_eq!(
                line.trim(),
                format!(
                    "VIDEO h265 60 {} 0 0",
                    CaptureBudget::initial(false, false).video_bps
                )
            );
            s.write_all(b"OK h265 1179 2556\n").unwrap();

            // Keepalive + delta frame (skipped until first keyframe), then a keyframe.
            let mut hdr = [0u8; 14];
            hdr[0] = FRAME_KIND_KEEPALIVE;
            s.write_all(&hdr).unwrap();

            let delta = [0u8, 0, 0, 1, 0x02, 0x01];
            hdr[0] = FRAME_KIND_VIDEO;
            hdr[1] = 0;
            hdr[2..10].copy_from_slice(&1_000u64.to_be_bytes());
            hdr[10..14].copy_from_slice(&(delta.len() as u32).to_be_bytes());
            s.write_all(&hdr).unwrap();
            s.write_all(&delta).unwrap();

            let key = [0u8, 0, 0, 1, 0x26, 0x01, 0xAA];
            hdr[1] = FRAME_FLAG_KEYFRAME;
            hdr[2..10].copy_from_slice(&2_000u64.to_be_bytes());
            hdr[10..14].copy_from_slice(&(key.len() as u32).to_be_bytes());
            s.write_all(&hdr).unwrap();
            s.write_all(&key).unwrap();

            let mut cmds = [0u8; 6];
            s.read_exact(&mut cmds).unwrap();
            assert_eq!(cmds[0], CMD_KEYFRAME);
            assert_eq!(cmds[1], CMD_BITRATE);
            assert_eq!(
                u32::from_be_bytes([cmds[2], cmds[3], cmds[4], cmds[5]]),
                2_000_000
            );
        });

        let config = DesktopConfig {
            display_id: 0,
            emulator_id: None,
            fps: 60.0,
            bitrate_bps: 4_000_000,
            max_bitrate_bps: 0,
            max_width: None,
            max_height: None,
        };
        let mut cap = ScreenBridgeCapture::open_at(&addr, "tok", config, Codec::H265).unwrap();
        cap.last_bitrate_at = Instant::now() - BITRATE_UPDATE_INTERVAL;
        let batch = cap.poll(true, Some(2_000_000.0), false).unwrap();
        server.join().unwrap();
        assert_eq!(batch.packets.len(), 1);
        let Packet::Video(bytes, _, pts_ns, is_key) = &batch.packets[0] else {
            panic!("expected video packet");
        };
        assert!(*is_key);
        assert_eq!(*pts_ns, 2_000);
        assert_eq!(&bytes[..], &[0, 0, 0, 1, 0x26, 0x01, 0xAA]);
    }

    #[test]
    fn forwards_input_events_and_receives_clipboard() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        // Rendezvous so poll_clipboard runs only after host clips are on the wire.
        // A single 15ms poll can otherwise return None when the server thread is delayed.
        let (clips_sent, clips_ready) = std::sync::mpsc::sync_channel::<()>(0);
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "AUTH tok");
            s.write_all(b"OK\n").unwrap();
            line.clear();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "INPUT");
            s.write_all(b"OK\n").unwrap();
            s.write_all(br#"{"t":"clip","s":""}"#).unwrap();
            s.write_all(b"\n").unwrap();
            s.write_all(br#"{"t":"clip","s":"from-host"}"#).unwrap();
            s.write_all(b"\n").unwrap();
            s.flush().unwrap();
            clips_sent.send(()).unwrap();

            let mut received = Vec::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 {
                    break;
                }
                received.push(line.trim().to_owned());
            }
            received
        });

        let mut input = ScreenBridgeInput::open_at(&addr, "tok", 0).unwrap();
        input.move_pointer(0.5, 0.25).unwrap();
        input.button(0, true).unwrap();
        input.wheel(1.5, -12.0).unwrap();
        input.key("KeyA", true, false).unwrap();
        input.set_clipboard("to-host").unwrap();
        clips_ready.recv().unwrap();
        // poll_clipboard drains until the 15ms socket timeout; a single call can
        // still return None after only the empty host clip (or on Interrupted).
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut received = None;
        while Instant::now() < deadline && received.is_none() {
            received = input.poll_clipboard().unwrap();
        }
        assert_eq!(received.as_deref(), Some("from-host"));
        drop(input);

        let lines = server.join().unwrap();
        assert!(lines.iter().any(|l| l.contains(r#""t":"move""#)));
        assert!(
            lines
                .iter()
                .any(|l| l.contains(r#""t":"btn""#) && l.contains(r#""p":true"#))
        );
        assert!(lines.iter().any(|l| l.contains(r#""t":"wheel""#)));
        assert!(
            lines
                .iter()
                .any(|l| l.contains(r#""t":"key""#) && l.contains(r#""c":"KeyA""#))
        );
        assert!(
            lines
                .iter()
                .any(|l| l.contains(r#""t":"clip""#) && l.contains(r#""s":"to-host""#))
        );
    }
}
