//! Opt-in Android screen capture and input via upstream `scrcpy-server` (Termux / Linux).

use std::io::{self, Read};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

use bytes::{BufMut, Bytes};
use deskfleet_capture::{CaptureError, Display};
use deskfleet_encoder::{Codec, EncoderError};
use deskfleet_input::{Backend, InputError};
use tokio::runtime::Handle;
use tokio::time::timeout;

use crate::input::socket::{ClipboardSink, InputSocket};
use crate::media::{MediaError, Packet, pipeline::CaptureBatch};
#[cfg(target_os = "linux")]
use crate::{desktop_access::DesktopAccess, media::DesktopConfig};

#[cfg(target_os = "linux")]
const DEVICE_JAR_PATH: &str = "/data/local/tmp/deskfleet-scrcpy-server.jar";
const PACKET_FLAG_CONFIG: u64 = 1 << 63;
const PACKET_FLAG_KEY_FRAME: u64 = 1 << 62;
const PACKET_PTS_MASK: u64 = (1 << 62) - 1;
const POLL_TIMEOUT: Duration = Duration::from_millis(15);

#[cfg(target_os = "linux")]
pub(crate) fn is_configured() -> bool {
    std::env::var_os("DESKFLEET_ANDROID_SCRCPY_SERVER").is_some_and(|v| !v.is_empty())
}

fn infer_version(jar: &Path) -> String {
    if let Ok(v) = std::env::var("DESKFLEET_ANDROID_SCRCPY_VERSION")
        && !v.trim().is_empty()
    {
        return v.trim().to_owned();
    }
    jar.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.strip_suffix(".jar").unwrap_or(n))
        .and_then(|n| n.strip_prefix("scrcpy-server-v"))
        .filter(|v| !v.is_empty())
        .unwrap_or("3.1")
        .to_owned()
}

fn adb_cmd(args: &[&str]) -> Command {
    let mut cmd = Command::new("adb");
    cmd.stdin(Stdio::null());
    if let Some(s) = std::env::var("DESKFLEET_ANDROID_SERIAL")
        .ok()
        .or_else(|| std::env::var("ANDROID_SERIAL").ok())
        .filter(|s| !s.trim().is_empty())
    {
        cmd.args(["-s", s.trim()]);
    }
    cmd.args(args);
    cmd
}

