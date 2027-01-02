//! `nsh-platform-harmonyos`: the `harmonyos` target of the nsh command line.
//! `nsh package --target harmonyos` (and `run`, `dev`, `test`) finds this
//! program on `PATH` and runs it with the command and its arguments, `NSH`
//! set to the nsh executable (NSH's external target protocol, its
//! `docs/dev/platforms.md`).
//!
//! `package` turns an NSH app into a DevEco Studio project:
//!
//! 1. `$NSH build <app>` bundles a TSX app, or describes a Rust app's crates
//!    and writes NSH's generated workspace, whose crate `rust-app`
//!    (`nsh_rust_app`) has the app's UI sets and root;
//! 2. a runner crate in `.nsh/harmonyos/runner` links this platform's
//!    backend (and the Rust app) into `libnsh_platform_harmonyos.so`, built
//!    with the OpenHarmony NDK ([`runner`], [`sdk`]);
//! 3. the project template, the ArkTS package and the library are written
//!    out ([`project`]); with DevEco Studio's tools (or hvigor from npm)
//!    installed, hvigor builds the HAP, an OpenHarmony one is signed with the
//!    SDK's debug keys when the project has no signature ([`sign`]), and
//!    `run` installs and starts it with `hdc`.

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/embedded.rs"));
}
mod module_meta;
mod nshm;
mod paths;
mod project;
mod prune;
mod runner;
mod sdk;
mod sign;
mod test;

use std::{
    env,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::{Command, ExitCode},
};

use anyhow::{Context as _, bail};

use crate::paths::join_all;

const USAGE: &str = "\
nsh-platform-harmonyos: run Native Shell apps on HarmonyOS and OpenHarmony

Usage (through nsh, which finds this program on PATH):
  nsh package [APP] --target harmonyos [--arch ARCH] [--api LEVEL] [--out DIR] [--runtime-os OS]
  nsh run [APP] --target harmonyos [--arch ARCH] [--api LEVEL] [--device ID] [--release]
  nsh dev [APP] --target harmonyos [--arch ARCH] [--api LEVEL] [--device ID] [--port PORT] [--release]
  nsh test [PATH] --target harmonyos [--arch ARCH] [--api LEVEL] [--device ID] [--filter NAME] [--bail [N]] [--retry N] [--junit FILE] [--uinput-display MODE]

Commands:
  package   Build the app into a DevEco Studio project (default: .nsh/out/harmonyos),
            and its HAP when DevEco Studio's tools are installed
  run       Build it into .nsh/harmonyos/project, install the HAP on a device
            (hdc) and start it
  dev       Build it with the development client, install and start it on a device,
            forward the dev server port (`hdc rport`) and run `nsh dev --server-only`
  test      Run the app's tests on an hdc device or emulator, using native input

Options:
  -o, --out DIR          Where `package` writes the project
      --runtime-os OS    harmonyos (default: Huawei's devices, AppGallery) or openharmony
      --api LEVEL        Minimum API level: 20 (default), 23 (enables api-23 accessibility),
                         or 26 (enables api-26 named accessibility actions)
      --arch ARCH        Native architecture to build: arm64 (default for `package`),
                         armv7a or x86_64 (default for `run`, `dev` and `test`: the device's)
      --device ID        The device `hdc` installs on (hdc list targets)
      --port PORT        Dev server port for `dev` (default: first free from 8790)
      --release          Build the native library optimized (`package` always does)
      --debug            Build it unoptimized (faster to build)
      --no-hap           Write the project only, without building the HAP
      --filter NAME      Match any given NAME substring (repeatable)
      --bail [N]         Stop after N failures across test files (default 1)
      --retry N          Retry failed tests up to N times
      --trace            Print test mount batches and timings
      --junit FILE       Also write test results as JUnit XML
      --uinput-display MODE
                         When `test` passes `uinput -D <displayId>`: auto (default: omit on
                         single-display, probe device capability on multi-display), always, or never
  -v, --verbose          Show cargo's and hvigor's output
  -h, --help             Show this help
  -V, --version          Show the version

Environment:
  OHOS_NDK_HOME          An OpenHarmony SDK's `openharmony` directory (found in DevEco Studio otherwise)
  DEVECO_STUDIO_HOME     DevEco Studio's `Contents` or the command-line tools' directory
  HVIGOR_HOME            Without DevEco: where @ohos/hvigor is installed from npm (run by `node`)
  OHOS_BASE_SDK_HOME     Without DevEco: the OpenHarmony SDKs hvigor builds with (one directory per API)
  NSH_HARMONYOS_UINPUT_DISPLAY
                         Default for `--uinput-display` (`auto`, `always`, or `never`)";

/// What a command was asked to do.
#[derive(Debug, Default, PartialEq)]
struct Options {
    command: String,
    app: Option<PathBuf>,
    out: Option<PathBuf>,
    runtime_os: project::RuntimeOs,
    api: sdk::ApiLevel,
    arch: Option<sdk::Arch>,
    device: Option<String>,
    port: Option<u16>,
    release: Option<bool>,
    hap: bool,
    verbose: bool,
    test: test::Options,
}

impl Options {
    /// Architecture `package` builds: `arm64` unless `--arch` names another.
    fn package_arch(&self) -> sdk::Arch {
        self.arch.unwrap_or(sdk::Arch::Arm64)
    }
}

fn parse(args: impl IntoIterator<Item = OsString>) -> anyhow::Result<Options> {
    let mut options = Options {
        hap: true,
        ..Options::default()
    };
    let mut args = args.into_iter().peekable();
    let mut end_of_options = false;
    while let Some(raw_arg) = args.next() {
        if !end_of_options && raw_arg == "--" {
            end_of_options = true;
            continue;
        }
        if end_of_options {
            if options.command.is_empty() {
                options.command = text_arg(raw_arg, "command")?;
            } else if options.app.is_none() {
                options.app = Some(raw_arg.into());
            } else {
                bail!("unexpected argument {raw_arg:?}\n\n{USAGE}");
            }
            continue;
        }
        let (flag_str, mut inline): (Option<String>, Option<OsString>) = match raw_arg.to_str() {
            Some(s) => match s.strip_prefix("--").and_then(|rest| rest.split_once('=')) {
                Some((flag, val)) => (Some(format!("--{flag}")), Some(OsString::from(val))),
                None => (Some(s.to_owned()), None),
            },
            None => (None, None),
        };
        let mut value = |name: &str| match inline.take() {
            Some(v) => Ok(v),
            None => args.next().with_context(|| format!("{name} needs a value")),
        };
        let no_value = |name: &str, inline: &Option<OsString>| {
            if inline.is_some() {
                bail!("{name} takes no value");
            }
            Ok(())
        };
        match flag_str.as_deref() {
            Some(flag @ ("-h" | "--help")) => {
                no_value(flag, &inline)?;
                options.command = "help".into();
            }
            Some(flag @ ("-V" | "--version")) => {
                no_value(flag, &inline)?;
                options.command = "version".into();
            }
            Some(flag @ ("-v" | "--verbose")) => {
                no_value(flag, &inline)?;
                options.verbose = true;
            }
            Some("-o" | "--out") => options.out = Some(value("--out")?.into()),
            Some("--runtime-os") => {
                options.runtime_os =
                    project::RuntimeOs::parse(&text_arg(value("--runtime-os")?, "--runtime-os")?)?;
            }
            Some("--api") => {
                options.api = sdk::ApiLevel::parse(&text_arg(value("--api")?, "--api")?)?;
            }
            Some("--arch") => {
                options.arch = Some(sdk::Arch::parse(&text_arg(value("--arch")?, "--arch")?)?);
            }
            Some("--device") => {
                options.device = Some(text_arg(value("--device")?, "--device")?);
            }
            Some("--port") => {
                options.port = Some(
                    text_arg(value("--port")?, "--port")?
                        .parse()
                        .context("--port must be a port number")?,
                );
            }
            Some("--release") => {
                no_value("--release", &inline)?;
                options.release = Some(true);
            }
            Some("--debug") => {
                no_value("--debug", &inline)?;
                options.release = Some(false);
            }
            Some("--no-hap") => {
                no_value("--no-hap", &inline)?;
                options.hap = false;
            }
            Some("--filter") => {
                options
                    .test
                    .filters
                    .push(text_arg(value("--filter")?, "--filter")?);
            }
            Some("--bail") => {
                let n = inline.or_else(|| args.next_if(|v| !v.to_string_lossy().starts_with('-')));
                options.test.bail = Some(match n {
                    Some(n) => text_arg(n, "--bail")?
                        .parse::<std::num::NonZeroUsize>()
                        .context("--bail needs a positive number")?
                        .get(),
                    None => 1,
                });
            }
            Some("--retry") => {
                options.test.retry = text_arg(value("--retry")?, "--retry")?
                    .parse()
                    .context("--retry needs a nonnegative number")?;
            }
            Some("--trace") => {
                no_value("--trace", &inline)?;
                options.test.trace = true;
            }
            Some("--junit") => {
                options.test.junit = Some(value("--junit")?.into());
            }
            Some("--uinput-display") => {
                options.test.uinput_display = Some(test::UinputDisplayMode::parse(&text_arg(
                    value("--uinput-display")?,
                    "--uinput-display",
                )?)?);
            }
            Some(flag) if flag.starts_with('-') => {
                bail!("{flag} is not an option of the harmonyos target\n\n{USAGE}")
            }
            _ if options.command.is_empty() => options.command = text_arg(raw_arg, "command")?,
            _ if options.app.is_none() => options.app = Some(raw_arg.into()),
            _ => bail!("unexpected argument {raw_arg:?}\n\n{USAGE}"),
        }
    }
    Ok(options)
}

fn text_arg(arg: OsString, name: &str) -> anyhow::Result<String> {
    arg.into_string()
        .map_err(|_| anyhow::anyhow!("{name} must be UTF-8"))
}

fn main() -> ExitCode {
    match run(parse(env::args_os().skip(1))) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e:#}");
            ExitCode::FAILURE
        }
    }
}

