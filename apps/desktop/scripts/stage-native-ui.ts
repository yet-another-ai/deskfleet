import { execFileSync } from "node:child_process"
import { copyFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { macIntel } from "../build/target.ts"

// The unified native GPUI/NSH UI host is available on Linux, Windows, and macOS.
// Keep the executable outside ASAR so the desktop host can launch its independent windows.
if (process.platform === "linux" || process.platform === "win32" || process.platform === "darwin") {
  const root = resolve(import.meta.dirname, "../../..")
  const target = macIntel ? "x86_64-apple-darwin"
    : execFileSync("rustc", ["--print", "host-tuple"], { cwd: root, encoding: "utf8" }).trim()
  // CI's workspace release build already produced this executable.
  if (process.env.DESKFLEET_NATIVE_PREBUILT !== "1") {
    execFileSync("cargo", ["build", "-p", "deskfleet-native-ui", "--bin", "deskfleet-native-ui", "--release", "--locked", "--target", target], {
      cwd: root, stdio: "inherit",
      // Keep local cross-builds on the same CoreMedia ABI as build:macos-x64.
      env: macIntel ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: "11.0" } : process.env,
    })
  }
  const output = resolve(import.meta.dirname, "../out/native")
  await mkdir(output, { recursive: true })
  const name = process.platform === "win32" ? "deskfleet-native-ui.exe" : "deskfleet-native-ui"
  await copyFile(join(root, "target", target, "release", name), join(output, name))
}
