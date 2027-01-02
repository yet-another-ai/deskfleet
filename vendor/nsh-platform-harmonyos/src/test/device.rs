//! Device ownership, bounded hdc commands and temporary remote artifacts.

use super::UinputDisplayMode;
use anyhow::{Context, bail};
use std::{
    collections::BTreeSet,
    ffi::OsStr,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

static NEXT: AtomicU64 = AtomicU64::new(0);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct DisplayTarget {
    pub(super) display_id: Option<u64>,
    pub(super) display_count: usize,
    pub(super) primary_display_id: Option<u64>,
}

impl DisplayTarget {
    pub(super) fn is_secondary_display(self) -> bool {
        if self.display_count == 1 {
            return false;
        }
        match (self.display_id, self.primary_display_id) {
            (Some(did), Some(primary)) => did != primary,
            (Some(did), None) => did != 0,
            (None, _) => false,
        }
    }

    pub(super) fn is_multi_display(self) -> bool {
        self.display_count > 1 || self.is_secondary_display()
    }
}

pub(super) struct Device {
    hdc: PathBuf,
    serial: String,
    desktop: bool,
    uinput_display_mode: UinputDisplayMode,
    uinput_supports_display: bool,
    screencap_supports_display: bool,
    _lock: File,
    pub(super) cancelled: Arc<AtomicBool>,
    artifacts: PathBuf,
    forwards: Mutex<BTreeSet<String>>,
    held_mouse: Mutex<Option<(Option<u64>, i32, i32)>>,
}

impl Device {
    pub(super) fn discover(
        hdc: PathBuf,
        serial: Option<&str>,
        artifacts: PathBuf,
        cancelled: Arc<AtomicBool>,
        uinput_display_mode: UinputDisplayMode,
    ) -> anyhow::Result<Arc<Self>> {
        let mut command = Command::new(&hdc);
        command.args(["list", "targets"]);
        let output = Commands::output(command, COMMAND_TIMEOUT, Some(&cancelled))?;
        let devices: Vec<_> = output
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('['))
            .collect();
        let serial = match serial {
            Some(id) if devices.contains(&id) => id.to_owned(),
            Some(id) => bail!("hdc device {id:?} is not connected"),
            None if devices.len() == 1 => devices[0].to_owned(),
            None if devices.is_empty() => {
                bail!("no hdc device: connect a device or start an emulator")
            }
            None => bail!("multiple hdc devices: select one with --device ID"),
        };
        let key: String = serial
            .as_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let locks = std::env::temp_dir().join("nsh-harmonyos-device-locks");
        fs::create_dir_all(&locks)?;
        let mut lock = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(locks.join(key))?;
        lock.try_lock()
            .with_context(|| format!("hdc device {serial} is already used by another test run"))?;
        lock.set_len(0)?;
        writeln!(lock, "{}", std::process::id())?;
        fs::create_dir_all(&artifacts)?;
        let mut device = Self {
            hdc,
            serial,
            desktop: false,
            uinput_display_mode,
            uinput_supports_display: false,
            screencap_supports_display: false,
            _lock: lock,
            cancelled,
            artifacts,
            forwards: Mutex::default(),
            held_mouse: Mutex::default(),
        };
        device.shell(&["uitest", "--version"])?;
        device.desktop = device
            .shell(&["param", "get", "const.product.devicetype"])
            .ok()
            .is_some_and(|value| is_desktop_devicetype(&value));
        device.uinput_supports_display = match uinput_display_mode {
            UinputDisplayMode::Auto => device.probe_uinput_display_support(),
            UinputDisplayMode::Always => true,
            UinputDisplayMode::Never => false,
        };
        device.screencap_supports_display = device
            .shell(&["uitest", "help"])
            .ok()
            .is_some_and(|help| uitest_help_supports_screencap_display(&help));
        let device = Arc::new(device);
        println!("• testing on hdc device {}", device.serial);
        Ok(device)
    }

    fn probe_uinput_display_support(&self) -> bool {
        if let Ok(help) = self.shell(&["uinput", "--help"])
            && uinput_help_supports_display(&help)
        {
            return true;
        }
        self.shell(&["uinput", "-D", "0", "--help"])
            .ok()
            .is_some_and(|output| uinput_probe_accepted(&output))
    }

    pub(super) fn resolve_uinput_display(
        &self,
        desktop: bool,
        target: DisplayTarget,
    ) -> Result<Option<u64>, String> {
        resolve_uinput_display_flag(
            self.uinput_display_mode,
            self.uinput_supports_display,
            desktop,
            target,
        )
    }

    pub(super) fn resolve_screencap_display(
        &self,
        desktop: bool,
        target: DisplayTarget,
    ) -> Result<Option<u64>, String> {
        resolve_screencap_display_flag(self.screencap_supports_display, desktop, target)
    }

    pub(super) fn is_desktop(&self) -> bool {
        self.desktop
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.hdc);
        command.args(["-t", &self.serial]);
        command
    }

    pub(super) fn run(
        &self,
        args: impl IntoIterator<Item = impl AsRef<OsStr>>,
    ) -> anyhow::Result<String> {
        let mut command = self.command();
        command.args(args);
        Commands::output(command, COMMAND_TIMEOUT, Some(&self.cancelled))
    }

    pub(super) fn shell(&self, args: &[&str]) -> anyhow::Result<String> {
        self.shell_inner(args, true)
    }

    fn shell_inner(&self, args: &[&str], cancellable: bool) -> anyhow::Result<String> {
        let script = args
            .iter()
            .map(|s| quote(s))
            .collect::<anyhow::Result<Vec<_>>>()?
            .join(" ");
        let script = format!(
            "{script}; nsh_test_status=$?; printf '\\n__NSH_TEST_EXIT__:%s\\n' \"$nsh_test_status\""
        );
        let mut command = self.command();
        command.args(["shell", &script]);
        let output = Commands::output(
            command,
            COMMAND_TIMEOUT,
            cancellable.then_some(&self.cancelled),
        )?;
        shell_result(&output)
    }

    pub(super) fn stop(&self, bundle: &str) {
        let _ = self.shell_inner(&["aa", "force-stop", bundle], false);
    }

    pub(super) fn release_touch(&self, uinput_display_id: Option<u64>, x: i32, y: i32) {
        let args = release_touch_uinput_args(uinput_display_id, x, y);
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let _ = self.shell_inner(&arg_refs, false);
    }

    pub(super) fn set_held_mouse(&self, uinput_display_id: Option<u64>, x: i32, y: i32) {
        *self.held_mouse.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((uinput_display_id, x, y));
    }

    pub(super) fn clear_held_mouse(&self) {
        *self.held_mouse.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    pub(super) fn release_mouse_checked(
        &self,
        uinput_display_id: Option<u64>,
        x: i32,
        y: i32,
    ) -> anyhow::Result<()> {
        let args = release_mouse_uinput_args(uinput_display_id, x, y);
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        self.shell_inner(&arg_refs, false)?;
        self.clear_held_mouse();
        Ok(())
    }

    pub(super) fn release_held_mouse(&self) {
        let held = *self.held_mouse.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((display_id, x, y)) = held {
            let _ = self.release_mouse_checked(display_id, x, y);
        }
    }

    pub(super) fn install(&self, hap: &Path) -> anyhow::Result<()> {
        let mut command = self.command();
        command.args([OsStr::new("install"), OsStr::new("-r"), hap.as_os_str()]);
        let output = Commands::output(command, INSTALL_TIMEOUT, Some(&self.cancelled))?;
        if !output.contains("install bundle successfully") {
            bail!("hdc did not install the test host: {}", output.trim());
        }
        Ok(())
    }

    pub(super) fn launch(&self, bundle: &str, port: u16) -> anyhow::Result<()> {
        self.shell(&[
            "aa",
            "start",
            "-a",
            "EntryAbility",
            "-b",
            bundle,
            "--ps",
            "nsh.devUrl",
            &format!("ws://127.0.0.1:{port}/ws"),
        ])?;
        Ok(())
    }

    pub(super) fn artifact(&self, extension: &str, command: &[&str]) -> anyhow::Result<Vec<u8>> {
        let nonce = format!(
            "{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let name = format!("nsh-test-{nonce}.{extension}");
        let remote = format!("/data/local/tmp/{name}");
        let local = self.artifacts.join(name);
        let result = (|| {
            let mut args = command.to_vec();
            args.extend(["-p", &remote]);
            self.shell(&args)?;
            self.run([
                OsStr::new("file"),
                OsStr::new("recv"),
                OsStr::new(&remote),
                local.as_os_str(),
            ])?;
            let file = File::open(&local).context("hdc wrote no artifact")?;
            if file.metadata()?.len() > 64 << 20 {
                bail!("device artifact exceeds 64 MiB");
            }
            let mut data = Vec::new();
            file.take((64 << 20) + 1).read_to_end(&mut data)?;
            if data.len() > 64 << 20 {
                bail!("device artifact exceeds 64 MiB");
            }
            Ok(data)
        })();
        let _ = fs::remove_file(local);
        let _ = self.shell_inner(&["rm", "-f", &remote], false);
        result
    }

    pub(super) fn cleanup_forwards(&self) -> anyhow::Result<()> {
        let mut forwards = self.forwards.lock().unwrap_or_else(|e| e.into_inner());
        let mut failure = None;
        forwards.retain(|node| match self.remove_forward(node) {
            Ok(()) => false,
            Err(error) => {
                failure.get_or_insert(error);
                true
            }
        });
        failure.map_or(Ok(()), Err)
    }

    fn remove_forward(&self, node: &str) -> anyhow::Result<()> {
        let mut rport = self.command();
        rport.args(["rport", "rm", node, node]);
        if Commands::output(rport, COMMAND_TIMEOUT, None).is_ok() {
            return Ok(());
        }
        let mut fport = self.command();
        fport.args(["fport", "rm", node, node]);
        Commands::output(fport, COMMAND_TIMEOUT, None)?;
        Ok(())
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        self.release_held_mouse();
    }
}

fn release_touch_uinput_args(display_id: Option<u64>, x: i32, y: i32) -> Vec<String> {
    let mut args = vec!["uinput".to_owned()];
    if let Some(did) = display_id {
        args.push("-D".to_owned());
        args.push(did.to_string());
    }
    args.extend([
        "-T".to_owned(),
        "-u".to_owned(),
        x.to_string(),
        y.to_string(),
    ]);
    args
}

fn release_mouse_uinput_args(display_id: Option<u64>, x: i32, y: i32) -> Vec<String> {
    let (xs, ys) = (x.to_string(), y.to_string());
    let mut args = vec!["uinput".to_owned()];
    if let Some(did) = display_id {
        args.push("-D".to_owned());
        args.push(did.to_string());
    }
    args.extend([
        "-M".to_owned(),
        "-m".to_owned(),
        xs.clone(),
        ys.clone(),
        xs,
        ys,
        "1".to_owned(),
        "--trace".to_owned(),
        "-u".to_owned(),
        "0".to_owned(),
    ]);
    args
}

pub(super) struct Forward {
    device: Arc<Device>,
    node: String,
}

impl Forward {
    pub(super) fn new(device: Arc<Device>, port: u16) -> anyhow::Result<Self> {
        let node = format!("tcp:{port}");
        let mut forwards = device.forwards.lock().unwrap_or_else(|e| e.into_inner());
        if device.cancelled.load(Ordering::Acquire) {
            bail!("test run interrupted");
        }
        // Finish creating the mapping so an interrupt cannot lose its ownership.
        let mut command = device.command();
        command.args(["rport", &node, &node]);
        Commands::output(command, COMMAND_TIMEOUT, None)?;
        forwards.insert(node.clone());
        drop(forwards);
        Ok(Self { device, node })
    }
}

impl Drop for Forward {
    fn drop(&mut self) {
        let mut forwards = self
            .device
            .forwards
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if forwards.contains(&self.node) {
            match self.device.remove_forward(&self.node) {
                Ok(()) => {
                    forwards.remove(&self.node);
                }
                Err(error) => eprintln!("could not remove test forward {}: {error:#}", self.node),
            }
        }
    }
}

struct Commands;

impl Commands {
    fn output(
        mut command: Command,
        timeout: Duration,
        cancelled: Option<&AtomicBool>,
    ) -> anyhow::Result<String> {
        if cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
            bail!("test run interrupted");
        }
        let mut child = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("starting hdc")?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();
        let out = std::thread::spawn(move || Self::read(stdout));
        let err = std::thread::spawn(move || Self::read(stderr));
        let start = Instant::now();
        let mut stopped = None;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break status;
            }
            if start.elapsed() >= timeout || cancelled.is_some_and(|c| c.load(Ordering::Acquire)) {
                stopped = Some(if start.elapsed() >= timeout {
                    "hdc command timed out"
                } else {
                    "test run interrupted"
                });
                let _ = child.kill();
                break child.wait()?;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let output = format!(
            "{}{}",
            out.join()
                .map_err(|_| anyhow::anyhow!("hdc output reader panicked"))??,
            err.join()
                .map_err(|_| anyhow::anyhow!("hdc error reader panicked"))??
        );
        if let Some(reason) = stopped {
            bail!("{reason}: {output}");
        }
        if !status.success() || failed(&output) {
            bail!("hdc failed: {}", output.trim());
        }
        Ok(output)
    }

    fn read(mut reader: impl Read) -> std::io::Result<String> {
        let mut bytes = Vec::new();
        reader.by_ref().take(1 << 20).read_to_end(&mut bytes)?;
        std::io::copy(&mut reader, &mut std::io::sink())?;
        String::from_utf8(bytes)
            .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))
    }
}