fn run(options: anyhow::Result<Options>) -> anyhow::Result<()> {
    let options = options?;
    if options.command != "test"
        && options.command != "help"
        && options.test != test::Options::default()
    {
        bail!(
            "--filter, --bail, --retry, --trace, --junit and --uinput-display are options of test"
        );
    }
    match options.command.as_str() {
        "" | "help" => println!("{USAGE}"),
        "version" => println!("nsh-platform-harmonyos {}", env!("CARGO_PKG_VERSION")),
        "package" => {
            let app = app_dir(&options)?;
            let out = match &options.out {
                Some(out) => out.clone(),
                None => join_all(&app, [".nsh", "out", "harmonyos"]),
            };
            let config = package(
                &app,
                &out,
                options.package_arch(),
                options.release.unwrap_or(true),
                false,
                &options,
            )?;
            println!("✓ wrote the DevEco Studio project to {}", out.display());
            let mut signed = config.signed;
            if options.hap {
                match sdk::DevEco::find() {
                    Some(deveco) => {
                        let built = hap(&deveco, &out, &config, &options, true)?;
                        println!("✓ built {}", built.path.display());
                        signed = built.signed;
                    }
                    None => no_deveco(&out),
                }
            }
            if !signed {
                println!(
                    "  sign it before installing or publishing: open the project in DevEco Studio, \
                     File → Project Structure → Signing Configs (packaging again keeps them)"
                );
            }
        }
        "run" | "dev" => {
            let is_dev = options.command == "dev";
            let app = app_dir(&options)?;
            if is_dev && is_rust_app(&app) {
                bail!(
                    "nsh dev hot-reloads TSX bundles on HarmonyOS; an app whose nsh.json has a \
                     Rust \"root\" has no bundle. Run it with nsh run --target harmonyos"
                );
            }
            let out = join_all(&app, [".nsh", "harmonyos", "project"]);
            let release = options.release.unwrap_or(false);
            let deveco = sdk::DevEco::find();
            let arch = options.arch.unwrap_or_else(|| {
                sdk::device_arch(
                    deveco.as_ref().and_then(|d| d.sdk.as_deref()),
                    options.device.as_deref(),
                )
                .unwrap_or(sdk::Arch::Arm64)
            });
            let config = package(&app, &out, arch, release, is_dev, &options)?;
            let Some(deveco) = deveco else {
                no_deveco(&out);
                bail!(
                    "hvigor was not found (DevEco Studio's tools, or HVIGOR_HOME): it builds the HAP"
                );
            };
            let built = hap(&deveco, &out, &config, &options, release)?;
            if !built.signed {
                bail!(
                    "{} is not signed, and devices install signed HAPs only: open {} in DevEco \
                     Studio, sign in and let File → Project Structure → Signing Configs generate \
                     a signature, then run again (it is kept)",
                    built.path.display(),
                    out.display()
                );
            }
            if is_dev {
                let port = options.port.unwrap_or_else(free_dev_port);
                dev(
                    &deveco,
                    &app,
                    &built.path,
                    &config.id,
                    options.device.as_deref(),
                    port,
                    release,
                )?;
            } else {
                install(
                    &deveco,
                    &built.path,
                    &config.id,
                    options.device.as_deref(),
                    None,
                )?;
            }
        }
        "test" => test::Runner::new(&options)?.run()?,
        // Maintainers: regenerates the ArkTS declarations of the library's
        // N-API exports (`arkts/src/main/cpp/types/…/Index.d.ts`).
        "typedefs" => typedefs(options.verbose)?,
        other => bail!("{other} is not a command of the harmonyos target\n\n{USAGE}"),
    }
    Ok(())
}

