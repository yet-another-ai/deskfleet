//! Small standalone executable for Windows programs that launch askpass via CreateProcess.
// Inherit the caller's console (including ConPTY) when stderr is a console handle.
// A GUI-subsystem launcher starts detached and loses that stream on the hop to Node.
#![windows_subsystem = "console"]

use std::{env, io, process::Command};

fn run() -> io::Result<i32> {
    let exe = env::current_exe()?;
    let name = exe.file_stem().and_then(|stem| stem.to_str()).unwrap_or("");
    let host = env::var_os("DESKFLEET_ASKPASS_HOST").ok_or(io::ErrorKind::InvalidInput)?;
    let mut command = Command::new(host);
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
    let status = command
        .arg("--deskfleet-askpass")
        .arg(name.to_ascii_uppercase())
        .args(env::args_os().skip(1))
        .status()?;
    Ok(status.code().unwrap_or(5))
}

fn main() {
    std::process::exit(run().unwrap_or(5))
}
