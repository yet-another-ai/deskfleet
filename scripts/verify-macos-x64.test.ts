import assert from "node:assert/strict"
import { join, relative } from "node:path"
import test from "node:test"
import { verifyMacosX64 } from "./verify-macos-x64.ts"

const contents = join("mac", "deskfleet.app", "Contents")
const version = "1.2.3"

test("Intel packaging checks every native helper and loads the unpacked addon with the packaged Electron", () => {
  const checked: string[] = []
  verifyMacosX64(contents, version, (file, args, options) => {
    if (file === "lipo") {
      assert.equal(args[0], "-archs")
      checked.push(relative(contents, args[1]!).replaceAll("\\", "/"))
      return "arm64 x86_64\n"
    }
    assert.deepEqual(checked, [
      "MacOS/deskfleet",
      "Resources/app.asar.unpacked/out/main/deskfleet.node",
      "MacOS/auv",
      "Resources/native/deskfleet-native-ui",
      "PlugIns/DeskFleetShare.appex/Contents/MacOS/DeskFleetShare",
    ])
    assert.equal(file, "arch")
    assert.deepEqual(args.slice(0, 3), ["-x86_64", join(contents, "MacOS/deskfleet"), "-e"])
    assert.equal(args.at(-1), join(contents, "Resources/app.asar.unpacked/out/main/deskfleet.node"))
    assert.equal(options.env?.ELECTRON_RUN_AS_NODE, "1")
    return JSON.stringify({ version, os: "macos", arch: "x86_64" })
  })
})

test("an arm64-only helper fails before launching Electron", () => {
  assert.throws(() => verifyMacosX64(contents, version, (file, args) => {
    assert.equal(file, "lipo")
    return args[1]?.endsWith("deskfleet-native-ui") ? "arm64" : "x86_64"
  }), /Missing x86_64 slice .*deskfleet-native-ui.*arm64/u)
})

test("a stale packaged addon fails even with the correct architecture", () => {
  assert.throws(() => verifyMacosX64(contents, version, file => file === "lipo" ? "x86_64"
    : JSON.stringify({ version: "1.2.2", os: "macos", arch: "x86_64" })), { code: "ERR_ASSERTION" })
})