/// The app's directory: `APP` (a directory or its entry file) or the
/// current one, with its `nsh.json`.
fn app_dir(options: &Options) -> anyhow::Result<PathBuf> {
    let given = options.app.clone().unwrap_or_else(|| ".".into());
    let dir = match given.is_file() {
        true => given.parent().map(Path::to_path_buf).unwrap_or_default(),
        false => given,
    };
    let dir = if dir.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        dir
    };
    if !dir.join("nsh.json").is_file() {
        bail!(
            "{} has no nsh.json: give the app's directory",
            dir.display()
        );
    }
    dir.canonicalize()
        .with_context(|| format!("no {}", dir.display()))
}

/// The nsh executable that ran this one (`NSH`), or the one on `PATH`.
fn nsh() -> OsString {
    env::var_os("NSH").unwrap_or_else(|| "nsh".into())
}

/// Clears `.nsh/harmonyos/build` before running `$NSH build` so removed assets,
/// split chunks, or switched bundle files never leak into the next package.
fn clear_build_dir(build: &Path) -> anyhow::Result<()> {
    match fs::symlink_metadata(build) {
        Ok(meta) if meta.is_dir() => {
            fs::remove_dir_all(build).with_context(|| format!("clearing {}", build.display()))?;
        }
        Ok(_) => {
            fs::remove_file(build).with_context(|| format!("clearing {}", build.display()))?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(err).with_context(|| format!("inspecting {}", build.display()));
        }
    }
    Ok(())
}

/// What `run` needs from a packaged project.
struct Packaged {
    id: String,
    /// Whether the project has a signing config (DevEco's).
    signed: bool,
    /// Whether the resolved signing config is defined in
    /// `.sign/sign-config.json5` (DevEco Studio 26.0.1+, where it takes
    /// precedence over `build-profile.json5`).
    uses_sign_config_file: bool,
}

fn package(
    app: &Path,
    out: &Path,
    arch: sdk::Arch,
    release: bool,
    dev: bool,
    options: &Options,
) -> anyhow::Result<Packaged> {
    let mut config = project::AppConfig::read(app)?;
    let ndk = sdk::Ndk::find()?;
    ndk.check_api(options.api)?;
    let base_sdk = sdk::BaseSdk::find();
    if options.runtime_os == project::RuntimeOs::OpenHarmony
        && let Some(base) = &base_sdk
        && base.api < options.api.number()
    {
        bail!(
            "--api {} requires an OpenHarmony SDK for API {} or later, but {} is API {}",
            options.api.number(),
            options.api.number(),
            base.dir.display(),
            base.api,
        );
    }
    let work = join_all(app, [".nsh", "harmonyos"]);
    let build = work.join("build");
    let rust_root = is_rust_app(app);
    clear_build_dir(&build)?;
    clear_stale_generated_rust_apps(app)?;
    // NSH bundles a TSX app (and describes its crates into the generated
    // workspace), or writes the workspace with a Rust app's root (`rust-app`).
    let mut nsh_build = Command::new(nsh());
    nsh_build.arg("build").arg(app).arg("--out").arg(&build);
    if release {
        nsh_build.arg("--release");
    }
    let status = nsh_build
        .status()
        .context("running nsh (set NSH or put nsh on PATH)")?;
    if !status.success() {
        bail!("nsh build failed");
    }
    let workspace = resolve_generated_workspace(app, rust_root);
    let rust_app = workspace.join("rust-app");
    let tsx;
    let linked = if rust_root {
        if !rust_app.join("Cargo.toml").is_file() {
            bail!(
                "nsh.json declares a Rust root component, but `nsh build` did not generate {} (or legacy {})",
                join_all(app, [".nsh", "rust-describe", "rust-app", "Cargo.toml"]).display(),
                join_all(app, [".nsh", "rust", "rust-app", "Cargo.toml"]).display(),
            );
        }
        runner::App::Rust(&rust_app)
    } else {
        tsx = nshm::resolve_tsx_crates(app, arch.triple())?;
        if tsx.crates.is_empty() {
            runner::App::Tsx
        } else {
            runner::App::TsxWithCrates {
                crates: &tsx.crates,
                patches: &tsx.patches,
                workspace: &workspace,
            }
        }
    };
    let runner = work.join("runner");
    let local_dirs: Vec<&Path> = match linked {
        runner::App::Rust(_) => vec![app],
        runner::App::Tsx => Vec::new(),
        runner::App::TsxWithCrates { crates, .. } => crates
            .iter()
            .filter_map(|krate| match &krate.source {
                nshm::CrateSource::Path(dir) if krate.package != "nsh-extra" => Some(dir.as_path()),
                _ => None,
            })
            .collect(),
    };
    let mut plan = if dev || config.updater_json.is_some() {
        prune::Plan::full_with_gpu_hints(Some(&build), &local_dirs, &config.features)
    } else {
        match linked {
            runner::App::Rust(rust_app_dir) => {
                let has_app_ui_sets = fs::read_to_string(rust_app_dir.join("lib.rs"))
                    .is_ok_and(|src| src.contains("pub fn app_ui_sets("));
                if has_app_ui_sets {
                    prune::Plan::for_rust_app(Some(app), &config.features)
                } else {
                    prune::Plan::full_with_gpu_hints(None, &local_dirs, &config.features)
                }
            }
            runner::App::Tsx => prune::Plan::for_tsx_build(&build, false, &[], &config.features),
            runner::App::TsxWithCrates { .. } => {
                prune::Plan::for_tsx_build(&build, true, &local_dirs, &config.features)
            }
        }
    };
    runner::write(
        &runner,
        linked,
        &plan,
        dev,
        runner::ExtraFeatures::default(),
        options.api,
    )?;
    // Merge `[package.metadata.nsh.harmonyos]` (and active feature sections)
    // from every resolved crate before compiling the native library so clashes
    // and invalid declarations fail fast, propagate any `nsh-core` / `nsh-base`
    // features enabled by linked Rust crates, and finalize the ArkTS + Rust
    // capability set.
    let crate_meta =
        module_meta::ModuleMeta::of_manifest(&runner.join("Cargo.toml"), arch.triple())?;
    crate_meta.apply(&mut config.harmonyos)?;
    let features_changed = plan.merge_crate_features(&crate_meta.crate_features);
    let host_changed = plan.resolve_host_features(
        &config.capabilities,
        &crate_meta,
        &config.harmonyos.providers,
        &config.features,
        dev,
    );
    let extra = runner::ExtraFeatures {
        speech: crate_meta.speech_enabled,
        location: crate_meta.location_enabled,
        camera: crate_meta.camera_enabled,
        photos: crate_meta.photos_enabled,
        push: crate_meta.push_enabled,
        share: crate_meta.share_enabled || config.features.iter().any(|f| f == "share"),
        extra_local_dir: crate_meta.extra_local_dir.clone(),
        cap_primitives_dir: crate_meta
            .cap_primitives_dir
            .clone()
            .filter(|dir| runner::cap_primitives_needs_ohos_patch(dir)),
    };
    if extra.needs_rewrite() || features_changed || host_changed {
        runner::write(&runner, linked, &plan, dev, extra, options.api)?;
    }
    let library = runner::build(&runner, &ndk, arch, release, options.verbose)?;
    let written = project::write(
        out,
        &config,
        &project::Contents {
            arch,
            library: &library,
            build: &build,
            release,
            runtime_os: options.runtime_os,
            min_api: options.api,
            compile_api: base_sdk
                .map(|sdk| sdk.api)
                .or_else(|| ndk.api_version())
                .unwrap_or(project::MIN_API),
            host_features: plan.host,
        },
    )?;
    Ok(Packaged {
        id: config.id,
        signed: written.signed,
        uses_sign_config_file: written.uses_sign_config_file,
    })
}

