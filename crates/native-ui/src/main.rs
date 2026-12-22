#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod exit_prompt;

use std::io;

type Error = Box<dyn std::error::Error + Send + Sync>;

fn run() -> Result<(), Error> {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next()) {
        (Some("viewer"), None) => deskfleet_desktop_viewer::run(),
        (Some("exit-prompt"), None) => {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
                .with_writer(io::stderr)
                .try_init();
            exit_prompt::run()
        }
        _ => Err("usage: deskfleet-native-ui <viewer|exit-prompt>".into()),
    }
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
