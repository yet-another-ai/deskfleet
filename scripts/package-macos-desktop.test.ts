import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { mergeMacUpdates } from "./merge-macos-updates.ts"
import { packageMacosDesktop, scrubMachORpaths } from "./package-macos-desktop.ts"

function fixture(context: TestContext, version = "0.40.0"): string {
  const root = mkdtempSync(join(tmpdir(), "deskfleet-mac-pkg-"))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, "apps/desktop/build"), { recursive: true })
  mkdirSync(join(root, "apps/desktop/native/macos-share"), { recursive: true })
  writeFileSync(join(root, "apps/desktop/package.json"), JSON.stringify({ version }))
  writeFileSync(join(root, "apps/desktop/build/entitlements.mac.plist"), "<plist version=\"1.0\"><dict/></plist>\n")
  writeFileSync(join(root, "apps/desktop/native/macos-share/ShareExtension.entitlements"), "<plist version=\"1.0\"><dict/></plist>\n")
  return root
}

test("packages arm64 and x64 macOS installers, verifies helper entitlements, and merges feeds", async context => {
  const merged = mkdtempSync(join(tmpdir(), "deskfleet-mac-merged-"))
  context.after(() => rmSync(merged, { recursive: true, force: true }))
  for (const platform of ["macos-arm64", "macos-x64"] as const) {
    const arch = platform === "macos-x64" ? "x64" : "arm64"
    const root = fixture(context)
    const calls: string[] = []
    await packageMacosDesktop(root, platform, true, {
      MAC_CSC_LINK: "p12", MAC_CSC_KEY_PASSWORD: "pw", APPLE_API_KEY_P8: "p8", APPLE_API_KEY_ID: "kid", APPLE_API_ISSUER: "iss",
    }, {
      nowIso: () => "2027-01-02T00:00:00.000Z",
      buildBlockMap: async (_file, out) => { writeFileSync(out, "bm"); return { size: 42, sha512: `${arch}-sha`, blockMapSize: 2 } },
      run: (file, args, opts) => {
        calls.push(`${file} ${args[0] ?? ""}`)
        if (file === "pnpm") {
          assert.ok(!args.includes("--"))
          assert.ok(args.includes("--mac"))
          assert.equal(opts?.env?.CSC_LINK, "p12")
          const contents = join(root, "apps/desktop/release", arch === "arm64" ? "mac-arm64" : "mac", "deskfleet.app/Contents")
          for (const dir of ["MacOS", "Frameworks/DeskFleet Helper (Renderer).app", "PlugIns/DeskFleetShare.appex/Contents/MacOS", "Resources/native", "Resources/app.asar.unpacked/out/main"]) mkdirSync(join(contents, dir), { recursive: true })
          writeFileSync(join(contents, "Info.plist"), "")
        } else if (file === "apple-cross" && args[0] === "package") {
          assert.equal(opts?.env?.APPSTORE_CERTIFICATES_FILE_BASE64, "p12")
          assert.equal(opts?.env?.APPSTORE_API_PRIVATE_KEY, "p8")
          assert.equal(args[args.indexOf("--app-name") + 1], "deskfleet")
          const signed = join(args[args.indexOf("--output-dir") + 1]!, "deskfleet.app/Contents")
          mkdirSync(join(signed, "Frameworks/DeskFleet Helper (Renderer).app"), { recursive: true })
          mkdirSync(join(signed, "PlugIns/DeskFleetShare.appex"), { recursive: true })
          writeFileSync(args[args.indexOf("--dmg-out") + 1]!, "dmg")
        } else if (file === "apple-cross" && args[0] === "verify") {
          assert.ok(args.includes("--no-check-linkage"))
          assert.ok(args.includes("--entitlements-path"))
        } else if (file === "zip") {
          assert.equal(args[3], "deskfleet.app")
          writeFileSync(args[2]!, "zip")
        }
      },
    })
    assert.ok(calls.includes("rcodesign staple"))
    assert.ok(existsSync(join(root, `apps/desktop/release/deskfleet-0.40.0-mac-${arch}.zip.blockmap`)))
    writeFileSync(join(merged, arch === "x64" ? "latest-mac-x64.yml" : "latest-mac.yml"), readFileSync(join(root, "apps/desktop/release/latest-mac.yml")))
  }
  mergeMacUpdates(merged, "0.40.0")
})

test("production packaging rejects missing release secrets upfront", async context => {
  const root = fixture(context)
  await assert.rejects(packageMacosDesktop(root, "macos-arm64", true, {}, { run: () => assert.fail("must not run") }), /MAC_CSC_LINK/)
})

test("scrubMachORpaths removes build-host absolute LC_RPATH load commands while preserving @loader_path and /usr/lib/swift", () => {
  const rpathCmd = (value: string): Buffer => {
    const raw = Buffer.from(`${value}\0`, "utf8")
    const size = Math.ceil((12 + raw.length) / 8) * 8
    const cmd = Buffer.alloc(size)
    cmd.writeUInt32LE(0x8000001c, 0)
    cmd.writeUInt32LE(size, 4)
    cmd.writeUInt32LE(12, 8)
    raw.copy(cmd, 12)
    return cmd
  }
  const keepA = rpathCmd("@loader_path")
  const drop = rpathCmd("/Users/runner/work/sherpa-onnx/build/install/lib")
  const keepB = rpathCmd("/usr/lib/swift")
  const cmds = Buffer.concat([keepA, drop, keepB])
  const macho = Buffer.alloc(32 + cmds.length + 64)
  macho.writeUInt32LE(0xfeedfacf, 0)
  macho.writeUInt32LE(3, 16)
  macho.writeUInt32LE(cmds.length, 20)
  cmds.copy(macho, 32)

  const scrubbed = scrubMachORpaths(macho)
  assert.ok(scrubbed)
  assert.equal(scrubbed.readUInt32LE(16), 2)
  assert.equal(scrubbed.readUInt32LE(20), keepA.length + keepB.length)
  assert.deepEqual(scrubbed.subarray(32, 32 + keepA.length + keepB.length), Buffer.concat([keepA, keepB]))
  assert.equal(scrubMachORpaths(scrubbed), null)
})