/// Removes stale generated `rust-app` entry directories before invoking `nsh build`
/// so switching between Rust root and TSX never reuses stale artifacts.
fn clear_stale_generated_rust_apps(app: &Path) -> anyhow::Result<()> {
    clear_build_dir(&join_all(app, [".nsh", "rust-describe", "rust-app"]))?;
    clear_build_dir(&join_all(app, [".nsh", "rust", "rust-app"]))?;
    Ok(())
}

/// Resolves the generated workspace written by `nsh build`, preferring NSH 0.9+'s
/// `.nsh/rust-describe` and falling back to legacy `.nsh/rust` for older CLIs.
fn resolve_generated_workspace(app: &Path, rust_root: bool) -> PathBuf {
    let describe = join_all(app, [".nsh", "rust-describe"]);
    let legacy = join_all(app, [".nsh", "rust"]);
    if rust_root {
        if describe.join("rust-app").join("Cargo.toml").is_file() {
            describe
        } else if legacy.join("rust-app").join("Cargo.toml").is_file() {
            legacy
        } else {
            describe
        }
    } else if describe.join("app-crates").is_dir() || describe.join("Cargo.toml").is_file() {
        describe
    } else {
        legacy
    }
}

/// Whether the app's root is a Rust component (`nsh.json` `"root"`).
pub(crate) fn is_rust_app(app: &Path) -> bool {
    fs::read_to_string(app.join("nsh.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .is_some_and(|json| json["root"].as_str().is_some_and(|s| !s.trim().is_empty()))
}

fn no_deveco(out: &Path) {
    println!(
        "  DevEco Studio's tools were not found (set DEVECO_STUDIO_HOME, or HVIGOR_HOME and \
         OHOS_BASE_SDK_HOME for hvigor from npm): open {} in DevEco Studio to build, sign and \
         run it",
        out.display()
    );
}

/// A HAP hvigor built.
struct Hap {
    path: PathBuf,
    signed: bool,
}

/// Builds the project's HAP with hvigor, and signs an OpenHarmony one the
/// project has no signature for with the SDK's debug keys.
fn hap(
    deveco: &sdk::DevEco,
    project: &Path,
    config: &Packaged,
    options: &Options,
    release: bool,
) -> anyhow::Result<Hap> {
    if config.uses_sign_config_file && deveco.supports_sign_config_file() == Some(false) {
        bail!(
            "signing is configured in {}, which requires DevEco Studio 26.0.1 or newer \
             (hvigor-ohos-plugin 6.26.22+), but the active hvigor does not support \
             .sign/sign-config.json5: point DEVECO_STUDIO_HOME to the DevEco Studio 26.0.1+ \
             installation used to sign this project",
            join_all(project, [".sign", "sign-config.json5"]).display(),
        );
    }
    let verbose = options.verbose;
    let quiet = |cmd: &mut Command| {
        if !verbose {
            cmd.stdout(std::process::Stdio::null());
        }
    };
    if let sdk::Hvigor::Script { .. } = deveco.hvigor
        && let Some(base) = sdk::BaseSdk::find()
    {
        fs::write(
            project.join("local.properties"),
            format!(
                "sdk.dir={}\n",
                base.dir.display().to_string().replace('\\', "/")
            ),
        )?;
    }
    if deveco.ohpm.is_none() {
        link_packages(project)?;
    } else if let Some(ohpm) = &deveco.ohpm {
        println!("• installing the project's ArkTS packages (ohpm install)");
        let mut cmd = deveco.command(ohpm);
        cmd.arg("install").current_dir(project);
        quiet(&mut cmd);
        if !cmd.status().context("running ohpm")?.success() {
            bail!("ohpm install failed in {}", project.display());
        }
    }
    let outputs = join_all(project, ["entry", "build", "default", "outputs", "default"]);
    let signed = outputs.join("entry-default-signed.hap");
    let unsigned = outputs.join("entry-default-unsigned.hap");
    for stale in [&signed, &unsigned] {
        match fs::remove_file(stale) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err).with_context(|| format!("removing stale {}", stale.display()));
            }
        }
    }
    let mode = if release { "release" } else { "debug" };
    println!("• building the HAP (hvigor assembleHap, {mode})");
    let mut cmd = deveco.hvigor();
    cmd.args([
        "assembleHap",
        "--mode",
        "module",
        "-p",
        "product=default",
        "-p",
        &format!("buildMode={mode}"),
        "--no-daemon",
    ])
    .current_dir(project);
    quiet(&mut cmd);
    if !cmd.status().context("running hvigor")?.success() {
        bail!("hvigor could not build the HAP (run with -v to see why)");
    }
    if config.signed && signed.is_file() {
        return Ok(Hap {
            path: signed,
            signed: true,
        });
    }
    if config.uses_sign_config_file && unsigned.is_file() && !signed.is_file() {
        bail!(
            "signing is configured in {}, which requires DevEco Studio 26.0.1 or newer \
             (hvigor-ohos-plugin 6.26.22+), but the active hvigor built an unsigned HAP ({}): \
             point DEVECO_STUDIO_HOME to the DevEco Studio 26.0.1+ installation used to sign \
             this project",
            join_all(project, [".sign", "sign-config.json5"]).display(),
            unsigned.display(),
        );
    }
    if !unsigned.is_file() {
        bail!("hvigor wrote no HAP in {}", outputs.display());
    }
    if options.runtime_os == project::RuntimeOs::OpenHarmony
        && let Some(lib) = sdk::signing_lib()
    {
        println!("• signing it with the OpenHarmony SDK's debug keys (hap-sign-tool)");
        sign::sign(
            &lib,
            &join_all(project, ["build", "signing"]),
            &config.id,
            &unsigned,
            &signed,
            verbose,
        )?;
        return Ok(Hap {
            path: signed,
            signed: true,
        });
    }
    Ok(Hap {
        path: unsigned,
        signed: false,
    })
}

