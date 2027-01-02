import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

type Run = (file: string, args: string[], options: { encoding: "utf8"; env?: NodeJS.ProcessEnv; timeout?: number }) => string

export function verifyMacosDesktopContents(
  contents: string,
  expectedSlice: "arm64" | "x86_64",
  lipoArchs: (command: [string, ...string[]]) => string = cmd => execFileSync(cmd[0], cmd.slice(1), { encoding: "utf8" }).trim(),
): void {
  const cpu = expectedSlice === "x86_64" ? "x64" : "arm64"
  const files = [
    join(contents, "MacOS/deskfleet"),
    join(contents, "Resources/app.asar.unpacked/out/main/deskfleet.node"),
    join(contents, "MacOS/auv"),
    join(contents, "Resources/native/deskfleet-native-ui"),
    join(contents, "PlugIns/DeskFleetShare.appex/Contents/MacOS/DeskFleetShare"),
    ...[
      join(contents, `Resources/dsh/node_modules/node-pty/prebuilds/darwin-${cpu}/pty.node`),
      join(contents, `Resources/dsh/node_modules/node-pty/prebuilds/darwin-${cpu}/spawn-helper`),
    ].filter(existsSync),
  ]
  for (const file of files) {
    const archs = lipoArchs(["lipo", "-archs", file]).trim()
    assert.ok(archs.split(/\s+/u).includes(expectedSlice), `Missing ${expectedSlice} slice in ${file} (found ${archs})`)
  }
}

/** Check the shipped files, including native helpers staged independently of Electron. */
export function verifyMacosX64(contents: string, version: string, run: Run = execFileSync): void {
  verifyMacosDesktopContents(contents, "x86_64", cmd => run(cmd[0], cmd.slice(1), { encoding: "utf8" }))
  const electron = join(contents, "MacOS/deskfleet")
  const addon = join(contents, "Resources/app.asar.unpacked/out/main/deskfleet.node")
  const info = run("arch", ["-x86_64", electron, "-e", `
    const addon = { exports: {} }
    process.dlopen(addon, process.argv[1])
    process.stdout.write(JSON.stringify(addon.exports.nativeInfo()))
  `, addon], { encoding: "utf8", env: { ELECTRON_RUN_AS_NODE: "1" }, timeout: 180_000 })
  assert.deepEqual(JSON.parse(info), { version, os: "macos", arch: "x86_64" })
}

if (import.meta.main) {
  const desktop = resolve(import.meta.dirname, "../apps/desktop")
  const { version } = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")) as { version: string }
  verifyMacosX64(join(desktop, "release/mac/deskfleet.app/Contents"), version)
  console.log(`Verified Intel macOS app, native helpers and packaged addon for ${version}`)
}
