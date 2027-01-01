# nsh-platform-harmonyos

[中文](README.zh-CN.md)

Run [Native Shell](https://github.com/longbridge/nsh) (NSH) apps on **HarmonyOS** (鸿蒙) and **OpenHarmony**, with
ArkUI's native views.

<p>
  <img src="docs/screenshots/home.jpeg" width="19%" alt="Gallery">
  <img src="docs/screenshots/stocks.jpeg" width="19%" alt="Stocks">
  <img src="docs/screenshots/stock-detail.jpeg" width="19%" alt="A stock">
  <img src="docs/screenshots/ai-chat-reply.jpeg" width="19%" alt="AI Chat">
  <img src="docs/screenshots/photos.jpeg" width="19%" alt="Photos">
</p>

NSH's gallery on OpenHarmony 7.0 (API 26), in an emulator.

> **A community platform, outside NSH.** NSH ships its own backends (iOS, Android, macOS, Windows, Linux, GPUI, the
> terminal, the web); this one is built on NSH's public platform extension points, in a repository of its own, as
> [`nsh-platform-miniprogram`](https://github.com/huacnlee/nsh-platform-miniprogram) is. NSH does not ship, test or
> support it. Issues and pull requests belong here, not in `longbridge/nsh`. The ArkUI backend was written by
> [@richerfu](https://github.com/richerfu) for NSH (longbridge/nsh#475) and moved here onto the extension points.

## Usage

The platform is an [nshm](https://nsh.dev/docs/nshm#platform-nshm) that provides the `harmonyos` target. It follows
NSH's releases (`0.11`), so use a matching [stable](https://nsh.dev/docs/installation) `nsh` release (`0.11`). In the
app's directory:

```sh
nsh add nsh-platform-harmonyos
```

That adds `"nsh-platform-harmonyos"` to the app's `nsh.json` `"dependencies"` and pins it in `nsh.lock`. Then
`nsh package --target harmonyos` writes a DevEco Studio project (and its HAP, with DevEco's tools), and
`nsh run --target harmonyos` builds, installs and starts the app on the device `hdc` sees:

```sh
nsh run --target harmonyos
```

`nsh` builds the platform's `nsh-platform-harmonyos` program in the app's `.nsh/platforms/harmonyos` the first time.
To install a prebuilt `nsh-platform-harmonyos` CLI onto `PATH` without compiling from source, run `cargo binstall nsh-platform-harmonyos` (or download an archive from [GitHub Releases](https://github.com/huacnlee/nsh-platform-harmonyos/releases)); when an app declares `nsh-platform-harmonyos` in `nsh.json`, `nsh` still prefers the app's platform nshm over `PATH`.
Building apps also needs Rust's OHOS target (`rustup target add aarch64-unknown-linux-ohos`) and:

- **The OpenHarmony NDK, API 20 or later**, found in DevEco Studio, or `OHOS_NDK_HOME` set to an SDK's `openharmony`
  directory (the one with `native/`). It builds the native library.
- **DevEco Studio** or HarmonyOS's command-line tools for the HAP: `hvigorw`, `ohpm` and `hdc` (`DEVECO_STUDIO_HOME`
  when they are elsewhere than `/Applications/DevEco-Studio.app`). Without them, `package` writes the project and you
  build it in DevEco Studio.
- **Or, without DevEco, for OpenHarmony** (`--runtime-os openharmony`): an OpenHarmony SDK
  (`OHOS_BASE_SDK_HOME`, a directory per API as hvigor reads it), hvigor from npm (`npm install
  @ohos/hvigor @ohos/hvigor-ohos-plugin --registry https://repo.harmonyos.com/npm/` into `HVIGOR_HOME`,
  run by `node`) and a Java runtime. Without a signature in the project, the HAP is signed with the
  SDK's own debug keys, which OpenHarmony devices and emulators install.

| Option | |
|---|---|
| `-o, --out DIR` | Where `package` writes the project (default `.nsh/out/harmonyos`) |
| `--runtime-os harmonyos\|openharmony` | The OS the HAP is for: `harmonyos` (default) for Huawei's devices and AppGallery, `openharmony` for OpenHarmony devices |
| `--api 20\|23\|26` | Minimum API level (`20` default; `23` enables `api-23` accessibility, `26` enables `api-26` named accessibility actions) |
| `--arch arm64\|armv7a\|x86_64` | Native architecture to build (`package`: `arm64`; `run`/`dev`/`test`: the device's) |
| `--device ID` | The device `hdc` installs on (`hdc list targets`) |
| `--port PORT` | Dev server port for `dev` (default: first free from `8790`) |
| `--debug` / `--release` | How the native library is built (`package`: release; `run`: debug) |
| `--no-hap` | Write the project only |

In the app, the platform is `platform.name === "harmonyos"` (TSX) or `platform_name() == "harmonyos"` (Rust).
On phones and tablets, `platform.os` is `"android"` (a system back gesture and mobile idiom, so `android={{…}}` props
and `platform.select({ android })` apply here too); on HarmonyOS `2in1`/PC desktop devices, `platform.os` is `"linux"`.

## Device tests

```sh
nsh test examples/counter-tsx --target harmonyos --device <ID>
nsh test examples/counter --target harmonyos --device <ID>
nsh test examples/testing --target harmonyos --device <ID> --junit .nsh/results.xml
```

The same `*.test.tsx` / `*.test.ts` files importing `nsh/test` run on the device.
Repeat `--filter NAME` to run tests whose names contain any of the given substrings.
`--retry N` retries each failed test up to N times. `--bail [N]` stops after N failures across
files (one when N is omitted). `--trace` prints mount batches. `--uinput-display auto|always|never`
(or `NSH_HARMONYOS_UINPUT_DISPLAY`) controls whether `uinput -D <displayId>` is passed (defaults to
`auto`, omitting `-D` on single-display devices and probing device `uinput` support on multi-display
devices). A test file or
directory may be selected, including nested test directories. Given an app's
entry, steps are read from standard input, with `app` and `expect` available.

The CLI installs a `dev` host using the app's bundle ID. Use a test app ID to avoid replacing an existing
installation. Each `open` gets a fresh connection, storage, filesystem and cache. The test bundles and
failure screenshots live under `.nsh/harmonyos/test/`. Configure Huawei device signing for the app ID in
`.nsh/harmonyos/project/`. An OpenHarmony host can use the SDK's debug keys as above. Emulators that accept
unsigned HAPs do not need signing configuration.

Tests require a foreground, unlocked device with `uitest`, `uinput`, and a
configured input method with its first-run prompts completed. They use system
input; one test run owns the selected device and one app can be open at a
time. With multiple devices, `--device` is required. NSH's model resolves selectors
and assertions; UITest supplies the surface's screen rectangle and screenshots.
Touches account for pixel density and the surface's screen offset. Input command
errors and timeouts fail the test; interrupts stop the host and remove that
session's reverse forward. On `2in1`/PC desktop devices, the test agent also
supports multi-window targeting and screenshots, window resizing (`setViewport`),
mouse hover/right-click, drag-and-drop, hardware shortcuts, and held modifier
keys; phone/tablet tests fill the device screen and reject `setViewport`. An
unqualified `nsh test` still runs headless; this command runs
TypeScript tests, while Rust unit tests remain `cargo test` on the computer.

## Using nshm & HarmonyOS package metadata

TSX apps and Rust apps can install third-party or HarmonyOS-specific [nshm](https://nsh.dev/docs/nshm) packages with `nsh add`:

- **Rust nshms in TSX apps**: `nsh package` / `run` / `dev` / `test` automatically link Rust nshms locked in `nsh.lock` (entries with `"module"`, honoring `nsh.json` `"dependencies.<name>.features"`), as well as transitive Cargo nshms depended on by the app's own `"rust"` crates.
- **HarmonyOS packaging metadata**: Any crate in the runner's resolved OHOS dependency graph can declare HarmonyOS entries under `[package.metadata.nsh.harmonyos]` or feature-gated `[package.metadata.nsh.features.<feature>.harmonyos]`, and apps can configure or override them in `nsh.json` under `"harmonyos"`:

```toml
[package.metadata.nsh.features.camera.harmonyos]
querySchemes = ["weixin"]

[[package.metadata.nsh.features.camera.harmonyos.permissions]]
name = "ohos.permission.CAMERA" # or bare "CAMERA"
reason = "Take photos with the camera."
when = "inuse" # "inuse" (default) or "always"

[[package.metadata.nsh.features.camera.harmonyos.metadata]]
name = "client_id"
value = "123456"

[package.metadata.nsh.features.camera.harmonyos.dependencies]
"@ohos/lottie" = "^2.0.0"
"@acme/kit" = "file:ohos/kit.har"

[package.metadata.nsh.features.camera.harmonyos.providers]
speech = "@acme/kit#speechProvider"
```

Supported keys: `permissions` (merged into `module.json5` `requestPermissions`, with plain-text or per-locale `reason` tables auto-added to `resources/<locale>/element/string.json`), `querySchemes`, `backgroundModes` (merged into `EntryAbility`'s `backgroundModes` in `module.json5`, e.g. `["audioPlayback"]`), `metadata`, `abilities` (with optional `srcFile` to stage `.ets` sources and automatic defaults for mandatory HarmonyOS icon/label fields), `extensionAbilities`, `dependencies` (merged into `entry/oh-package.json5` and `entry/build-profile.json5` `arkOptions.runtimeOnly.packages` for dynamic N-API loading, with local `.har`/directory paths staged into root `nshm-deps/` and local directory HARs registered in `build-profile.json5` `modules`), `provider` / `providers`, and `strings` (flat base entries and/or per-locale tables such as `"zh-CN"` / `"zh_CN"` written to `entry/src/main/resources/<locale>/element/string.json`). The app's `nsh.json` `"harmonyos"` wins over crate entries and resolves clashes between crates.

- **Photo library (`nsh-extra` feature `photos`)**: `ohos.permission.READ_IMAGEVIDEO` is not added automatically because it is an ACL-restricted permission on HarmonyOS NEXT that blocks installation unless the signing profile whitelists it. Without it, `Photos.access()` reports `"unavailable"` (use `Picker.pickImages` for zero-permission photo selection). Apps with an ACL-enabled profile can opt in by declaring `ohos.permission.READ_IMAGEVIDEO` (with a `reason`) under `nsh.json` `"harmonyos.permissions"`.

### OpenHarmony & pluggable platform providers

Five system capabilities rely on Huawei's proprietary `@hms.*` kits on HarmonyOS (`systemShare`, `fileManagerService` trash, `speechRecognizer`, desktop `statusBarManager` tray, and `pushService`):

- **`--runtime-os harmonyos` (default)**: Bundles only the HMS provider files required by the app's enabled capabilities and wires them in `PlatformProviders.ets`.
- **`--runtime-os openharmony`**: Omits all `Hms*Provider.ets` modules and wires `Unsupported*Provider` in `PlatformProviders.ets` at build time so zero `@hms.*` kits are imported when compiling against the public OpenHarmony SDK; unconfigured capabilities fail or report unavailable at runtime.
- **Custom HAR / SDK providers**: Set `harmonyos.provider` (`"<module>"` for a default-exported `NshPlatformProviders`, or `"<module>#<exportName>"` for a named export) or per-capability `harmonyos.providers` (`share`, `trash`, `speech`, `tray`, `push`) alongside `harmonyos.dependencies` (not needed for built-in ROM kits such as `@vendor.*`). Packaging generates an `EntryAbilityStage` that registers those providers before any Ability starts; provider HARs can depend on `@nsh/harmonyos` for the `NshPlatformProviders` TypeScript interfaces without circular `ohpm` dependencies.

## Publishing to HarmonyOS phones

HarmonyOS NEXT (5.0 and later) is built on OpenHarmony: ArkUI's C API, N-API, the NDK and the
`aarch64-unknown-linux-ohos` ABI are the same, so the library this platform builds with the OpenHarmony NDK runs on
Huawei's phones. API 20 is HarmonyOS 6.0. What makes a HAP that installs there is HarmonyOS's own tool chain:

1. `nsh run my-app --target harmonyos` (and `nsh dev`) writes the project to `.nsh/harmonyos/project`, while
   `nsh package my-app --target harmonyos` writes it to `.nsh/out/harmonyos`, with `runtimeOS: "HarmonyOS"` and the
   app's `id` as the bundle name.
2. Open the project you want to sign in DevEco Studio once (`.nsh/harmonyos/project` for `nsh run` / `nsh dev`, or
   `.nsh/out/harmonyos` for `nsh package`), sign in with a Huawei developer account and let **File → Project
   Structure → Signing Configs** generate a debug signature (or set up a release certificate and profile from
   AppGallery Connect). Subsequent `nsh run` / `nsh dev` runs keep the signing configuration in
   `.nsh/harmonyos/project` (`.sign/sign-config.json5` in DevEco Studio 26.0.1+ and `signingConfigs` in
   `build-profile.json5`), and subsequent `nsh package` runs keep the signing configuration in `.nsh/out/harmonyos`.
   A signature in `.sign/sign-config.json5` is used only for the runtime in its `type`: `--runtime-os openharmony`
   leaves a `HarmonyOS` one alone and signs with the OpenHarmony SDK's debug keys.
3. `nsh run my-app --target harmonyos` then builds the signed HAP and installs it; `nsh package` builds the signed
   HAP for AppGallery Connect.

Apps that deliver modules at run time: check AppGallery's review rules on code delivered after installation before
relying on it. A bundle packaged in the HAP is part of the app.

## How it works

```
your app (Rust or TSX)     components, layout, state
nsh-engine                 one Engine per NshSurface (QuickJS for TSX), on threads of its own
nsh-platform-harmonyos     one crate: its library (src/lib.rs) is the ArkUI backend on N-API:
  app/                     NshSurface: engine, sessions, loads, signed packages, the dev server
  render/                  mount batches → ArkUI custom nodes (OH_ArkUI_*), decoration, canvases, shaders, NativeVSync
  text/                    a TextEngine on OH_Drawing_Typography: laid out on the engine thread, drawn on the UI thread
  input/ scroll/           touches, keys, system text inputs, native Scroll and Refresh
  navigation/ media/       stacks, modals, video (AVPlayer), web views (ArkWeb), images
  accessibility/           ArkUI's accessibility providers (api-23, api-26)
arkts/                     @nsh/harmonyos: NshHost and the ArkTS side of editors, menus, web views
  CLI (src/main.rs)
  package / run            `$NSH build <app>`, a cdylib runner (the backend + NSH's generated `nsh_rust_app`) built
                           with the NDK into libnsh_platform_harmonyos.so, a DevEco project from template/, hvigor, hdc
```

The project the CLI writes is a standard stage-model app: `EntryAbility` loads `pages/Index`, which places an
`NshSurface`'s `content` in a `ContentSlot` that fills the window. An app written in Rust is linked into the library
(`surface.runApp()`); a TSX app's bundle is a raw file of the HAP (`surface.loadResource("bundle.nshc")` or
`"bundle.js"`). The same `@nsh/harmonyos` package embeds NSH apps in an existing HarmonyOS app: see
[docs/embedding.md](docs/embedding.md).

[docs/development.md](docs/development.md) walks through starting from an empty repository or integrating into an
existing HarmonyOS project; [docs/architecture.md](docs/architecture.md) describes the backend's parts.

## Status

- Apps written in **Rust** (`nsh.json` `"rust"` and `"root"`), in **TSX**, and in TSX with Rust crates of their own
  (`"rust"` without `"root"`), whose components, modules and classes the runner links for the bundle to import.
- The backend supports views and their decoration, text, images, canvases, shader views,
  scroll views and lists with pull to refresh, text inputs, gestures and the responder system, the native animation
  graph, navigation stacks with HarmonyOS's headers, modals and sheets, popups, video, web views, accessibility,
  signed packages, `nsh dev` (feature `dev`), plus desktop multi-window, menus and tray support on `2in1`/PC devices.
- All 21 tests in `examples/testing` passed with NSH `0.11.0` on HarmonyOS API 26 (`2in1` device, plus phone compatibility mode verification).

### Platform limitations

- **Hardware surfaces inside texture exports**: Embedded separate hardware surfaces (`Video` / `ArkWeb` `XComponent`s) inside GPU texture exports or `Scene` captures depend on system surface composition support.

## Following NSH

The platform builds against NSH's released `0.11` crates on crates.io (to test a local NSH checkout, add a
`[patch.crates-io]` section pointing at it). Mount items, the text engine and events are NSH's protocol and grow
with each release; a new NSH may add mount items this backend skips until it handles them (`render/mount.rs`).

## Development

```sh
cargo test --workspace                                   # the CLI, and the backend's platform-independent parts
OHOS_NDK_HOME=… cargo run -- typedefs                    # regenerate @nsh/harmonyos's Index.d.ts

# the backend for the device (the CLI sets the same environment for cargo)
OHOS_NDK_HOME=… nsh package examples/counter --target harmonyos -v
```

`NSH_HARMONYOS_SOURCE=<checkout>` makes the CLI build runners on a local checkout of this repository.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the scope, the checks and how to title commits and pull requests.

## License

Apache-2.0.
