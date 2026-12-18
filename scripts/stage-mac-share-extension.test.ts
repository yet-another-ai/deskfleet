import assert from "node:assert/strict"
import test from "node:test"
import { macShareInfoPlist, macShareTarget, stageMacShareExtension } from "../apps/desktop/scripts/stage-mac-share-extension.ts"

test("macOS share extension targets the host architecture and advertises share services", () => {
  assert.equal(macShareTarget("arm64"), "arm64-apple-macos12.0")
  assert.equal(macShareTarget("x64"), "x86_64-apple-macos12.0")
  const plist = macShareInfoPlist("1.2.3")
  assert.match(plist, /<key>CFBundleIdentifier<\/key><string>io\.github\.yet-another-ai\.deskfleet\.ShareExtension<\/string>/u)
  assert.match(plist, /<key>CFBundleShortVersionString<\/key><string>1\.2\.3<\/string>/u)
  assert.match(plist, /<key>NSExtensionPointIdentifier<\/key><string>com\.apple\.share-services<\/string>/u)
  assert.match(plist, /<key>NSExtensionPrincipalClass<\/key><string>ShareViewController<\/string>/u)
  assert.match(plist, /<key>NSExtensionActivationSupportsFileWithMaxCount<\/key><integer>20<\/integer>/u)
})

test("macOS share extension staging is skipped on other platforms", () => {
  assert.equal(stageMacShareExtension({ platform: "linux" }), undefined)
  assert.equal(stageMacShareExtension({ platform: "win32" }), undefined)
})
