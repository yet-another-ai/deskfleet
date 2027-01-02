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
  parseKeychainList,
  signMacShareExtension,
  stageMacShareExtension,
  type MacShareCommandRunner,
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

test("adds temporary signing keychain to user search list and restores it on success or failure", async context => {
  const work = await mkdtemp(join(tmpdir(), "deskfleet-mac-share-keychain-test-"))
  context.after(() => rm(work, { recursive: true, force: true }))
  const fakeApp = join(work, "DeskFleet.app")
  await mkdir(join(fakeApp, "Contents/PlugIns/DeskFleetShare.appex"), { recursive: true })

  const existingKeychain = "/Users/runner/Library/Keychains/login.keychain-db"
  const identityHash = "4483D1F0FDCB5F483CE47F85BFBF57A75CCEDA40"
  assert.deepEqual(
    parseKeychainList(`    "${existingKeychain}"\n    "/Library/Keychains/System.keychain"\n`),
    [existingKeychain, "/Library/Keychains/System.keychain"],
  )

  const recordRun = (failCodesign: boolean) => {
    const calls: { file: string; args: readonly string[] }[] = []
    const runner: MacShareCommandRunner = (file, args) => {
      calls.push({ file, args: [...args] })
      if (file === "security" && args[0] === "list-keychains" && !args.includes("-s")) {
        return `    "${existingKeychain}"\n`
      }
      if (file === "security" && args[0] === "find-identity") {
        return `  1) ${identityHash} "Developer ID Application: Example (TEAMID)"\n     1 valid identities found\n`
      }
      if (failCodesign && file === "codesign") {
        throw new Error("simulated codesign failure")
      }
      return ""
    }
    return { calls, runner }
  }

  const ok = recordRun(false)
  signMacShareExtension(fakeApp, {
    CSC_LINK: Buffer.from("fake-p12").toString("base64"),
    CSC_KEY_PASSWORD: "secret",
  }, ok.runner, "darwin")

  const createCall = ok.calls.find(c => c.file === "security" && c.args[0] === "create-keychain")
  assert.ok(createCall)
  const tempKeychain = createCall.args.at(-1)!
  const listSetCalls = ok.calls.filter(c => c.file === "security" && c.args[0] === "list-keychains" && c.args.includes("-s"))
  assert.equal(listSetCalls.length, 2)
  assert.deepEqual(listSetCalls[0]!.args, ["list-keychains", "-d", "user", "-s", tempKeychain, existingKeychain])
  assert.deepEqual(listSetCalls[1]!.args, ["list-keychains", "-d", "user", "-s", existingKeychain])

  const partitionCall = ok.calls.find(c => c.file === "security" && c.args[0] === "set-key-partition-list")
  assert.ok(partitionCall)
  assert.ok(partitionCall.args.includes("-s"))
  assert.ok(partitionCall.args.includes("apple-tool:,apple:,codesign:"))

  const codesignIndex = ok.calls.findIndex(c => c.file === "codesign")
  const addSearchIndex = ok.calls.indexOf(listSetCalls[0]!)
  const restoreSearchIndex = ok.calls.indexOf(listSetCalls[1]!)
  const deleteIndex = ok.calls.findIndex(c => c.file === "security" && c.args[0] === "delete-keychain")
  assert.ok(addSearchIndex < codesignIndex && codesignIndex < restoreSearchIndex && restoreSearchIndex < deleteIndex)
  assert.ok(ok.calls[codesignIndex]!.args.includes(identityHash))
  assert.ok(ok.calls[codesignIndex]!.args.includes(tempKeychain))

  const failed = recordRun(true)
  assert.throws(() => signMacShareExtension(fakeApp, {
    CSC_LINK: Buffer.from("fake-p12").toString("base64"),
    CSC_KEY_PASSWORD: "secret",
  }, failed.runner, "darwin"), /simulated codesign failure/u)
  const failedListSets = failed.calls.filter(c => c.file === "security" && c.args[0] === "list-keychains" && c.args.includes("-s"))
  assert.equal(failedListSets.length, 2)
  assert.deepEqual(failedListSets[1]!.args, ["list-keychains", "-d", "user", "-s", existingKeychain])
  assert.ok(failed.calls.some(c => c.file === "security" && c.args[0] === "delete-keychain"))
})

test("signs DeskFleetShare.appex with rcodesign on Linux without touching macOS Keychain", async context => {
  const work = await mkdtemp(join(tmpdir(), "deskfleet-mac-share-linux-test-"))
  context.after(() => rm(work, { recursive: true, force: true }))
  const fakeApp = join(work, "DeskFleet.app")
  await mkdir(join(fakeApp, "Contents/PlugIns/DeskFleetShare.appex"), { recursive: true })

  const calls: { file: string; args: readonly string[] }[] = []
  const runner: MacShareCommandRunner = (file, args) => {
    calls.push({ file, args: [...args] })
    return ""
  }

  signMacShareExtension(fakeApp, {}, runner, "linux")
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.file, "rcodesign")
  assert.ok(calls[0]!.args.includes("--entitlements-xml-file"))

  calls.length = 0
  signMacShareExtension(fakeApp, {
    CSC_LINK: Buffer.from("fixture-p12").toString("base64"),
    CSC_KEY_PASSWORD: "secret",
  }, runner, "linux")
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.file, "rcodesign")
  assert.ok(calls[0]!.args.includes("--p12-file"))
  assert.ok(calls[0]!.args.includes("--p12-password-file"))
})
