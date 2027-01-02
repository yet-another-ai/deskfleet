import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const [target, ...extra] = process.argv.slice(2)
if (extra.length || (target !== undefined && target !== "macos-arm64" && target !== "macos-x64")) {
  throw new Error("Usage: node scripts/build-daemon.ts [macos-arm64 | macos-x64]")
}

const macArm64 = target === "macos-arm64"
const macIntel = target === "macos-x64"
const macTarget = macArm64 || macIntel

const output = join(root, "apps/daemon/dist", target ?? "")
const executable = join(output, process.platform === "win32" && !macTarget ? "deskfleet-daemon.exe" : "deskfleet-daemon")

function verifyMacArchitecture(path: string, expected: "arm64" | "x86_64"): void {
  const architectures = execFileSync("lipo", ["-archs", path], { encoding: "utf8" }).trim()
  if (!architectures.split(/\s+/u).includes(expected)) {
    throw new Error(`${path} must include ${expected} (found ${architectures})`)
  }
}

mkdirSync(output, { recursive: true })
const expectedArch = macIntel ? "x86_64" : macArm64 ? "arm64" : undefined
if (expectedArch) verifyMacArchitecture(join(output, "deskfleet.node"), expectedArch)

const bunTarget = macIntel
  ? "--target=bun-darwin-x64-baseline"
  : macArm64
    ? "--target=bun-darwin-arm64"
    : undefined

execFileSync("bun", [
  "build", "apps/daemon/src/standalone.ts", "--compile",
  "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
  "--define", `DESKFLEET_TARGET_MACOS_ARM64=${macArm64}`,
  "--define", `DESKFLEET_TARGET_MACOS_X64=${macIntel}`,
  "--define", `__DESKFLEET_ADHD_SKILL__=${JSON.stringify(readFileSync(join(root, ".agents/skills/i-have-adhd/SKILL.md"), "utf8"))}`,
  ...(bunTarget ? [bunTarget] : []),
  "--outfile", executable,
], { cwd: root, stdio: "inherit" })

if (expectedArch) verifyMacArchitecture(executable, expectedArch)
if (process.platform === "darwin") {
  execFileSync("codesign", ["--force", "--sign", "-", executable], { stdio: "inherit" })
} else if (macTarget) {
  execFileSync("rcodesign", ["sign", executable], { stdio: "inherit" })
}
