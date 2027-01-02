import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

// Test native helpers without Capacitor, UIKit or viewer builds. Darwin-framework
// files run in host swift test on macOS and compile against iPhoneOS.sdk on Linux CI.
const isDarwin = process.platform === "darwin"
const darwinOnly = new Set(["RemoteDesktopDisplaySync.swift", "OutlineAudioShared.swift", "PageCaptureBounds.swift", "RemoteDesktopDisplaySyncTests.swift", "OutlineAudioAnalyzerTests.swift", "PageCaptureBoundsTests.swift"])
const workspace = mkdtempSync(join(tmpdir(), "deskfleet-ios-files-tests-"))
try {
  mkdirSync(join(workspace, "Sources", "DeskFleetLocalFiles"), { recursive: true })
  mkdirSync(join(workspace, "Tests", "DeskFleetLocalFilesTests"), { recursive: true })
  for (const name of ["LocalFilesEndpoint.swift", "FirebaseTelemetryBridge.swift", "RemoteDesktopModifiers.swift", "RemoteDesktopControlState.swift", "RemoteDesktopDisplaySync.swift", "SelectionMenuState.swift", "TerminalKeyboardState.swift", "ShareInbox.swift", "OutlineAudioShared.swift", "PageCaptureBounds.swift", "LoopbackWebUrl.swift"]) {
    if (isDarwin || !darwinOnly.has(name)) copyFileSync(new URL(`../Sources/DeskFleetBridge/${name}`, import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", name))
  }
  if (isDarwin) copyFileSync(new URL("../../../../apps/web/ios/App/BroadcastUpload/SampleHandler.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "SampleHandler.swift"))
  for (const name of ["LocalFilesEndpointTests.swift", "ShareInboxTests.swift", "RemoteDesktopModifiersTests.swift", "RemoteDesktopControlStateTests.swift", "RemoteDesktopDisplaySyncTests.swift", "SelectionMenuStateTests.swift", "TerminalKeyboardStateTests.swift", "OutlineAudioAnalyzerTests.swift", "PageCaptureBoundsTests.swift", "LoopbackWebUrlTests.swift"]) {
    if (isDarwin || !darwinOnly.has(name)) copyFileSync(new URL(`./${name}`, import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", name))
  }
  writeFileSync(join(workspace, "Package.swift"), `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "DeskFleetLocalFiles"${isDarwin ? ", platforms: [.macOS(.v13)]" : ""}, targets: [
  .target(name: "DeskFleetLocalFiles"),
  .testTarget(name: "DeskFleetLocalFilesTests", dependencies: ["DeskFleetLocalFiles"])
])
`)
  const hostEnv: NodeJS.ProcessEnv = { ...process.env, CLANG_MODULE_CACHE_PATH: join(workspace, "module-cache") }
  if (!isDarwin) {
    delete hostEnv.SDKROOT
    delete hostEnv.MACOSX_DEPLOYMENT_TARGET
    delete hostEnv.IPHONEOS_DEPLOYMENT_TARGET
  }
  const result = spawnSync("swift", ["test", "--disable-sandbox", "--package-path", workspace, "--cache-path", join(workspace, "cache"), "--config-path", join(workspace, "config"), "--security-path", join(workspace, "security"), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: hostEnv,
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(workspace, { recursive: true, force: true })
}