fn quote(value: &str) -> anyhow::Result<String> {
    if value.contains('\0') {
        bail!("device arguments cannot contain NUL");
    }
    Ok(format!("'{}'", value.replace('\'', "'\\''")))
}

fn is_desktop_devicetype(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "2in1" | "pc" | "desktop"
    )
}

pub(super) fn resolve_uinput_display_flag(
    mode: UinputDisplayMode,
    uinput_supports_display: bool,
    desktop: bool,
    target: DisplayTarget,
) -> Result<Option<u64>, String> {
    match mode {
        UinputDisplayMode::Never => Ok(None),
        UinputDisplayMode::Always => {
            let did = target.display_id.or_else(|| {
                (target.display_count == 1)
                    .then_some(target.primary_display_id)
                    .flatten()
            });
            did.map(Some).ok_or_else(|| {
                "cannot pass -D to uinput: test window display ID is unresolved".to_owned()
            })
        }
        UinputDisplayMode::Auto => {
            if target.display_count == 1 {
                return Ok(None);
            }
            if target.is_multi_display() {
                let Some(did) = target.display_id else {
                    return Err(
                        "test window display ID is unresolved on a multi-display device".into(),
                    );
                };
                if uinput_supports_display {
                    return Ok(Some(did));
                }
                if target.is_secondary_display() {
                    return Err(format!(
                        "target window is on secondary display {did}, but this device's `uinput` does not support `-D`; move the window to the primary display or override with `--uinput-display always|never`"
                    ));
                }
                return Ok(None);
            }
            if desktop {
                let Some(did) = target.display_id else {
                    return Err("desktop test window display ID is unresolved".into());
                };
                return Ok(uinput_supports_display.then_some(did));
            }
            Ok(None)
        }
    }
}

