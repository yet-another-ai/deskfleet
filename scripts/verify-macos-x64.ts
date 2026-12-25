import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"

type Run = (file: string, args: string[], options: { encoding: "utf8"; env?: NodeJS.ProcessEnv; timeout?: number }) => string

/** Check the shipped files, including native helpers staged independently of Electron. */
export function verifyMacosX64(contents: string, version: string, run: Run = execFileSync): void {
  const electron = join(contents, "MacOS/deskfleet")
  const addon = join(contents, "Resources/app.asar.unpacked/out/main/deskfleet.node")
  for (const file of [
    electron,
    addon,
    join(contents, "MacOS/auv"),
    join(contents, "Resources/native/deskfleet-native-ui"),
    join(contents, "PlugIns/DeskFleetShare.appex/Contents/MacOS/DeskFleetShare"),
  ]) {
    const archs = run("lipo", ["-archs", file], { encoding: "utf8" }).trim()
    assert.ok(archs.split(/\s+/u).includes("x86_64"), `Missing x86_64 slice in ${file} (found ${archs})`)
  }

  // Exercise the unpacked addon in the packaged x64 Electron process under Rosetta.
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