fn run_checked(cmd: Command, limit: Duration) -> Result<String, String> {
    // Discovery, launch and teardown all run on a blocking capture/input
    // worker. Bound the child lifetime as well as the wait for its pipes.
    let out = Handle::try_current()
        .map_err(|e| e.to_string())?
        .block_on(async {
            let mut command = tokio::process::Command::from(cmd);
            timeout(limit, command.kill_on_drop(true).output()).await
        })
        .map_err(|_| "Android command timed out".to_owned())?
        .map_err(|e| format!("Android command failed: {e}"))?;
    if !out.status.success() {
        let (err, std) = (
            String::from_utf8_lossy(&out.stderr),
            String::from_utf8_lossy(&out.stdout),
        );
        return Err(format!(
            "Android command failed: {}{}",
            err.trim(),
            std.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(target_os = "linux")]
fn setup_command(cmd: Command) -> Result<String, String> {
    run_checked(cmd, Duration::from_secs(4))
}

#[cfg(target_os = "linux")]
fn shell_cmd(script: &str) -> (Command, bool) {
    match std::env::var("DESKFLEET_ANDROID_SHELL")
        .ok()
        .as_deref()
        .map(str::trim)
    {
        Some(s) if !s.is_empty() => {
            let sh = if s == "rish" { "rish -c" } else { s };
            let mut c = Command::new("sh");
            c.stdin(Stdio::null())
                .args(["-c", &format!("{sh} \"$1\""), "sh", script]);
            (c, true)
        }
        _ => (adb_cmd(&["shell", script]), false),
    }
}

#[cfg(target_os = "linux")]
fn prepare_server() -> Result<String, String> {
    let path = std::path::PathBuf::from(
        std::env::var_os("DESKFLEET_ANDROID_SCRCPY_SERVER")
            .filter(|v| !v.is_empty())
            .ok_or("DESKFLEET_ANDROID_SCRCPY_SERVER is not set")?,
    );
    if !path.is_file() {
        return Err(format!("scrcpy-server JAR not found at {}", path.display()));
    }
    let stage = format!("cat > {DEVICE_JAR_PATH} && chmod 644 {DEVICE_JAR_PATH}");
    let (mut cmd, is_custom) = shell_cmd(&stage);
    if is_custom {
        cmd.stdin(std::fs::File::open(&path).map_err(|e| e.to_string())?);
        setup_command(cmd)?;
    } else {
        setup_command(adb_cmd(&["push", &path.to_string_lossy(), DEVICE_JAR_PATH]))?;
    }
    Ok(infer_version(&path))
}

pub(crate) enum Socket {
    Tcp(TcpStream),
    #[cfg(target_os = "linux")]
    Unix(std::os::unix::net::UnixStream),
}

impl Socket {
    fn set_timeout(&self, dur: Option<Duration>) -> io::Result<()> {
        match self {
            Self::Tcp(s) => s.set_read_timeout(dur),
            #[cfg(target_os = "linux")]
            Self::Unix(s) => s.set_read_timeout(dur),
        }
    }
    fn read_some(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Tcp(s) => s.read(buf),
            #[cfg(target_os = "linux")]
            Self::Unix(s) => s.read(buf),
        }
    }
    fn read_all(&mut self, buf: &mut [u8]) -> io::Result<()> {
        match self {
            Self::Tcp(s) => s.read_exact(buf),
            #[cfg(target_os = "linux")]
            Self::Unix(s) => s.read_exact(buf),
        }
    }
}

struct ScrcpySession {
    child: Option<tokio::process::Child>,
    adb_port: Option<u16>,
    #[cfg(target_os = "linux")]
    stderr: tokio::task::JoinSet<Vec<u8>>,
}

impl ScrcpySession {
    #[cfg(target_os = "linux")]
    fn connect(opts: &str) -> Result<(Self, Socket), String> {
        use tokio::io::AsyncReadExt;

        let ver = prepare_server()?;
        let scid = (rand::random::<u32>() & 0x7fff_ffff).max(1);
        let sock_name = format!("scrcpy_{scid:08x}");
        let script = format!(
            "CLASSPATH={DEVICE_JAR_PATH} exec app_process / com.genymobile.scrcpy.Server {ver} \
             scid={scid:08x} log_level=warn tunnel_forward=true send_device_meta=false \
             send_dummy_byte=true {opts}"
        );
        let (cmd, is_custom) = shell_cmd(&script);
        let adb_port = if is_custom {
            None
        } else {
            let p = setup_command(adb_cmd(&[
                "forward",
                "tcp:0",
                &format!("localabstract:{sock_name}"),
            ]))?;
            Some(
                p.trim()
                    .parse::<u16>()
                    .map_err(|_| "invalid adb forward port".to_owned())?,
            )
        };
        // Own the forward before launching so a failed spawn releases it.
        let mut session = Self {
            child: None,
            adb_port,
            stderr: tokio::task::JoinSet::new(),
        };
        let mut child = tokio::process::Command::from(cmd)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("failed to launch scrcpy-server: {e}"))?;
        if let Some(mut stderr) = child.stderr.take() {
            session.stderr.spawn(async move {
                // Retain only startup diagnostics. A verbose server must never
                // block waiting for the daemon to drain its stderr pipe.
                let mut prefix = Vec::new();
                let _ = (&mut stderr).take(4096).read_to_end(&mut prefix).await;
                let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
                prefix
            });
        }
        let socket = Handle::current().block_on(async {
            tokio::select! {
                status = child.wait() => {
                    let status = status.map_err(|e| e.to_string())?;
                    let error = match timeout(Duration::from_millis(200), session.stderr.join_next()).await {
                        Ok(Some(Ok(bytes))) => String::from_utf8_lossy(&bytes).trim().to_owned(),
                        _ => String::new(),
                    };
                    Err(format!("scrcpy-server exited ({status}): {error}"))
                }
                result = timeout(Duration::from_secs(5), wait_for_server(adb_port, &sock_name)) => {
                    result.map_err(|_| "timed out connecting to scrcpy-server".to_owned())
                }
            }
        })?;
        session.child = Some(child);
        Ok((session, socket))
    }
}

#[cfg(target_os = "linux")]
async fn wait_for_server(port: Option<u16>, name: &str) -> Socket {
    loop {
        if let Ok(Ok(socket)) =
            timeout(Duration::from_millis(450), connect_server(port, name)).await
        {
            return socket;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

#[cfg(target_os = "linux")]
async fn connect_server(port: Option<u16>, name: &str) -> io::Result<Socket> {
    use std::os::linux::net::SocketAddrExt;
    use tokio::io::AsyncReadExt;

    // Do not buffer beyond the scrcpy dummy byte. The capture reader takes
    // over in blocking mode, and the input reader registers with Tokio.
    if let Some(port) = port {
        let mut stream =
            tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).await?;
        stream.set_nodelay(true)?;
        if stream.read_u8().await? == 0 {
            let stream = stream.into_std()?;
            stream.set_nonblocking(false)?;
            return Ok(Socket::Tcp(stream));
        }
    } else {
        let address = std::os::unix::net::SocketAddr::from_abstract_name(name.as_bytes())?;
        let mut stream = tokio::net::UnixStream::connect_addr(&address.into()).await?;
        if stream.read_u8().await? == 0 {
            let stream = stream.into_std()?;
            stream.set_nonblocking(false)?;
            return Ok(Socket::Unix(stream));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid scrcpy dummy byte",
    ))
}

impl Drop for ScrcpySession {
    fn drop(&mut self) {
        // kill_on_drop terminates and schedules reaping without holding the
        // input lease until a stalled Android tool responds.
        drop(self.child.take());
        if let Some(port) = self.adb_port.take() {
            let remove = adb_cmd(&["forward", "--remove", &format!("tcp:{port}")]);
            if let Err(error) = run_checked(remove, Duration::from_secs(1)) {
                tracing::warn!(%error, port, "failed to remove Android forward");
            }
        }
    }
}

fn after_num<T: std::str::FromStr>(s: &str, key: &str) -> Option<T> {
    s.split_once(key)?
        .1
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect::<String>()
        .parse()
        .ok()
}

fn parse_display_info(text: &str) -> Option<Display> {
    let (mut size, mut rotated, mut fps) = (None, false, 60.0_f64);
    for line in text.lines().map(str::trim) {
        for p in ["Override size:", "Physical size:"] {
            if let Some((w, h)) = line.strip_prefix(p).and_then(|r| r.trim().split_once('x'))
                && (p.starts_with("Override") || size.is_none())
                && let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>())
                && (w > 0 && h > 0)
            {
                size = Some((w, h));
            }
        }
        if line.contains("DisplayViewport{type=INTERNAL, valid=true")
            && let (Some(w), Some(h)) = (
                after_num(line, "deviceWidth="),
                after_num(line, "deviceHeight="),
            )
            && (w > 0 && h > 0)
        {
            (size, rotated) = (Some((w, h)), false);
        } else if line.contains("mOverrideDisplayInfo")
            && ["rotation 1", "rotation 3", "ROTATION_90", "ROTATION_270"]
                .iter()
                .any(|k| line.contains(k))
        {
            rotated = true;
        }
        for key in ["renderFrameRate ", "fps="] {
            if let Some(r) = after_num::<f64>(line, key).filter(|r| (1.0..=240.0).contains(r)) {
                fps = r;
            }
        }
    }
    let (mut width, mut height) = size?;
    if rotated && width < height {
        std::mem::swap(&mut width, &mut height);
    }
    Some(Display {
        id: 0,
        name: None,
        display_number: Some(1),
        width,
        height,
        refresh_rate_hz: fps,
    })
}

fn parse_encoder_list(text: &str) -> Vec<String> {
    let mut found = [false; 3];
    for lower in text.lines().map(str::to_ascii_lowercase) {
        let (Some((_, c_rest)), Some((_, e_rest))) = (
            lower.split_once("--video-codec="),
            lower.split_once("--video-encoder="),
        ) else {
            continue;
        };
        let codec = c_rest.split_whitespace().next().unwrap_or_default();
        let enc = e_rest
            .split_whitespace()
            .next()
            .unwrap_or_default()
            .trim_matches(['\'', '"']);
        if lower.contains("(sw)")
            || ["omx.google.", "c2.android."]
                .iter()
                .any(|p| enc.starts_with(p))
            || [".sw.", "ffmpeg"].iter().any(|p| enc.contains(p))
        {
            continue;
        }
        match codec {
            "av1" => found[0] = true,
            "h265" => found[1] = true,
            "h264" => found[2] = true,
            _ => {}
        }
    }
    ["av1", "h265", "h264"]
        .into_iter()
        .zip(found)
        .filter(|&(_, ok)| ok)
        .map(|(n, _)| n.to_owned())
        .collect()
}

#[cfg(target_os = "linux")]
pub(crate) fn displays_sync() -> Result<Vec<Display>, CaptureError> {
    let out =
        setup_command(shell_cmd("wm size; dumpsys display").0).map_err(CaptureError::Platform)?;
    parse_display_info(&out)
        .map(|d| vec![d])
        .ok_or_else(|| CaptureError::Platform("could not parse Android display size".to_owned()))
}

#[cfg(target_os = "linux")]
pub(crate) fn supported_video_codecs_sync(display_id: u32) -> Result<Vec<String>, MediaError> {
    if display_id != 0 {
        return Err(MediaError::DisplayNotFound(display_id));
    }
    let ver = prepare_server().map_err(CaptureError::Platform)?;
    let cmd = format!(
        "CLASSPATH={DEVICE_JAR_PATH} app_process / com.genymobile.scrcpy.Server {ver} \
         log_level=info list_encoders=true cleanup=false"
    );
    Ok(parse_encoder_list(
        &setup_command(shell_cmd(&cmd).0).map_err(CaptureError::Platform)?,
    ))
}

#[cfg(target_os = "linux")]
pub(crate) async fn check_access() -> Result<DesktopAccess, String> {
    tokio::task::spawn_blocking(|| {
        displays_sync().map_err(|e| e.to_string())?;
        Ok(DesktopAccess {
            screen_capture: true,
            control: true,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "linux")]
pub(crate) async fn supported() -> Result<bool, String> {
    tokio::task::spawn_blocking(|| {
        if let Err(error) = displays_sync() {
            tracing::warn!(%error, "Android scrcpy display probe failed");
            return Ok(false);
        }
        match supported_video_codecs_sync(0) {
            Ok(codecs) => Ok(!codecs.is_empty()),
            Err(error) => {
                tracing::warn!(%error, "Android scrcpy codec probe failed");
                Ok(false)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) struct ScrcpyCapture {
    _session: Option<ScrcpySession>,
    socket: Socket,
    frame_duration: Duration,
    config_csd: Vec<u8>,
    resume_keyframe: bool,
    has_video: bool,
}

impl ScrcpyCapture {
    #[cfg(target_os = "linux")]
    pub(crate) fn open(
        config: DesktopConfig,
        codec: Codec,
        audio: bool,
    ) -> Result<Self, MediaError> {
        if audio {
            return Err(MediaError::InvalidConfig(
                "Android system audio is unavailable",
            ));
        }
        let disp = displays_sync()?
            .into_iter()
            .find(|d| d.id == config.display_id)
            .ok_or(MediaError::DisplayNotFound(config.display_id))?;
        let fps = config.fps.min(disp.refresh_rate_hz).clamp(1.0, 240.0);
        let max_size = config
            .max_width
            .map(|_| {
                let (w, h) = config.output_dimensions(disp.width, disp.height);
                format!(" max_size={}", w.max(h))
            })
            .unwrap_or_default();
        let opts = format!(
            "video=true audio=false control=false cleanup=false send_codec_meta=true \
             send_frame_meta=true video_codec={} video_bit_rate={} max_fps={} \
             video_codec_options=i-frame-interval=1{max_size}",
            codec.as_str(),
            config.bitrate_bps,
            fps.round() as u32
        );
        let (session, socket) = ScrcpySession::connect(&opts)
            .map_err(|e| MediaError::VideoEncoder(EncoderError::Platform(e)))?;
        Self::from_socket(
            Some(session),
            socket,
            codec,
            Duration::from_secs_f64(1.0 / fps),
        )
    }

    fn from_socket(
        session: Option<ScrcpySession>,
        mut socket: Socket,
        codec: Codec,
        frame_duration: Duration,
    ) -> Result<Self, MediaError> {
        socket
            .set_timeout(Some(Duration::from_secs(5)))
            .map_err(|e| CaptureError::Platform(e.to_string()))?;
        let mut meta = [0u8; 12];
        socket
            .read_all(&mut meta)
            .map_err(|e| MediaError::VideoEncoder(EncoderError::Platform(e.to_string())))?;
        let expected = match codec {
            Codec::H264 => 0x6832_3634,
            Codec::H265 => 0x6832_3635,
            Codec::AV1 => 0x0061_7631,
            Codec::PyroWave => {
                return Err(MediaError::VideoEncoder(EncoderError::Unsupported(
                    "Android scrcpy does not encode PyroWave",
                )));
            }
        };
        let [id, w, h] = [0, 4, 8].map(|i| u32::from_be_bytes(meta[i..i + 4].try_into().unwrap()));
        if id != expected || w == 0 || h == 0 {
            return Err(MediaError::VideoEncoder(EncoderError::Platform(
                "invalid scrcpy codec header".into(),
            )));
        }
        socket
            .set_timeout(Some(POLL_TIMEOUT))
            .map_err(|e| CaptureError::Platform(e.to_string()))?;
        Ok(Self {
            _session: session,
            socket,
            frame_duration,
            config_csd: Vec::new(),
            resume_keyframe: true,
            has_video: false,
        })
    }

    pub(crate) fn poll(
        &mut self,
        _keyframe: bool,
        video_paused: bool,
    ) -> Result<CaptureBatch, MediaError> {
        let mut packets = Vec::new();
        for _ in 0..8 {
            let Some((pts_flags, mut data)) = self.read_frame()? else {
                break;
            };
            if pts_flags & PACKET_FLAG_CONFIG != 0 {
                self.config_csd = data;
                continue;
            }
            if video_paused {
                self.resume_keyframe = true;
                continue;
            }
            let is_key = pts_flags & PACKET_FLAG_KEY_FRAME != 0;
            if self.resume_keyframe && !is_key {
                continue;
            }
            (self.resume_keyframe, self.has_video) = (false, true);
            if is_key && !self.config_csd.is_empty() {
                data.splice(0..0, self.config_csd.iter().copied());
            }
            let pts_ns = (pts_flags & PACKET_PTS_MASK).saturating_mul(1_000);
            packets.push(Packet::Video(
                Bytes::from(data),
                self.frame_duration,
                pts_ns,
                is_key,
            ));
            break;
        }
        Ok(CaptureBatch {
            packets,
            encoder_started: true,
        })
    }

    fn read_frame(&mut self) -> Result<Option<(u64, Vec<u8>)>, MediaError> {
        let mut hdr = [0u8; 12];
        match self.socket.read_some(&mut hdr[..1]) {
            Ok(0) => return Err(self.fail("scrcpy video stream closed")),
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
        self.socket
            .set_timeout(Some(Duration::from_secs(2)))
            .map_err(|e| self.fail(&e.to_string()))?;
        let res = (|| -> io::Result<(u64, Vec<u8>)> {
            self.socket.read_all(&mut hdr[1..])?;
            let pts_flags = u64::from_be_bytes(hdr[..8].try_into().unwrap());
            let len = u32::from_be_bytes(hdr[8..12].try_into().unwrap()) as usize;
            if len > 16 * 1024 * 1024 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "oversized scrcpy frame",
                ));
            }
            let mut buf = vec![0u8; len];
            self.socket.read_all(&mut buf)?;
            Ok((pts_flags, buf))
        })();
        let restore = self.socket.set_timeout(Some(POLL_TIMEOUT));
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

    #[cfg(target_os = "linux")]
    pub(crate) fn stop(self) -> Result<(), MediaError> {
        Ok(())
    }
}

pub(crate) struct ScrcpyInput {
    socket: InputSocket,
    _session: Option<ScrcpySession>,
    width: u16,
    height: u16,
    x: f64,
    y: f64,
    touch_down: bool,
    mods: i32,
}

impl ScrcpyInput {
    #[cfg(target_os = "linux")]
    pub(crate) fn open(display_id: u32) -> Result<Self, InputError> {
        let disp = displays_sync()
            .map_err(|e| InputError::Platform(e.to_string()))?
            .into_iter()
            .find(|d| d.id == display_id)
            .ok_or(InputError::Unsupported("display was not found"))?;
        let (session, socket) = ScrcpySession::connect(
            "video=false audio=false control=true cleanup=true clipboard_autosync=true",
        )
        .map_err(InputError::Platform)?;
        Self::from_socket(
            Some(session),
            socket,
            disp.width.min(u32::from(u16::MAX)) as u16,
            disp.height.min(u32::from(u16::MAX)) as u16,
        )
    }

    fn from_socket(
        session: Option<ScrcpySession>,
        socket: Socket,
        width: u16,
        height: u16,
    ) -> Result<Self, InputError> {
        let socket = match socket {
            Socket::Tcp(s) => InputSocket::tcp(s, read_device_clipboard)?,
            #[cfg(target_os = "linux")]
            Socket::Unix(s) => InputSocket::unix(s, read_device_clipboard)?,
        };
        Ok(Self {
            _session: session,
            socket,
            width: width.max(2),
            height: height.max(2),
            x: 0.5,
            y: 0.5,
            touch_down: false,
            mods: 0,
        })
    }

    fn coords(&self) -> (i32, i32) {
        (
            (self.x * f64::from(self.width - 1)).round() as i32,
            (self.y * f64::from(self.height - 1)).round() as i32,
        )
    }

    fn send_touch(&mut self, action: u8, action_btn: u32, buttons: u32) -> Result<(), InputError> {
        let (px, py) = self.coords();
        let mut msg = [0u8; 32];
        let mut b = &mut msg[..];
        b.put_u8(2);
        b.put_u8(action);
        b.put_u64(0xffff_ffff_ffff_fffe);
        b.put_i32(px);
        b.put_i32(py);
        b.put_u16(self.width);
        b.put_u16(self.height);
        b.put_u16(if self.touch_down { 0xffff } else { 0 });
        b.put_u32(action_btn);
        b.put_u32(buttons);
        self.socket.write(&msg)
    }

    fn send_keycode(
        &mut self,
        keycode: i32,
        pressed: bool,
        repeat: bool,
    ) -> Result<(), InputError> {
        let mut msg = [0u8; 14];
        let mut b = &mut msg[..];
        b.put_u8(0);
        b.put_u8(u8::from(!pressed));
        b.put_i32(keycode);
        b.put_i32(i32::from(pressed && repeat));
        b.put_i32(self.mods);
        self.socket.write(&msg)
    }
}

impl Backend for ScrcpyInput {
    fn move_pointer(&mut self, x: f64, y: f64) -> Result<(), InputError> {
        (self.x, self.y) = (x, y);
        let (action, btns) = if self.touch_down { (2, 1) } else { (7, 0) };
        self.send_touch(action, 0, btns)
    }

    fn button(&mut self, button: u8, pressed: bool) -> Result<(), InputError> {
        match button {
            0 => {
                self.touch_down = pressed;
                self.send_touch(u8::from(!pressed), 1, u32::from(pressed))
            }
            1 => self.send_keycode(3, pressed, false),
            2 | 3 => self.send_keycode(4, pressed, false),
            4 => self.send_keycode(187, pressed, false),
            _ => Ok(()),
        }
    }

    fn wheel(&mut self, dx: f64, dy: f64) -> Result<(), InputError> {
        let fp = |px: f64| {
            ((-px / 100.0) * 2048.0)
                .round()
                .clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16
        };
        let (h, v) = (fp(dx), fp(dy));
        if h == 0 && v == 0 {
            return Ok(());
        }
        let (px, py) = self.coords();
        let mut msg = [0u8; 21];
        let mut b = &mut msg[..];
        b.put_u8(3);
        b.put_i32(px);
        b.put_i32(py);
        b.put_u16(self.width);
        b.put_u16(self.height);
        b.put_i16(h);
        b.put_i16(v);
        b.put_u32(u32::from(self.touch_down));
        self.socket.write(&msg)
    }

    fn key(&mut self, code: &str, pressed: bool, repeat: bool) -> Result<(), InputError> {
        let (kc, bit) = android_keycode(code).ok_or(InputError::UnsupportedKey)?;
        self.mods = if pressed {
            self.mods | bit
        } else {
            self.mods & !bit
        };
        self.send_keycode(kc, pressed, repeat)
    }

    fn set_clipboard(&mut self, text: &str) -> Result<(), InputError> {
        let bytes = text.as_bytes();
        let mut msg = Vec::with_capacity(14 + bytes.len());
        msg.put_u8(9); // TYPE_SET_CLIPBOARD
        msg.put_u64(0); // sequence = 0 (no ACK message needed)
        msg.put_u8(0); // paste = false
        msg.put_u32(bytes.len() as u32);
        msg.extend_from_slice(bytes);
        self.socket.begin_clipboard_write();
        self.socket.write(&msg)
    }

    fn clipboard_unchanged(&self) -> bool {
        self.socket.clipboard_unchanged()
    }

    fn poll_clipboard(&mut self) -> Result<Option<String>, InputError> {
        self.socket.poll_clipboard()
    }
}

async fn read_device_clipboard(
    mut reader: impl tokio::io::AsyncBufRead + Unpin,
    sink: ClipboardSink,
) -> io::Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt};

    // Keep the decoder alive across input refreshes, including a partial
    // header or payload. Only dropping the entire socket cancels these reads.
    while let Some(&kind) = reader.fill_buf().await?.first() {
        let revision = sink.revision();
        reader.consume(1);
        let skip = match kind {
            0 => {
                let len = reader.read_u32().await? as usize;
                if len <= deskfleet_input::MAX_CLIPBOARD_BYTES {
                    let mut payload = vec![0; len];
                    reader.read_exact(&mut payload).await?;
                    if let Ok(text) = String::from_utf8(payload) {
                        sink.publish(revision, text.replace('\0', ""));
                    }
                    continue;
                }
                len
            }
            1 => 8, // Clipboard acknowledgement sequence.
            2 => {
                reader.read_u16().await?; // UHID device id.
                usize::from(reader.read_u16().await?)
            }
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("unknown scrcpy device message type {kind}"),
                ));
            }
        };
        let mut discard = (&mut reader).take(skip as u64);
        tokio::io::copy(&mut discard, &mut tokio::io::sink()).await?;
    }
    Ok(())
}

const MOD_KEYS: &[(&str, i32, i32)] = &[
    ("ShiftLeft", 59, 1),
    ("ShiftRight", 60, 1),
    ("AltLeft", 57, 2),
    ("AltRight", 58, 2),
    ("ControlLeft", 113, 0x1000),
    ("ControlRight", 114, 0x1000),
    ("MetaLeft", 117, 0x10000),
    ("MetaRight", 118, 0x10000),
];
const NAMED_KEYS: &[(&str, i32)] = &[
    ("Enter", 66),
    ("NumpadEnter", 66),
    ("Escape", 111),
    ("Backspace", 67),
    ("Tab", 61),
    ("Space", 62),
    ("Delete", 112),
    ("Insert", 124),
    ("Home", 122),
    ("End", 123),
    ("PageUp", 92),
    ("PageDown", 93),
    ("ArrowUp", 19),
    ("ArrowDown", 20),
    ("ArrowLeft", 21),
    ("ArrowRight", 22),
    ("Minus", 69),
    ("Equal", 70),
    ("BracketLeft", 71),
    ("BracketRight", 72),
    ("Backslash", 73),
    ("Semicolon", 74),
    ("Quote", 75),
    ("Backquote", 68),
    ("Comma", 55),
    ("Period", 56),
    ("Slash", 76),
    ("CapsLock", 115),
];

fn android_keycode(code: &str) -> Option<(i32, i32)> {
    if let Some(&(_, kc, bit)) = MOD_KEYS.iter().find(|&&(k, _, _)| k == code) {
        return Some((kc, bit));
    }
    if let [b @ b'A'..=b'Z'] = code.strip_prefix("Key").map_or(&[][..], str::as_bytes) {
        return Some((i32::from(b - b'A') + 29, 0));
    }
    for (p, base) in [("Digit", 7), ("Numpad", 144)] {
        if let [b @ b'0'..=b'9'] = code.strip_prefix(p).map_or(&[][..], str::as_bytes) {
            return Some((i32::from(b - b'0') + base, 0));
        }
    }
    if let Some(n) = code
        .strip_prefix('F')
        .and_then(|s| s.parse::<i32>().ok())
        .filter(|n| (1..=12).contains(n))
    {
        return Some((n + 130, 0));
    }
    NAMED_KEYS
        .iter()
        .find(|&&(k, _)| k == code)
        .map(|&(_, kc)| (kc, 0))
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::net::TcpListener;

    use deskfleet_input::{InputEvent, InputSession};

    use super::*;

    #[cfg(unix)]
    #[test]
    fn android_commands_have_a_deadline() {
        let runtime = crate::input::socket::test_runtime();
        let _context = runtime.enter();
        let mut cmd = Command::new("sleep");
        cmd.arg("10");
        assert_eq!(
            run_checked(cmd, Duration::from_millis(20)).unwrap_err(),
            "Android command timed out"
        );
    }

    #[test]
    fn parses_display_and_hardware_encoders() {
        assert_eq!(
            infer_version(Path::new("/opt/scrcpy-server-v3.2.jar")),
            "3.2"
        );
        let disp = parse_display_info(
            "Physical size: 1080x2400\nmOverrideDisplayInfo=DisplayInfo{\"Built-in\", rotation 1, fps=120.0}\n",
        )
        .unwrap();
        assert_eq!(
            (disp.width, disp.height, disp.refresh_rate_hz),
            (2400, 1080, 120.0)
        );
        let encoders = parse_encoder_list(
            "  --video-codec=h264 --video-encoder='c2.android.avc.encoder' (sw)\n\
               --video-codec=h264 --video-encoder='c2.qti.avc.encoder' (hw)\n\
               --video-codec=av1 --video-encoder='c2.qti.av1.encoder' (hw)\n",
        );
        assert_eq!(encoders, vec!["av1", "h264"]);
    }

    #[test]
    fn capture_prepends_config_csd_onto_keyframes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let writer = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            s.write_all(&0x6832_3634u32.to_be_bytes()).unwrap();
            s.write_all(&1080u32.to_be_bytes()).unwrap();
            s.write_all(&2400u32.to_be_bytes()).unwrap();
            for (flags, data) in [
                (PACKET_FLAG_CONFIG, &[0, 0, 0, 1, 0x67][..]),
                (PACKET_FLAG_KEY_FRAME | 5_000, &[0, 0, 0, 1, 0x65][..]),
            ] {
                s.write_all(&flags.to_be_bytes()).unwrap();
                s.write_all(&(data.len() as u32).to_be_bytes()).unwrap();
                s.write_all(data).unwrap();
            }
        });
        let client = TcpStream::connect(addr).unwrap();
        let mut cap = ScrcpyCapture::from_socket(
            None,
            Socket::Tcp(client),
            Codec::H264,
            Duration::from_millis(16),
        )
        .unwrap();
        writer.join().unwrap();
        let batch = cap.poll(true, false).unwrap();
        assert_eq!(batch.packets.len(), 1);
        let Packet::Video(bytes, _, pts_ns, is_key) = &batch.packets[0] else {
            panic!()
        };
        assert!(*is_key && *pts_ns == 5_000_000);
        assert_eq!(&bytes[..], &[0, 0, 0, 1, 0x67, 0, 0, 0, 1, 0x65]);
    }

    #[test]
    fn input_encodes_packets_and_releases_held_state_on_drop() {
        let runtime = crate::input::socket::test_runtime();
        let _context = runtime.enter();
        let _control = crate::input::INPUT_TEST_LOCK.blocking_lock();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        {
            let mut s = InputSession::with_backend(|| {
                ScrcpyInput::from_socket(None, Socket::Tcp(client), 1001, 2001)
            })
            .unwrap();
            s.handle(InputEvent::PointerButton {
                button: 0,
                pressed: true,
                x: 0.5,
                y: 0.25,
            })
            .unwrap();
            s.handle(InputEvent::Key {
                code: "KeyA".into(),
                pressed: true,
                repeat: false,
            })
            .unwrap();
            s.handle(InputEvent::Wheel {
                delta_x: 0.0,
                delta_y: 100.0,
            })
            .unwrap();
        }
        let mut buf = Vec::new();
        server.read_to_end(&mut buf).unwrap();
        assert_eq!(buf.len(), 145);
        assert_eq!(
            (buf[32], buf[33], buf[64], buf[69], buf[78]),
            (2, 0, 0, 29, 3)
        );
        assert_eq!((buf[99], buf[100], buf[113], buf[114]), (0, 1, 2, 1));
    }

    #[test]
    fn input_sets_and_polls_scrcpy_clipboard_packets() {
        let runtime = crate::input::socket::test_runtime();
        let _context = runtime.enter();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        let mut input = ScrcpyInput::from_socket(None, Socket::Tcp(client), 1080, 2400).unwrap();

        deskfleet_input::Backend::set_clipboard(&mut input, "hello").unwrap();
        let mut sent = [0u8; 19];
        server.read_exact(&mut sent).unwrap();
        assert_eq!(sent[0], 9);
        assert_eq!(&sent[1..9], &[0; 8]);
        assert_eq!(sent[9], 0);
        assert_eq!(u32::from_be_bytes(sent[10..14].try_into().unwrap()), 5);
        assert_eq!(&sent[14..19], b"hello");

        // An oversized clipboard packet is drained without desynchronizing later packets.
        let oversized = vec![b'x'; deskfleet_input::MAX_CLIPBOARD_BYTES + 128];
        let mut device_msg = Vec::new();
        device_msg.put_u8(0);
        device_msg.put_u32(oversized.len() as u32);
        device_msg.extend_from_slice(&oversized);
        device_msg.put_u8(1);
        device_msg.put_u64(42);
        device_msg.put_u8(2);
        device_msg.put_u16(3);
        device_msg.put_u16(2);
        device_msg.put_u16(42);
        device_msg.put_u8(0);
        device_msg.put_u32(7);
        device_msg.extend_from_slice(b"and");
        server.write_all(&device_msg).unwrap();
        // The sender is idle in the middle of a message. Polling and injection
        // must keep working until the rest of the clipboard arrives.
        assert_eq!(input.poll_clipboard().unwrap(), None);
        input.move_pointer(0.25, 0.5).unwrap();
        let mut pointer = [0; 32];
        server.read_exact(&mut pointer).unwrap();
        assert_eq!(pointer[0], 2);
        server.write_all(b"roid").unwrap();
        input.socket.wait_for_clipboard();
        assert_eq!(
            deskfleet_input::Backend::poll_clipboard(&mut input)
                .unwrap()
                .as_deref(),
            Some("android")
        );
    }
}