pub(super) fn resolve_screencap_display_flag(
    screencap_supports_display: bool,
    desktop: bool,
    target: DisplayTarget,
) -> Result<Option<u64>, String> {
    if target.display_count == 1 {
        return Ok(None);
    }
    if target.is_multi_display() {
        let Some(did) = target.display_id else {
            return Err("test window display ID is unresolved on a multi-display device".into());
        };
        if screencap_supports_display {
            return Ok(Some(did));
        }
        if target.is_secondary_display() {
            return Err(format!(
                "target window is on secondary display {did}, but this device's `uitest screenCap` does not support `-d`"
            ));
        }
        return Ok(None);
    }
    if desktop {
        let Some(did) = target.display_id else {
            return Err("desktop test window display ID is unresolved".into());
        };
        return Ok(screencap_supports_display.then_some(did));
    }
    Ok(None)
}

fn uinput_help_supports_display(help: &str) -> bool {
    help.lines().any(|line| {
        line.split(|c: char| c.is_whitespace() || c == ',' || c == '|')
            .any(|token| token == "-D" || token == "--display")
    })
}

fn uinput_probe_accepted(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    lower.contains("usage:")
        && !lower.contains("unrecognized")
        && !lower.contains("invalid option")
        && !lower.contains("invalid command")
        && !lower.contains("invalid display")
}

