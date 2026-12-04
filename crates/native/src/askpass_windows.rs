//! Small standalone executable for Windows programs that launch askpass via CreateProcess.
// The console subsystem can allocate a visible window before main runs.
#![windows_subsystem = "windows"]

use std::{
    env, io,
    os::windows::process::CommandExt,
    process::{Command, Stdio},
};

#[link(name = "kernel32")]
unsafe extern "system" {
    safe fn AttachConsole(process_id: u32) -> i32;
}

const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
const ERROR_ACCESS_DENIED: i32 = 5;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn run() -> io::Result<i32> {
    let exe = env::current_exe()?;
    let name = exe.file_stem().and_then(|stem| stem.to_str()).unwrap_or("");
    let host = env::var_os("DESKFLEET_ASKPASS_HOST").ok_or(io::ErrorKind::InvalidInput)?;
    let mut command = Command::new(host);
    // Joining the caller's console makes inherited ConPTY handles usable by the host.
    // ERROR_ACCESS_DENIED means we already have a console. Otherwise run the host
    // windowless, preserving any standard pipes supplied by the caller.
    if AttachConsole(ATTACH_PARENT_PROCESS) == 0
        && io::Error::last_os_error().raw_os_error() != Some(ERROR_ACCESS_DENIED)
    {
        command.creation_flags(CREATE_NO_WINDOW);
    }
    // The host supplies zero or more arguments before the askpass dispatch flag.
    if env::var("DESKFLEET_ASKPASS_ELECTRON").as_deref() == Ok("1") {
        command.env("ELECTRON_RUN_AS_NODE", "1");
    }
    let count: usize = env::var("DESKFLEET_ASKPASS_HOST_ARG_COUNT")
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or(io::ErrorKind::InvalidInput)?;
    for index in 0..count {
        command.arg(
            env::var_os(format!("DESKFLEET_ASKPASS_HOST_ARG_{index}"))
                .ok_or(io::ErrorKind::InvalidInput)?,
        );
    }
    let mut child = command
        .arg("--deskfleet-askpass")
        .arg(name.to_ascii_uppercase())
        .args(env::args_os().skip(1))
        .stderr(Stdio::piped())
        .spawn()?;
    // OpenSSH pipes stdout for the answer. Give even a GUI host a pipe for its
    // diagnostics and forward those bytes to the caller's own stderr.
    if let Some(mut diagnostics) = child.stderr.take() {
        let _ = io::copy(&mut diagnostics, &mut io::stderr().lock());
    }
    let status = child.wait()?;
    Ok(status.code().unwrap_or(5))
}

fn main() {
    std::process::exit(run().unwrap_or(5))
}
