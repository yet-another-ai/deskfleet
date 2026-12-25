import { bundledDshRuntime, electronDshHost } from "@deskfleet/dsh-runtime"
import { smokeDsh } from "@deskfleet/dsh-runtime/smoke"
import { stageDsh } from "@deskfleet/dsh-runtime/stage"
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { macIntel } from "../build/target.ts"

const directory = resolve(import.meta.dirname, "../out/dsh")
// The clean CI checkout installs Electron lazily on first use. Run both
// the pre-packaging and packaged native helper checks on the target runtime.
if (macIntel) process.env.ELECTRON_INSTALL_ARCH = "x64"
const executable = createRequire(import.meta.url)("electron") as string
if (macIntel) {
  // Rosetta's first translation of Electron can exceed the DSH command deadline.
  // An existing local ARM Electron install also ignores ELECTRON_INSTALL_ARCH.
  const arch = execFileSync(executable, ["-p", "process.arch"], {
    env: { ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", timeout: 180_000,
  }).trim()
  if (arch !== "x64") throw new Error("Intel packaging needs a fresh x64 Electron installation")
}
await stageDsh(directory, macIntel ? "macos-x64" : undefined)
await smokeDsh(bundledDshRuntime(directory, electronDshHost(executable)))
