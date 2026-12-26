import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import { fileURLToPath } from "node:url"
import { importSpecifiers, type SourceFile } from "./check-package-boundaries.ts"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")

const SUPPORT_FILE = /(?:\.(?:test|spec)\.ts$|\.story\.vue$|(?:^|\/)(?:fixtures|scripts|benchmarks|histoire|test)\/|\.config\.[cm]?ts$)/u
const NAMED_INJECA_IMPORT = /^\s*(?:import|export)\s*\{([^}]+)\}\s*from\s*(["'])injeca\2/gmu
const NAMESPACE_INJECA_IMPORT = /^\s*import\s*\*\s*as\s+[A-Za-z0-9_$]+\s+from\s*(["'])injeca\1/gmu
const FORBIDDEN_INJECA_EXPORTS = new Set(["injeca", "getContainer", "resetContainer", "setLogger"])

/**
 * Shrink-only allowlist of legacy flat files in `apps/desktop/src/main/*.ts`.
 * Place new main-process runtime modules under `apps/desktop/src/main/{core,sdk,plugins}/`.
 */
export const ALLOWED_DESKTOP_MAIN_FLAT_FILES = new Set([
  "apps/desktop/src/main/client.ts",
  "apps/desktop/src/main/index.ts",
])

/**
 * Shrink-only allowlist of legacy procedural `install*` wiring in `apps/desktop/src/main/`.
 * All Desktop Main runtime features wire through `injeca` `provide*`/`invoke*` units or plugins; keep this baseline at zero.
 */
export const ALLOWED_DESKTOP_CLIENT_INSTALL_CALLS = new Set<string>([])

/**
 * Shrink-only baseline for `openMachine()` in `apps/daemon/src/machine/runtime.ts`.
 * `openMachine()` has been migrated to `apps/daemon/src/core/machine-container.ts`;
 * keep this baseline at zero so procedural wiring cannot return.
 */
export const ALLOWED_OPEN_MACHINE_CONSTRUCTORS = new Set<string>([])
export const MAX_OPEN_MACHINE_NEW_EXPRESSIONS = 0
export const MAX_OPEN_MACHINE_LET_DECLARATIONS = 0

/**
 * Shrink-only allowlist of top-level fields on `DeskfleetDesktopApi` (`packages/client/src/desktop-api.ts`).
 * New cross-process or platform capabilities must be exposed as `injeca` SDK keys under `sdk/`.
 */
export const ALLOWED_DESKTOP_API_FIELDS = new Set([
  "superAgent",
  "remoteWorkspaceAgent",
  "platform",
  "mobile",
  "central",
  "siteAdministration",
  "onboarding",
  "appearance",
  "setInterfaceTextScale",
  "applications",
  "updates",
  "windowsDesktopService",
  "nativeDesktop",
  "networkDiagnostics",
  "outlineAudio",
  "application",
  "selectionMenu",
  "speech",
  "haptic",
  "openExternal",
  "openSessionWindow",
  "onOpenNotificationSession",
  "initialError",
  "target",
  "localChannels",
  "muxChannels",
  "locale",
  "settings",
  "catalog",
  "filesystem",
  "files",
  "desktop",
  "terminal",
  "agent",
  "providers",
  "system",
])

/**
 * Shrink-only allowlist of shipped source files allowed to call `getMainIpc()` or `getWindowIpc()`.
 * Core units receive container-owned `MainIpcContext` instances and plugins consume `pluginMainEventaKey`.
 */
export const ALLOWED_DIRECT_IPC_CALLERS = new Set<string>([])

/**
 * Shrink-only allowlist of shipped source files allowed to attach `app.on|once("will-quit")`.
 * Only the Electron host shutdown barrier owns `will-quit`; service teardown belongs to `injeca` `on("stop")` / `effect`.
 */
export const ALLOWED_WILL_QUIT_CALLERS = new Set([
  "apps/desktop/src/main/core/desktop-host.ts",
])

/**
 * Built-in system plugins allowed to import `sdk/system`.
 * User-level plugins (including `web-preview` and `mermaid`) must use only the public `sdk` surface.
 */
export const ALLOWED_SYSTEM_SDK_PLUGINS = new Set([
  "ports",
  "preview",
])

const SESSION_HOST_DECOUPLED_FILES = new Set([
  "packages/components/src/views/SessionWorkspaceView.vue",
  "packages/components/src/stores/layout.ts",
  "packages/components/src/components/session/SessionConversationPane.vue",
])

const SESSION_HOST_FORBIDDEN_WEB_PREVIEW_TOKENS =
  /\b(?:webPreview|WebPreviewWindowItem|SessionWebPreviewPanel|SessionLoopbackLinkDialog|sessionLoopbackLinkKey)\b/u

const PREVIEW_HOST_DECOUPLED_FILES = new Set([
  "packages/components/src/components/session/PreviewViewer.vue",
  "packages/components/src/components/session/AgentMarkdown.vue",
  "packages/components/src/components/session/AgentResourceViewer.vue",
  "packages/components/src/components/session/markdown/MarkdownCodeBlock.vue",
  "packages/components/src/composables/useInlineComments.ts",
  "packages/components/src/services/preview.ts",
])

const PREVIEW_HOST_FORBIDDEN_MERMAID_TOKENS =
  /\b(?:MermaidPreview|MarkdownMermaidNode|extractMermaidElements|renderMermaidDiagram)\b/u

export function extractDesktopApiFields(content: string): string[] {
  const match = /export interface DeskfleetDesktopApi\s*\{([\s\S]*?)\n\}/u.exec(content)
  if (!match) throw new Error("Could not locate `export interface DeskfleetDesktopApi` in packages/client/src/desktop-api.ts")
  const fields: string[] = []
  let braceDepth = 0
  for (const line of match[1]!.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) continue
    if (braceDepth === 0) {
      const prop = /^([A-Za-z0-9_]+)\??\s*[:(]/u.exec(trimmed)
      if (prop) fields.push(prop[1]!)
    }
    for (const ch of line) {
      if (ch === "{") braceDepth++
      else if (ch === "}") braceDepth--
    }
  }
  return fields
}

function pluginIdOfPath(path: string): string | undefined {
  const match = /(?:^|\/)src\/(?:main\/)?plugins\/([^/]+)\//u.exec(path)
  return match?.[1]
}

function isPluginSourcePath(path: string): boolean {
  return /(?:^|\/)src\/(?:main\/)?plugins\//u.test(path)
}

function targetsCoreModule(importerPath: string, specifier: string): boolean {
  if (/^@deskfleet\/[a-z0-9-]+\/core(?:\/|$)/u.test(specifier)) return true
  if (!specifier.startsWith(".")) return false
  const resolved = posix.normalize(posix.join(posix.dirname(importerPath), specifier))
  return /(?:^|\/)src\/(?:main\/)?core(?:\/|$)/u.test(resolved)
}

function targetsSystemSdkModule(importerPath: string, specifier: string): boolean {
  if (/^@deskfleet\/[a-z0-9-]+\/sdk\/system(?:\/|$)/u.test(specifier)) return true
  if (!specifier.startsWith(".")) return false
  const resolved = posix.normalize(posix.join(posix.dirname(importerPath), specifier))
  return /(?:^|\/)src\/(?:main\/)?sdk\/system(?:\/|$)/u.test(resolved)
}

function checkInjecaGlobalBan(file: SourceFile, specifiers: readonly string[], errors: string[]): void {
  for (const specifier of specifiers) {
    if (specifier === "injeca/global" || specifier.startsWith("injeca/global/")) {
      errors.push(`${file.path}: importing '${specifier}' is forbidden; use explicit createContainer() instances`)
    }
  }
  if (NAMESPACE_INJECA_IMPORT.test(file.content)) {
    NAMESPACE_INJECA_IMPORT.lastIndex = 0
    errors.push(`${file.path}: namespace import from 'injeca' is forbidden; import explicit container primitives instead`)
  }
  NAMED_INJECA_IMPORT.lastIndex = 0
  for (const match of file.content.matchAll(NAMED_INJECA_IMPORT)) {
    const bindings = match[1]!
      .split(",")
      .map(part => part.replace(/\btype\b/gu, "").trim().split(/\s+as\s+/u)[0]!.trim())
      .filter(Boolean)
    for (const binding of bindings) {
      if (FORBIDDEN_INJECA_EXPORTS.has(binding)) {
        errors.push(`${file.path}: importing global helper '${binding}' from 'injeca' is forbidden; pass explicit containers`)
      }
    }
  }
}

function checkDesktopMainWiring(file: SourceFile, errors: string[]): void {
  if (/\b(?:closers|syncCleanups)\b/u.test(file.content)) {
    errors.push(`${file.path}: manual closers/syncCleanups arrays are forbidden; register lifecycle teardown in injeca containers`)
  }
  for (const match of file.content.matchAll(/(?<!\.)\b(install[A-Z][A-Za-z0-9_]*)\s*\(/gu)) {
    const fn = match[1]!
    if (!ALLOWED_DESKTOP_CLIENT_INSTALL_CALLS.has(fn)) {
      errors.push(`${file.path}: new procedural call '${fn}(...)' is forbidden; wire new features as injeca plugins`)
    }
  }
}

function checkDaemonOpenMachine(file: SourceFile, errors: string[]): void {
  const startIndex = file.content.indexOf("async function openMachine(")
  if (startIndex < 0) return
  const endIndex = file.content.indexOf("\ntype Machine =", startIndex)
  const body = endIndex >= 0 ? file.content.slice(startIndex, endIndex) : file.content.slice(startIndex)

  const newMatches = [...body.matchAll(/\bnew\s+([A-Z][A-Za-z0-9_]*)\s*\(/gu)]
  for (const match of newMatches) {
    const ctor = match[1]!
    if (!ALLOWED_OPEN_MACHINE_CONSTRUCTORS.has(ctor)) {
      errors.push(`${file.path}: new direct instantiation 'new ${ctor}(...)' in openMachine() is forbidden; extract an injeca container unit`)
    }
  }
  if (newMatches.length > MAX_OPEN_MACHINE_NEW_EXPRESSIONS) {
    errors.push(
      `${file.path}: openMachine() has ${newMatches.length} 'new' instantiations (ratchet max ${MAX_OPEN_MACHINE_NEW_EXPRESSIONS})`,
    )
  }
  const letCount = [...body.matchAll(/^\s*let\s+/gmu)].length
  if (letCount > MAX_OPEN_MACHINE_LET_DECLARATIONS) {
    errors.push(
      `${file.path}: openMachine() has ${letCount} mutable 'let' declarations (ratchet max ${MAX_OPEN_MACHINE_LET_DECLARATIONS})`,
    )
  }
}

// Each adapter may own one explicit thread entry point. Use Tokio for async
// work and blocking calls, Rayon for CPU work, and wgpu for pixel conversion.
const RUST_THREAD_OWNERS = new Set([
  // OS thread affinity, non-Send state, or a native event loop.
  "crates/capture/src/windows/audio.rs",
  "crates/capture/src/windows/mod.rs",
  "crates/desktop-viewer/src/android/lifecycle.rs",
  "crates/native/src/input.rs",
  "crates/native/src/rtc/googcc.rs",
  "crates/native/src/speech/windows.rs",
  "crates/wayland/src/runtime.rs",
  // Interruptible display connections joined before their owners disappear.
  "crates/desktop-viewer/src/physical_input/wayland.rs",
  "crates/desktop-viewer/src/physical_input/x11.rs",
  "crates/x11/src/capture.rs",
  // Non-cancellable stdin, ConPTY reads and waitid(WNOWAIT).
  "crates/desktop-viewer/src/host.rs",
  "crates/native-ui/src/exit_prompt.rs",
  "crates/native/src/terminal.rs",
  "crates/native/src/terminal/unix/process.rs",
])

function checkRustConcurrency(file: SourceFile, errors: string[]) {
  if (/(?:^|\/)(?:tests?|examples|benches)\/|(?:^|\/|_)tests?\.rs$/u.test(file.path)) return

  // Match common call sites in rustfmt output, skipping inline unit tests.
  const source = file.content.replace(/^mod tests \{[\s\S]*?^\}/gmu, "").replace(/\/\/[^\n]*/gu, "")
  const threads = source.match(/\bthread::(?:spawn|Builder::new)\s*\(/gu) ?? []
  if (threads.length > (RUST_THREAD_OWNERS.has(file.path) ? 1 : 0)) {
    errors.push(file.path + ": new OS thread entry point requires a documented platform constraint. Use Tokio or Rayon for ordinary work")
  }
  if (/\b(?:unbounded_channel|async_channel::unbounded|mpsc::unbounded)\s*(?:::[^(\n]+)?\(/u.test(source)) {
    errors.push(file.path + ": use a bounded channel with explicit backpressure or coalescing")
  }
}

export function checkArchitectureRatchet(files: readonly SourceFile[]): string[] {
  const errors: string[] = []

  for (const file of files) {
    if (file.path.endsWith(".rs")) {
      checkRustConcurrency(file, errors)
      continue
    }
    const shipped = !SUPPORT_FILE.test(file.path)
    const specifiers = importSpecifiers(file.content)

    // 1. Global injeca ban applies everywhere (except the ratchet's own string-fixture tests).
    if (file.path !== "scripts/check-architecture-ratchet.test.ts") {
      checkInjecaGlobalBan(file, specifiers, errors)
    }

    if (!shipped) continue

    // 2. Flat desktop main directory freeze.
    if (/^apps\/desktop\/src\/main\/[^/]+\.ts$/u.test(file.path) && !ALLOWED_DESKTOP_MAIN_FLAT_FILES.has(file.path)) {
      errors.push(
        `${file.path}: flat file in apps/desktop/src/main/ is forbidden; place new modules under apps/desktop/src/main/{core,sdk,plugins}/`,
      )
    }

    // 3. Domain controllers stay pure TypeScript without injeca imports.
    if (file.path.endsWith("-controller.ts")) {
      for (const specifier of specifiers) {
        if (specifier === "injeca" || specifier.startsWith("injeca/")) {
          errors.push(`${file.path}: domain controller cannot import '${specifier}'; keep injeca wiring in core/ or plugins/*/plugin.ts`)
        }
      }
    }

    // 4. Plugin import boundaries: no plugins -> core, and no user plugins -> sdk/system.
    if (isPluginSourcePath(file.path)) {
      const pluginId = pluginIdOfPath(file.path)
      for (const specifier of specifiers) {
        if (targetsCoreModule(file.path, specifier)) {
          errors.push(`${file.path}: plugin module cannot import core module '${specifier}'; depend on sdk keys instead`)
        }
        if (targetsSystemSdkModule(file.path, specifier) && (!pluginId || !ALLOWED_SYSTEM_SDK_PLUGINS.has(pluginId))) {
          errors.push(
            `${file.path}: user-level plugin '${pluginId ?? "unknown"}' cannot import system SDK '${specifier}'; use the public sdk surface`,
          )
        }
      }
    }

    // 5. Direct global IPC & will-quit listener freeze.
    if (/\b(?:getMainIpc|getWindowIpc)\s*\(/u.test(file.content) && !ALLOWED_DIRECT_IPC_CALLERS.has(file.path)) {
      errors.push(`${file.path}: direct getMainIpc()/getWindowIpc() call is forbidden; inject pluginMainEventaKey instead`)
    }
    if (/\bapp\.(?:on|once)\(\s*["']will-quit["']/u.test(file.content) && !ALLOWED_WILL_QUIT_CALLERS.has(file.path)) {
      errors.push(`${file.path}: direct app.on|once("will-quit") is forbidden; use injeca on("stop") or effect teardown`)
    }
    if (file.path === "packages/components/src/views/RemoteControlView.vue") {
      if (/\bPortForwardPanel\b/u.test(file.content) || specifiers.some(s => s.includes("plugins/ports"))) {
        errors.push(
          `${file.path}: RemoteControlView cannot hardcode PortForwardPanel or import plugins/ports; consume systemWindowsKey registrations`,
        )
      }
    }

    // 6. Migrated plugin decoupling guards (no hardcoded platform checks or host view special cases).
    if (/\bisWebPreviewSupported\b/u.test(file.content)) {
      errors.push(
        `${file.path}: 'isWebPreviewSupported' is forbidden; gate web-preview availability through injeca 'portsApiKey' presence`,
      )
    }
    if (SESSION_HOST_DECOUPLED_FILES.has(file.path)) {
      for (const specifier of specifiers) {
        if (specifier.includes("plugins/web-preview")) {
          errors.push(
            `${file.path}: session host module cannot import '${specifier}'; route custom windows through windowsSdkKey`,
          )
        }
      }
      const tokenMatch = SESSION_HOST_FORBIDDEN_WEB_PREVIEW_TOKENS.exec(file.content)
      if (tokenMatch) {
        errors.push(
          `${file.path}: session host module cannot hardcode '${tokenMatch[0]}'; keep web-preview isolated inside plugins/web-preview`,
        )
      }
    }
    if (
      file.path === "packages/components/src/views/SessionWorkspaceView.vue"
      && /\bSessionPreviewWindow\b/u.test(file.content)
    ) {
      errors.push(
        `${file.path}: SessionWorkspaceView cannot hardcode SessionPreviewWindow; delegate preview tabs to plugins/preview via systemWindowsKey`,
      )
    }
    if (PREVIEW_HOST_DECOUPLED_FILES.has(file.path)) {
      for (const specifier of specifiers) {
        if (specifier.includes("plugins/mermaid")) {
          errors.push(
            `${file.path}: preview host module cannot import '${specifier}'; consume previewSdkKey contributions instead`,
          )
        }
      }
      const mermaidToken = PREVIEW_HOST_FORBIDDEN_MERMAID_TOKENS.exec(file.content)
      if (mermaidToken) {
        errors.push(
          `${file.path}: preview host module cannot hardcode '${mermaidToken[0]}'; keep mermaid isolated inside plugins/mermaid`,
        )
      }
    }

    // 7. Specific legacy wiring ratchets.
    if (file.path.startsWith("apps/desktop/src/main/") && !file.path.endsWith("-controller.ts")) {
      checkDesktopMainWiring(file, errors)
    } else if (file.path === "apps/daemon/src/machine/runtime.ts") {
      checkDaemonOpenMachine(file, errors)
    } else if (file.path === "packages/client/src/desktop-api.ts") {
      for (const field of extractDesktopApiFields(file.content)) {
        if (!ALLOWED_DESKTOP_API_FIELDS.has(field)) {
          errors.push(
            `${file.path}: new top-level field '${field}' on DeskfleetDesktopApi is forbidden; expose plugin capabilities via injeca SDK keys`,
          )
        }
      }
    }
  }

  return errors
}

export function loadTrackedSourceFiles(directory: string): SourceFile[] {
  const tracked = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.ts", "*.mts", "*.vue", "apps/*/src/*.rs", "crates/*/src/*.rs"],
    { cwd: directory, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean)
  return tracked
    .filter(path => existsSync(join(directory, path)))
    .map(path => ({ path, content: readFileSync(join(directory, path), "utf8") }))
}

if (import.meta.main) {
  const files = loadTrackedSourceFiles(root)
  const errors = checkArchitectureRatchet(files)
  for (const error of errors) console.error(error)
  if (errors.length > 0) process.exit(1)
  console.log(`Architecture ratchet holds across ${files.length} tracked source files`)
}