/// What `ohpm install` would link without ohpm: the entry's dependencies on
/// the ArkTS package and the library's declarations, the package's on the
/// declarations.
fn link_packages(project: &Path) -> anyhow::Result<()> {
    let types = join_all(
        project,
        [
            "nsh",
            "src",
            "main",
            "cpp",
            "types",
            "libnsh_platform_harmonyos",
        ],
    );
    let mut links = vec![
        (
            join_all(project, ["oh_modules", "@nsh", "harmonyos"]),
            project.join("nsh"),
        ),
        (
            join_all(project, ["entry", "oh_modules", "@nsh", "harmonyos"]),
            project.join("nsh"),
        ),
        (
            join_all(
                project,
                ["entry", "oh_modules", "libnsh_platform_harmonyos.so"],
            ),
            types.clone(),
        ),
        (
            join_all(
                project,
                ["nsh", "oh_modules", "libnsh_platform_harmonyos.so"],
            ),
            types,
        ),
    ];
    let entry_modules = join_all(project, ["entry", "oh_modules"]);
    if entry_modules.exists() {
        fs::remove_dir_all(&entry_modules)
            .with_context(|| format!("clearing {}", entry_modules.display()))?;
    }
    if let Ok(text) = fs::read_to_string(join_all(project, ["entry", "oh-package.json5"]))
        && let Ok(json) = json5::from_str::<serde_json::Value>(&text)
        && let Some(deps) = json.get("dependencies").and_then(|v| v.as_object())
    {
        for (pkg, spec) in deps {
            if matches!(
                pkg.as_str(),
                "@nsh/harmonyos" | "libnsh_platform_harmonyos.so"
            ) {
                continue;
            }
            let Some(spec_str) = spec.as_str() else {
                continue;
            };
            let Some(rel) = spec_str.strip_prefix("file:") else {
                bail!(
                    "ohpm is required to install registry dependency `{pkg}` ({spec_str}): install DevEco Studio or put ohpm on PATH"
                );
            };
            let target = crate::paths::join_relative(project.join("entry"), rel);
            if target.is_dir() {
                let mut link = join_all(project, ["entry", "oh_modules"]);
                for seg in pkg.split('/') {
                    link.push(seg);
                }
                links.push((
                    join_all(&target, ["oh_modules", "@nsh", "harmonyos"]),
                    project.join("nsh"),
                ));
                links.push((link, target));
            } else if target.is_file() {
                bail!(
                    "ohpm is required to unpack archive dependency `{pkg}` ({}): install DevEco Studio or put ohpm on PATH",
                    target.display()
                );
            } else {
                bail!(
                    "entry/oh-package.json5 dependency `{pkg}` target does not exist: {}",
                    target.display()
                );
            }
        }
    }
    for (link, target) in links {
        if let Some(parent) = link.parent() {
            fs::create_dir_all(parent)?;
        }
        if fs::symlink_metadata(&link).is_ok() {
            match fs::remove_file(&link) {
                Ok(()) => {}
                Err(_) => fs::remove_dir_all(&link)?,
            }
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link)
            .with_context(|| format!("linking {}", link.display()))?;
        #[cfg(not(unix))]
        copy_dir(&target, &link)?;
    }
    fs::create_dir_all(project.join("oh_modules"))?;
    Ok(())
}

#[cfg(not(unix))]
fn copy_dir(from: &Path, to: &Path) -> anyhow::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

