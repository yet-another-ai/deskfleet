import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

interface CargoPackage { name: string; version: string; manifest_path: string }
interface CargoMessage { reason?: string; package_id?: string; target?: { name?: string }; filenames?: string[]; out_dir?: string }

/** Locate the locked `nsh-platform-web` browser runtime (`web/nsh.js` and `web/browser/*.js`). */
export function webNshRuntimeSource(metadata: { packages: CargoPackage[] }): string {
  const pkg = metadata.packages.find(p => p.name === "nsh-platform-web")
  if (!pkg) throw new Error("Expected locked nsh-platform-web dependency")
  const source = join(dirname(pkg.manifest_path), "web")
  if (!existsSync(join(source, "nsh.js")) || !existsSync(join(source, "browser/runtime.js"))) {
    throw new Error(`NSH ${pkg.version} is missing its web runtime JS sources`)
  }
  return source
}

export function parseViewerStorybookBuild(jsonLines: string): { wasmPath: string; controlsJsPath: string } {
  const messages = jsonLines.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as CargoMessage)
  const wasmPath = messages
    .find(m => m.reason === "compiler-artifact" && m.target?.name === "deskfleet_viewer_storybook_web")
    ?.filenames?.find(f => f.endsWith(".wasm"))
  const outDir = messages.find(
    m => m.reason === "build-script-executed" && m.package_id?.includes("deskfleet-viewer-storybook-web"),
  )?.out_dir
  if (!wasmPath || !outDir) throw new Error("Cargo did not emit viewer-storybook-web wasm and OUT_DIR")
  return { wasmPath, controlsJsPath: join(outDir, "controls.js") }
}

export function prepareViewerStorybook(repoRoot: string): string {
  const execOpts = { cwd: repoRoot, encoding: "utf8" as const, maxBuffer: 32 * 1024 * 1024 }
  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--locked", "--format-version", "1", "--filter-platform", "wasm32-unknown-unknown"], execOpts),
  ) as { packages: CargoPackage[] }
  const webSource = webNshRuntimeSource(metadata)

  const buildOutput = execFileSync(
    "cargo",
    ["build", "-p", "deskfleet-viewer-storybook-web", "--target", "wasm32-unknown-unknown", "--profile", "wasm-storybook", "--locked", "--message-format=json"],
    { ...execOpts, stdio: ["ignore", "pipe", "inherit"] },
  )
  const { wasmPath, controlsJsPath } = parseViewerStorybookBuild(buildOutput)

  const dest = join(repoRoot, "packages/components/.storybook/generated/nsh-viewer")
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(join(dest, "browser"), { recursive: true })
  copyFileSync(join(webSource, "nsh.js"), join(dest, "nsh.js"))
  for (const file of readdirSync(join(webSource, "browser"))) {
    if (file.endsWith(".js")) copyFileSync(join(webSource, "browser", file), join(dest, "browser", file))
  }
  copyFileSync(wasmPath, join(dest, "viewer-controls.wasm"))
  copyFileSync(controlsJsPath, join(dest, "controls.js"))
  console.log(`Prepared NSH viewer Storybook runtime at ${dest}`)
  return dest
}

if (import.meta.main) prepareViewerStorybook(resolve(import.meta.dirname, ".."))