fn uitest_help_supports_screencap_display(help: &str) -> bool {
    let mut in_screencap = false;
    for line in help.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !line.starts_with(char::is_whitespace) {
            in_screencap = line
                .split_whitespace()
                .next()
                .is_some_and(|cmd| cmd.eq_ignore_ascii_case("screenCap"));
            continue;
        }
        if in_screencap
            && trimmed
                .split(|c: char| c.is_whitespace() || c == ',' || c == '|')
                .next()
                == Some("-d")
        {
            return true;
        }
    }
    false
}

fn failed(output: &str) -> bool {
    let lower = output.to_ascii_lowercase();
    let markers = [
        "[fail]",
        "[error]",
        "error:",
        "error code:",
        "failed to",
        "missing parameter",
        "unknown command",
        "unrecognized option",
        "uinput: unrecognized option",
        "uinput: invalid option",
        "invalid displayid",
        "connect server failed",
    ];
    lower.lines().any(|line| {
        markers
            .iter()
            .any(|needle| line.trim_start().starts_with(needle))
    })
}

fn shell_result(output: &str) -> anyhow::Result<String> {
    let (text, status) = output
        .rsplit_once("__NSH_TEST_EXIT__:")
        .context("hdc returned no remote exit status")?;
    let status: i32 = status
        .trim()
        .parse()
        .context("hdc returned an invalid remote exit status")?;
    if status != 0 {
        bail!("device command exited with {status}: {}", text.trim());
    }
    Ok(text.trim_end().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shell_arguments_preserve_unicode_quotes_and_shell_syntax() {
        assert_eq!(
            quote("a'中 $HOME; $(id)\n").unwrap(),
            "'a'\\''中 $HOME; $(id)\n'"
        );
        assert_eq!(quote("").unwrap(), "''");
        assert!(quote("a\0b").is_err());
    }
    #[test]
    fn zero_exit_status_is_not_enough_for_hdc() {
        assert!(failed("[Fail] target is offline"));
        assert!(failed("error: failed to start ability."));
        assert!(failed("Missing parameter.\nUSAGE:"));
        assert!(failed(
            "uinput: unrecognized option: D\nUsage: uinput <option>"
        ));
        assert!(!failed("install bundle successfully.\n"));
        assert!(!failed("Input text: not found; error: quoted user text\n"));
        assert!(shell_result("output\n__NSH_TEST_EXIT__:127\n").is_err());
        assert!(shell_result("connection closed").is_err());
        assert_eq!(shell_result("ok\n__NSH_TEST_EXIT__:0\n").unwrap(), "ok");
    }
    #[test]
    fn detects_desktop_devicetype_only_for_2in1() {
        assert!(is_desktop_devicetype("2in1"));
        assert!(is_desktop_devicetype(" 2in1\r\n"));
        assert!(is_desktop_devicetype("2IN1"));
        assert!(is_desktop_devicetype("pc"));
        assert!(is_desktop_devicetype("desktop"));
        assert!(!is_desktop_devicetype("default"));
        assert!(!is_desktop_devicetype("phone"));
        assert!(!is_desktop_devicetype("tablet"));
        assert!(!is_desktop_devicetype(""));
    }
    #[test]
    #[cfg(unix)]
    fn commands_time_out_and_drain_large_output() {
        let mut command = Command::new("sh");
        command.args(["-c", "exec sleep 10"]);
        assert!(
            Commands::output(command, Duration::from_millis(30), None)
                .unwrap_err()
                .to_string()
                .contains("timed out")
        );
        let mut command = Command::new("sh");
        command.args(["-c", "head -c 2097152 /dev/zero"]);
        assert_eq!(
            Commands::output(command, Duration::from_secs(5), None)
                .unwrap()
                .len(),
            1 << 20
        );
    }
    #[test]
    fn release_args_include_display_flag_only_when_resolved() {
        assert_eq!(
            release_mouse_uinput_args(Some(2), 150, 240),
            [
                "uinput", "-D", "2", "-M", "-m", "150", "240", "150", "240", "1", "--trace", "-u",
                "0"
            ]
        );
        assert_eq!(
            release_mouse_uinput_args(None, 10, 20),
            [
                "uinput", "-M", "-m", "10", "20", "10", "20", "1", "--trace", "-u", "0"
            ]
        );
        assert_eq!(
            release_touch_uinput_args(Some(2), 30, 40),
            ["uinput", "-D", "2", "-T", "-u", "30", "40"]
        );
        assert_eq!(
            release_touch_uinput_args(None, 30, 40),
            ["uinput", "-T", "-u", "30", "40"]
        );
    }
    #[test]
    fn probes_uinput_and_uitest_display_capabilities() {
        let ohos7_uinput = "\
Usage: uinput <option> <command> <arg>...
The option are:
-K  --keyboard
-M  --mouse
-T  --touch";
        let master_uinput = "\
Usage: uinput <option> <command> <arg>...
-D <displayId>  --display <displayId>  -inject event to target display (optional, before device option)
example: uinput -D 0 -M -m 100 200";
        assert!(!uinput_help_supports_display(ohos7_uinput));
        assert!(uinput_help_supports_display(master_uinput));
        assert!(uinput_probe_accepted(ohos7_uinput));
        assert!(!uinput_probe_accepted(
            "uinput: unrecognized option: D\nUsage: uinput <option>"
        ));
        assert!(!uinput_probe_accepted("invalid displayId\n"));
        assert!(failed("invalid displayId\n"));

        let ohos50_uitest = "\
usage: uitest <command> [options]
screenCap                                                                        capture the current screen
  -p                                                                                               savepath
dumpLayout                                                               get the current layout information
  -p                                                                                               savepath
  -d <displayId>                                                         specifies the locate screen";
        let ohos51_uitest = "\
usage: uitest <command> [options]
screenCap                                                                        capture the current screen
  -p <savePath>                                                                      specifies the savePath
  -d <displayId>                                                                       specifies the screen
dumpLayout                                                               get the current layout information";
        assert!(!uitest_help_supports_screencap_display(ohos50_uitest));
        assert!(uitest_help_supports_screencap_display(ohos51_uitest));
    }
    #[test]
    fn resolves_uinput_and_screencap_display_flags_by_mode_capability_and_topology() {
        let single_pc = DisplayTarget {
            display_id: Some(0),
            display_count: 1,
            primary_display_id: Some(0),
        };
        let dual_primary = DisplayTarget {
            display_id: Some(0),
            display_count: 2,
            primary_display_id: Some(0),
        };
        let dual_secondary = DisplayTarget {
            display_id: Some(11),
            display_count: 2,
            primary_display_id: Some(0),
        };
        let dual_unresolved = DisplayTarget {
            display_id: None,
            display_count: 2,
            primary_display_id: Some(0),
        };
        let unknown_primary = DisplayTarget {
            display_id: Some(0),
            display_count: 0,
            primary_display_id: None,
        };
        let unknown_secondary = DisplayTarget {
            display_id: Some(11),
            display_count: 0,
            primary_display_id: None,
        };

        // Auto omits -D on single-display devices regardless of OS or uinput capability.
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, true, true, single_pc),
            Ok(None)
        );
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, false, true, single_pc),
            Ok(None)
        );
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, false, false, single_pc),
            Ok(None)
        );

        // Multi-display HarmonyOS PC (uinput supports -D): emits -D for both primary and secondary.
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, true, true, dual_primary),
            Ok(Some(0))
        );
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, true, true, dual_secondary),
            Ok(Some(11))
        );
        assert!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, true, true, dual_unresolved)
                .is_err()
        );

        // Multi-display OHOS PC (uinput lacks -D): primary omits -D; secondary fails loudly.
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, false, true, dual_primary),
            Ok(None)
        );
        let err = resolve_uinput_display_flag(UinputDisplayMode::Auto, false, true, dual_secondary)
            .unwrap_err();
        assert!(err.contains("secondary display 11") && err.contains("--uinput-display"));
        assert!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, false, true, dual_unresolved)
                .is_err()
        );

        // Unknown topology (display_count == 0): respects capability on desktop and secondary display.
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, true, true, unknown_primary),
            Ok(Some(0))
        );
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, false, true, unknown_primary),
            Ok(None)
        );
        assert!(
            resolve_uinput_display_flag(UinputDisplayMode::Auto, false, true, unknown_secondary)
                .is_err()
        );

        // Explicit external overrides Always / Never.
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Always, false, true, single_pc),
            Ok(Some(0))
        );
        assert!(
            resolve_uinput_display_flag(UinputDisplayMode::Always, true, true, dual_unresolved)
                .is_err()
        );
        assert_eq!(
            resolve_uinput_display_flag(UinputDisplayMode::Never, true, true, dual_secondary),
            Ok(None)
        );

        // uitest screenCap -d omits on single display, uses -d on multi-display when supported.
        assert_eq!(
            resolve_screencap_display_flag(false, false, single_pc),
            Ok(None)
        );
        assert_eq!(
            resolve_screencap_display_flag(true, true, single_pc),
            Ok(None)
        );
        assert_eq!(
            resolve_screencap_display_flag(true, true, dual_primary),
            Ok(Some(0))
        );
        assert_eq!(
            resolve_screencap_display_flag(true, true, dual_secondary),
            Ok(Some(11))
        );
        assert_eq!(
            resolve_screencap_display_flag(false, true, dual_primary),
            Ok(None)
        );
        assert!(resolve_screencap_display_flag(false, true, dual_secondary).is_err());
    }
}
