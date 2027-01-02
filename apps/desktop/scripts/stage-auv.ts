import { copyFile, cp, mkdir, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { binaryPath } from "@auv-js/cli/binary"
import { macArm64, macCross, macIntel, macTarget } from "../build/target.ts"

/** Linux's private libraries, OCR data, and licenses travel beside its executable. */
export async function stageAuv(): Promise<void> {
  // The CLI's binaryPath() always selects the host's optional dependency.
  const auvRequire = createRequire(import.meta.resolve("@auv-js/cli/package.json"))
  const source = macIntel
    ? auvRequire.resolve("@auv-js/cli-darwin-x64/bin/auv")
    : macArm64 && macCross
      ? auvRequire.resolve("@auv-js/cli-darwin-arm64/bin/auv")
      : binaryPath()
  const override = process.env.DESKFLEET_AUV_BINARY?.trim()
  const destination = resolve(import.meta.dirname, "../out/auv")
  await rm(destination, { recursive: true, force: true })
  if (process.platform === "linux" && !macTarget) {
    await cp(dirname(source), destination, { recursive: true, verbatimSymlinks: true })
    if (override) {
      await copyFile(override, join(destination, "auv"))
    }
  } else {
    await mkdir(destination, { recursive: true })
    await copyFile(override || source, join(destination, process.platform === "win32" && !macTarget ? "auv.exe" : "auv"))
  }
}

if (import.meta.main) await stageAuv()
