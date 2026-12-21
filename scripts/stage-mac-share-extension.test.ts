import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import {
  MAC_SHARE_EXTENSION_BUNDLE_ID,
  macShareInfoPlist,
  macShareTarget,
  signMacShareExtension,
  stageMacShareExtension,
} from "../apps/desktop/scripts/stage-mac-share-extension.ts"

test("macOS share extension targets the host architecture and advertises valid share activation rules", () => {
  assert.equal(macShareTarget("arm64"), "arm64-apple-macos12.0")
  assert.equal(macShareTarget("x64"), "x86_64-apple-macos12.0")
  const plist = macShareInfoPlist("1.2.3")
  assert.match(plist, new RegExp(`<key>CFBundleIdentifier</key><string>${MAC_SHARE_EXTENSION_BUNDLE_ID.replaceAll(".", "\\.")}</string>`, "u"))
  assert.match(plist, /<key>CFBundleShortVersionString<\/key><string>1\.2\.3<\/string>/u)
  assert.match(plist, /<key>NSExtensionPointIdentifier<\/key><string>com\.apple\.share-services<\/string>/u)
  assert.match(plist, /<key>NSExtensionPrincipalClass<\/key><string>ShareViewController<\/string>/u)
  assert.match(plist, /<key>NSExtensionActivationSupportsFileWithMaxCount<\/key><integer>20<\/integer>/u)
  assert.doesNotMatch(plist, /TRUEPREDICATE/u)
})

test("macOS share extension staging is skipped on other platforms", () => {
  assert.equal(stageMacShareExtension({ platform: "linux" }), undefined)
  assert.equal(stageMacShareExtension({ platform: "win32" }), undefined)
})

test("stages, lints, ad-hoc signs, and verifies a sandboxed DeskFleetShare.appex on macOS", { skip: process.platform !== "darwin", timeout: 60_000 }, async context => {
  const work = await mkdtemp(join(tmpdir(), "deskfleet-mac-share-test-"))
  context.after(() => rm(work, { recursive: true, force: true }))
  const desktop = resolve(import.meta.dirname, "../apps/desktop")
  await mkdir(join(work, "native"), { recursive: true })
  await cp(join(desktop, "native/macos-share"), join(work, "native/macos-share"), { recursive: true })
  await writeFile(join(work, "package.json"), JSON.stringify({ version: "0.34.1" }))

  const appex = stageMacShareExtension({ desktopDirectory: work })
  assert.ok(appex)
  execFileSync("plutil", ["-lint", join(appex, "Contents/Info.plist")], { stdio: "pipe" })

  const fakeApp = join(work, "DeskFleet.app")
  await mkdir(join(fakeApp, "Contents/PlugIns"), { recursive: true })
  await cp(appex, join(fakeApp, "Contents/PlugIns/DeskFleetShare.appex"), { recursive: true })
  signMacShareExtension(fakeApp, {})
  const signedAppex = join(fakeApp, "Contents/PlugIns/DeskFleetShare.appex")
  execFileSync("codesign", ["--verify", "--deep", "--strict", signedAppex], { stdio: "pipe" })
  const entitlements = execFileSync("codesign", ["-d", "--entitlements", ":-", signedAppex], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
  assert.match(entitlements, /com\.apple\.security\.app-sandbox/u)
  assert.match(entitlements, /com\.apple\.security\.files\.user-selected\.read-only/u)
})