/// Installs `hap` with `hdc` and starts its ability.
fn install(
    deveco: &sdk::DevEco,
    hap: &Path,
    bundle: &str,
    device: Option<&str>,
    dev_url: Option<&str>,
) -> anyhow::Result<()> {
    let hdc = deveco
        .hdc()
        .context("hdc was not found: it comes with DevEco Studio's SDK (toolchains)")?;
    let hdc_command = || {
        let mut cmd = Command::new(&hdc);
        if let Some(device) = device {
            cmd.args(["-t", device]);
        }
        cmd
    };
    println!("• installing on the device (hdc install)");
    let output = hdc_command()
        .args(["install", "-r"])
        .arg(hap)
        .output()
        .context("running hdc")?;
    let text = String::from_utf8_lossy(&output.stdout);
    if !output.status.success()
        || text.contains("[Fail]")
        || !text.contains("install bundle successfully")
    {
        bail!(
            "hdc could not install {}: {}{}",
            hap.display(),
            text.trim(),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let mut start = hdc_command();
    start.args(["shell", "aa", "start", "-a", "EntryAbility", "-b", bundle]);
    if let Some(url) = dev_url {
        start.args(["--ps", "nsh.devUrl", url]);
    }
    let status = start.status().context("running hdc")?;
    if !status.success() {
        bail!("hdc could not start {bundle}");
    }
    println!("✓ {bundle} is running (hdc hilog shows its log)");
    Ok(())
}

fn free_dev_port() -> u16 {
    (8790..=8890)
        .find(|&port| std::net::TcpListener::bind(("127.0.0.1", port)).is_ok())
        .unwrap_or(8790)
}

fn clear_dev_forward(hdc: &Path, device: Option<&str>, port: u16) {
    let node = format!("tcp:{port}");
    for subcommand in ["rport", "fport"] {
        let mut command = Command::new(hdc);
        if let Some(device) = device {
            command.args(["-t", device]);
        }
        let _ = command.args([subcommand, "rm", &node, &node]).output();
    }
}

/// Installs the development HAP, forwards `port` from the device to this
/// machine (`hdc rport`), launches the ability with `nsh.devUrl`, and runs
/// `nsh dev --server-only`.
fn dev(
    deveco: &sdk::DevEco,
    app: &Path,
    hap: &Path,
    bundle: &str,
    device: Option<&str>,
    port: u16,
    release: bool,
) -> anyhow::Result<()> {
    let hdc = deveco
        .hdc()
        .context("hdc was not found: it comes with DevEco Studio's SDK (toolchains)")?;
    let hdc_command = || {
        let mut cmd = Command::new(&hdc);
        if let Some(device) = device {
            cmd.args(["-t", device]);
        }
        cmd
    };
    let node = format!("tcp:{port}");
    clear_dev_forward(&hdc, device, port);
    let rport = hdc_command()
        .args(["rport", &node, &node])
        .output()
        .context("running hdc rport")?;
    let rport_text = String::from_utf8_lossy(&rport.stdout);
    if !rport.status.success() || rport_text.contains("[Fail]") {
        bail!(
            "hdc could not forward port {port}: {}{}",
            rport_text.trim(),
            String::from_utf8_lossy(&rport.stderr).trim()
        );
    }
    let dev_url = format!("ws://127.0.0.1:{port}/ws");
    if let Err(err) = install(deveco, hap, bundle, device, Some(&dev_url)) {
        clear_dev_forward(&hdc, device, port);
        return Err(err);
    }
    let cleanup_hdc = hdc.clone();
    let cleanup_device = device.map(str::to_owned);
    let _ = ctrlc::set_handler(move || {
        clear_dev_forward(&cleanup_hdc, cleanup_device.as_deref(), port);
        std::process::exit(130);
    });
    let mut server = Command::new(nsh());
    server
        .arg("dev")
        .arg(app)
        .arg("--server-only")
        .arg("--port")
        .arg(port.to_string());
    if release {
        server.arg("--release");
    }
    let status = server.status().context("running nsh dev --server-only");
    clear_dev_forward(&hdc, device, port);
    let status = status?;
    if !status.success() {
        bail!("nsh dev exited with {status}");
    }
    Ok(())
}

/// Builds the backend once with N-API's type definitions on and writes
/// them as the ArkTS package's `Index.d.ts`.
fn typedefs(verbose: bool) -> anyhow::Result<()> {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let ndk = sdk::Ndk::find()?;
    let folder = join_all(&repo, ["target", "harmonyos-typedefs"]);
    if folder.exists() {
        fs::remove_dir_all(&folder)?;
    }
    fs::create_dir_all(&folder)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        .to_string();
    let mut cmd = ndk.cargo(sdk::Arch::Arm64);
    cmd.args([
        "check",
        "-p",
        "nsh-platform-harmonyos",
        "--lib",
        "--target",
        sdk::Arch::Arm64.triple(),
    ])
    .current_dir(&repo)
    .env("NAPI_TYPE_DEF_TMP_FOLDER", &folder)
    .env("NAPI_FORCE_BUILD_NSH_PLATFORM_HARMONYOS", stamp);
    if !verbose {
        cmd.stderr(std::process::Stdio::null());
    }
    if !cmd.status().context("running cargo")?.success() {
        bail!("the backend did not build");
    }
    let mut raw = String::new();
    for entry in fs::read_dir(&folder)? {
        raw.push_str(&fs::read_to_string(entry?.path())?);
        raw.push('\n');
    }
    let declarations = typedefs::format(&raw)?;
    let target = join_all(
        &repo,
        [
            "arkts",
            "src",
            "main",
            "cpp",
            "types",
            "libnsh_platform_harmonyos",
            "Index.d.ts",
        ],
    );
    fs::write(&target, declarations)?;
    println!("✓ wrote {}", target.display());
    Ok(())
}

mod typedefs {
    //! `napi-derive-ohos`'s type definitions (one JSON object per line) as
    //! an ArkTS declaration file.

    use std::collections::BTreeMap;

    use serde_json::Value;

    pub(crate) fn format(raw: &str) -> anyhow::Result<String> {
        let mut structs: BTreeMap<String, (String, String)> = BTreeMap::new();
        let mut impls: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut other: Vec<(String, String)> = Vec::new();
        for line in raw.lines().filter(|l| !l.trim().is_empty()) {
            let item: Value = serde_json::from_str(line)?;
            let kind = item["kind"].as_str().unwrap_or_default();
            let name = item["name"].as_str().unwrap_or_default().to_owned();
            let js_doc = item["js_doc"]
                .as_str()
                .unwrap_or_default()
                .replace("\n *", "\n  *");
            let def = item["def"].as_str().unwrap_or_default();
            let body = def.replace("\\n", "\n").replace('\n', "\n  ");
            match kind {
                "struct" => {
                    structs.insert(name, (js_doc, def.to_owned()));
                }
                "impl" if !def.is_empty() => impls.entry(name).or_default().push(def.to_owned()),
                "interface" => other.push((
                    name.clone(),
                    format!("{js_doc}export interface {name} {{\n  {body}\n}}"),
                )),
                "fn" => other.push((name, format!("{js_doc}export declare {body}"))),
                "enum" => other.push((
                    name.clone(),
                    format!("{js_doc}export declare const enum {name} {{\n  {body}\n}}"),
                )),
                "type" | "const" => other.push((name, format!("{js_doc}{def}"))),
                _ => {}
            }
        }
        other.sort_by(|a, b| a.0.cmp(&b.0));
        let mut defs: Vec<String> = other.into_iter().map(|(_, d)| d).collect();
        for (name, (js_doc, struct_def)) in structs {
            let mut parts = Vec::new();
            if !struct_def.is_empty() {
                parts.push(struct_def);
            }
            parts.extend(impls.remove(&name).unwrap_or_default());
            let body = parts
                .join("\n")
                .replace("\\n ", "\n")
                .replace("\\n", "\n")
                .replace("\n ", "\n")
                .trim_start_matches(' ')
                .replace("\n *", "\n  *")
                .replace('\n', "\n  ");
            defs.push(format!(
                "{js_doc}export declare class {name} {{\n  {body}\n}}"
            ));
        }
        let mut content = String::from(
            "/* Generated by `nsh-platform-harmonyos typedefs`: do not edit. */\n/* eslint-disable */\n\n",
        );
        content.push_str(&defs.join("\n\n"));
        content.push('\n');
        Ok(content)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<OsString> {
        line.split_whitespace().map(OsString::from).collect()
    }

    #[test]
    fn test_failure_limits_and_retries() {
        let options = parse(args("test app --bail --retry 2")).unwrap();
        assert_eq!(options.test.bail, Some(1));
        assert_eq!(options.test.retry, 2);
        for flag in ["--bail=3", "--bail 3"] {
            assert_eq!(
                parse(args(&format!("test app {flag}"))).unwrap().test.bail,
                Some(3)
            );
        }
        for invalid in [
            "test --bail 0",
            "test --retry -1",
            "test --retry",
            "run --bail",
        ] {
            assert!(run(parse(args(invalid))).is_err());
        }
    }

    #[test]
    fn device_test_arguments_are_forwarded_without_changing_paths() {
        let options = parse(args(
            "test examples/counter --device dev --filter counts --filter edits --trace --junit report.xml --uinput-display never",
        ))
        .unwrap();
        assert_eq!(options.test.filters, ["counts", "edits"]);
        assert_eq!(options.test.junit, Some("report.xml".into()));
        assert_eq!(
            options.test.uinput_display,
            Some(test::UinputDisplayMode::Never)
        );
        assert!(options.test.trace);
        assert_eq!(
            parse(args("test --uinput-display=always"))
                .unwrap()
                .test
                .uinput_display,
            Some(test::UinputDisplayMode::Always)
        );
        assert_eq!(
            parse(args("test --uinput-display auto"))
                .unwrap()
                .test
                .uinput_display,
            Some(test::UinputDisplayMode::Auto)
        );
        assert!(parse(args("test --uinput-display")).is_err());
        assert!(parse(args("test --uinput-display maybe")).is_err());
        assert!(run(parse(args("run --uinput-display never"))).is_err());
        assert!(parse(args("test --filter")).is_err());
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            let path = OsString::from_vec(vec![b'a', 0xff]);
            let parsed = parse([OsString::from("test"), path.clone()]).unwrap();
            assert_eq!(parsed.app, Some(PathBuf::from(path)));
        }
    }

    #[test]
    fn the_app_s_rust_crates() {
        let app = std::env::temp_dir().join(format!("nsh-hm-app-{}", std::process::id()));
        fs::create_dir_all(join_all(&app, ["native", "charts"])).unwrap();
        let app = app.canonicalize().unwrap();
        let json = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        assert_eq!(
            nshm::crates_of(&app, &json(r#"{"rust": "."}"#)["rust"]).unwrap(),
            vec![app.clone()]
        );
        assert_eq!(
            nshm::crates_of(
                &app,
                &json(r#"{"rust": ["native", "native/charts"]}"#)["rust"]
            )
            .unwrap(),
            vec![app.join("native"), join_all(&app, ["native", "charts"])]
        );
        assert!(
            nshm::crates_of(&app, &json("{}")["rust"])
                .unwrap()
                .is_empty()
        );
        assert!(nshm::crates_of(&app, &json(r#"{"rust": "missing"}"#)["rust"]).is_err());
        assert!(nshm::crates_of(&app, &json(r#"{"rust": 123}"#)["rust"]).is_err());
        assert!(nshm::crates_of(&app, &json(r#"{"rust": [1]}"#)["rust"]).is_err());
        fs::remove_dir_all(&app).unwrap();
    }

    #[test]
    fn nsh_s_arguments() {
        let options = parse(args(
            "-v package examples/counter --out dist --runtime-os openharmony --debug",
        ))
        .unwrap();
        assert_eq!(options.command, "package");
        assert_eq!(options.app, Some("examples/counter".into()));
        assert_eq!(options.out, Some("dist".into()));
        assert_eq!(options.runtime_os, project::RuntimeOs::OpenHarmony);
        assert_eq!(options.api, sdk::ApiLevel::Api20);
        assert_eq!(options.arch, None);
        assert_eq!(options.package_arch(), sdk::Arch::Arm64);
        assert_eq!(options.release, Some(false));
        assert!(options.verbose && options.hap);
        assert!(parse(args("package --sign")).is_err());
        assert!(parse(args("package --runtime-os android")).is_err());
        assert!(parse(args("package --api 19")).is_err());
        assert!(parse(args("package --api 22")).is_err());
        assert!(parse(args("package --api")).is_err());
        assert!(parse(args("package --arch riscv64")).is_err());
        assert!(parse(args("package --arch arm64,armv7a")).is_err());
        assert!(parse(args("package --abi arm64")).is_err());
        assert!(parse(args("package --target arm64")).is_err());

        let api23 = parse(args("package --api 23")).unwrap();
        assert_eq!(api23.api, sdk::ApiLevel::Api23);

        let api26 = parse(args("run --api=26")).unwrap();
        assert_eq!(api26.api, sdk::ApiLevel::Api26);

        let arm64 = parse(args("package --arch arm64")).unwrap();
        assert_eq!(arm64.package_arch(), sdk::Arch::Arm64);

        let armv7a = parse(args("package --arch armv7a")).unwrap();
        assert_eq!(armv7a.package_arch(), sdk::Arch::Armv7a);

        let x64 = parse(args("package --arch=x86_64")).unwrap();
        assert_eq!(x64.package_arch(), sdk::Arch::X86_64);

        let run = parse(args("run --device 127.0.0.1:5555 --no-hap")).unwrap();
        assert_eq!(run.device.as_deref(), Some("127.0.0.1:5555"));
        assert!(!run.hap);
        let dev = parse(args("dev examples/counter --port 8791")).unwrap();
        assert_eq!(dev.command, "dev");
        assert_eq!(dev.port, Some(8791));

        let dashed_app = parse(args("package -- --weird-app")).unwrap();
        assert_eq!(dashed_app.command, "package");
        assert_eq!(dashed_app.app, Some("--weird-app".into()));
    }

    #[test]
    fn dev_rejects_rust_roots_before_packaging() {
        let app = env::temp_dir().join(format!("nsh-hm-rust-dev-{}", std::process::id()));
        fs::create_dir_all(&app).unwrap();
        fs::write(app.join("nsh.json"), r#"{ "root": "app::Root" }"#).unwrap();
        let error = run(Ok(Options {
            command: "dev".into(),
            app: Some(app.clone()),
            ..Default::default()
        }))
        .unwrap_err();
        let message = error.to_string();
        assert!(message.contains("Rust \"root\" has no bundle"), "{message}");
        assert!(message.contains("nsh run --target harmonyos"), "{message}");
        assert!(!app.join(".nsh").exists());
        fs::remove_dir_all(app).unwrap();
    }

    #[test]
    fn formats_type_definitions() {
        let raw = r#"{"kind":"struct","name":"NshSurface","js_doc":"/** A surface. */\n","def":""}
{"kind":"impl","name":"NshSurface","js_doc":"","def":"runApp(): void"}
{"kind":"fn","name":"initLogging","js_doc":"","def":"function initLogging(): void"}"#;
        let out = typedefs::format(raw).unwrap();
        assert!(
            out.contains("export declare function initLogging(): void"),
            "{out}"
        );
        assert!(
            out.contains(
                "/** A surface. */\nexport declare class NshSurface {\n  runApp(): void\n}"
            ),
            "{out}"
        );
    }

    #[test]
    fn links_arkts_packages_across_platforms() {
        let project = env::temp_dir().join(format!("nsh-hm-links-{}", std::process::id()));
        let types = join_all(
            &project,
            [
                "nsh",
                "src",
                "main",
                "cpp",
                "types",
                "libnsh_platform_harmonyos",
            ],
        );
        fs::create_dir_all(&types).unwrap();
        fs::write(types.join("Index.d.ts"), "export {};\n").unwrap();
        fs::write(project.join("nsh").join("index.ets"), "export {};\n").unwrap();
        let extra_dep = join_all(&project, ["entry", "nshm-deps", "0-_acme_kit"]);
        fs::create_dir_all(&extra_dep).unwrap();
        fs::write(extra_dep.join("index.ets"), "export const ok = 1;\n").unwrap();
        fs::write(
            join_all(&project, ["entry", "oh-package.json5"]),
            r#"{
              "name": "entry",
              "version": "1.0.0",
              "dependencies": {
                "@nsh/harmonyos": "file:../nsh",
                "libnsh_platform_harmonyos.so": "file:../nsh/src/main/cpp/types/libnsh_platform_harmonyos",
                "@acme/kit": "file:./nshm-deps/0-_acme_kit"
              }
            }"#,
        )
        .unwrap();

        link_packages(&project).unwrap();
        // Calling a second time replaces existing links/copies cleanly.
        link_packages(&project).unwrap();

        assert!(
            join_all(
                &project,
                ["entry", "oh_modules", "@acme", "kit", "index.ets"]
            )
            .is_file()
        );

        assert!(
            join_all(
                &project,
                ["entry", "oh_modules", "@nsh", "harmonyos", "index.ets"]
            )
            .is_file()
        );
        assert!(
            join_all(
                &project,
                [
                    "entry",
                    "oh_modules",
                    "libnsh_platform_harmonyos.so",
                    "Index.d.ts"
                ]
            )
            .is_file()
        );
        assert!(
            join_all(
                &project,
                [
                    "nsh",
                    "oh_modules",
                    "libnsh_platform_harmonyos.so",
                    "Index.d.ts"
                ]
            )
            .is_file()
        );
        assert!(project.join("oh_modules").is_dir());
        fs::remove_dir_all(project).unwrap();
    }

    #[test]
    fn clear_build_dir_removes_stale_artifacts_and_handles_missing_dir() {
        let root = std::env::temp_dir().join(format!(
            "nsh-hm-clear-build-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let build = root.join("build");
        clear_build_dir(&build).unwrap();

        fs::create_dir_all(build.join("assets").join("icons")).unwrap();
        fs::write(build.join("bundle.js"), "old bundle").unwrap();
        fs::write(build.join("OldChunk.nshc"), b"old chunk").unwrap();
        fs::write(join_all(&build, ["assets", "icons", "old.png"]), b"png").unwrap();

        clear_build_dir(&build).unwrap();
        assert!(!build.exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn resolve_generated_workspace_prefers_rust_describe_and_clears_stale_rust_apps() {
        let root = std::env::temp_dir().join(format!(
            "nsh-hm-ws-resolve-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let describe = join_all(&root, [".nsh", "rust-describe"]);
        let legacy = join_all(&root, [".nsh", "rust"]);
        fs::create_dir_all(describe.join("rust-app")).unwrap();
        fs::create_dir_all(legacy.join("rust-app")).unwrap();
        fs::write(
            describe.join("rust-app/Cargo.toml"),
            "[package]\nname=\"a\"\n",
        )
        .unwrap();
        fs::write(
            legacy.join("rust-app/Cargo.toml"),
            "[package]\nname=\"b\"\n",
        )
        .unwrap();
        assert_eq!(resolve_generated_workspace(&root, true), describe);

        clear_stale_generated_rust_apps(&root).unwrap();
        assert!(!describe.join("rust-app").exists());
        assert!(!legacy.join("rust-app").exists());

        // Legacy fallback when only `.nsh/rust/rust-app` exists.
        fs::create_dir_all(legacy.join("rust-app")).unwrap();
        fs::write(
            legacy.join("rust-app/Cargo.toml"),
            "[package]\nname=\"b\"\n",
        )
        .unwrap();
        assert_eq!(resolve_generated_workspace(&root, true), legacy);

        // TSX prefers `.nsh/rust-describe` when `app-crates` or `Cargo.toml` is present.
        assert_eq!(resolve_generated_workspace(&root, false), legacy);
        fs::create_dir_all(describe.join("app-crates")).unwrap();
        assert_eq!(resolve_generated_workspace(&root, false), describe);

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn hap_rejects_incompatible_hvigor_before_running_tools() {
        let root =
            std::env::temp_dir().join(format!("nsh-hm-hap-preflight-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let hvigor_bin = join_all(&root, ["tools", "hvigor", "bin"]);
        let plugin = join_all(&root, ["tools", "hvigor", "hvigor-ohos-plugin"]);
        let project = root.join("project");
        fs::create_dir_all(&hvigor_bin).unwrap();
        fs::create_dir_all(&plugin).unwrap();
        fs::create_dir_all(&project).unwrap();
        fs::write(plugin.join("package.json"), r#"{"version":"6.26.4"}"#).unwrap();

        let deveco = sdk::DevEco {
            hvigor: sdk::Hvigor::Wrapper(hvigor_bin.join("hvigorw")),
            ohpm: None,
            sdk: None,
            node: None,
            java_home: None,
        };
        let config = Packaged {
            id: "com.example.app".into(),
            signed: true,
            uses_sign_config_file: true,
        };
        let options = Options::default();
        let err = hap(&deveco, &project, &config, &options, false)
            .err()
            .expect("old hvigor must fail pre-flight check")
            .to_string();
        assert!(err.contains("sign-config.json5"), "{err}");
        assert!(err.contains("26.0.1"), "{err}");
        assert!(err.contains("6.26.22+"), "{err}");
        assert!(err.contains("DEVECO_STUDIO_HOME"), "{err}");

        fs::remove_dir_all(&root).unwrap();
    }
}
