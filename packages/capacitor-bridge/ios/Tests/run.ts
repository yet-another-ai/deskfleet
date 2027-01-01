import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

// Test native helpers on macOS without Capacitor, UIKit or viewer builds.
const workspace = mkdtempSync(join(tmpdir(), "deskfleet-ios-files-tests-"))
try {
  mkdirSync(join(workspace, "Sources", "DeskFleetLocalFiles"), { recursive: true })
  mkdirSync(join(workspace, "Tests", "DeskFleetLocalFilesTests"), { recursive: true })
  copyFileSync(new URL("../Sources/DeskFleetBridge/LocalFilesEndpoint.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "LocalFilesEndpoint.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/FirebaseTelemetryBridge.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "FirebaseTelemetryBridge.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/RemoteDesktopModifiers.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "RemoteDesktopModifiers.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/RemoteDesktopControlState.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "RemoteDesktopControlState.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/RemoteDesktopDisplaySync.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "RemoteDesktopDisplaySync.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/SelectionMenuState.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "SelectionMenuState.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/TerminalKeyboardState.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "TerminalKeyboardState.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/ShareInbox.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "ShareInbox.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/OutlineAudioShared.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "OutlineAudioShared.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/PageCaptureBounds.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "PageCaptureBounds.swift"))
  copyFileSync(new URL("../Sources/DeskFleetBridge/LoopbackWebUrl.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "LoopbackWebUrl.swift"))
  copyFileSync(new URL("../../../../apps/web/ios/App/BroadcastUpload/SampleHandler.swift", import.meta.url), join(workspace, "Sources", "DeskFleetLocalFiles", "SampleHandler.swift"))
  copyFileSync(new URL("./LocalFilesEndpointTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "LocalFilesEndpointTests.swift"))
  copyFileSync(new URL("./ShareInboxTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "ShareInboxTests.swift"))
  copyFileSync(new URL("./RemoteDesktopModifiersTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "RemoteDesktopModifiersTests.swift"))
  copyFileSync(new URL("./RemoteDesktopControlStateTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "RemoteDesktopControlStateTests.swift"))
  copyFileSync(new URL("./RemoteDesktopDisplaySyncTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "RemoteDesktopDisplaySyncTests.swift"))
  copyFileSync(new URL("./SelectionMenuStateTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "SelectionMenuStateTests.swift"))
  copyFileSync(new URL("./TerminalKeyboardStateTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "TerminalKeyboardStateTests.swift"))
  copyFileSync(new URL("./OutlineAudioAnalyzerTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "OutlineAudioAnalyzerTests.swift"))
  copyFileSync(new URL("./PageCaptureBoundsTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "PageCaptureBoundsTests.swift"))
  copyFileSync(new URL("./LoopbackWebUrlTests.swift", import.meta.url), join(workspace, "Tests", "DeskFleetLocalFilesTests", "LoopbackWebUrlTests.swift"))
  writeFileSync(join(workspace, "Package.swift"), `// swift-tools-version: 5.9
import PackageDescription
let package = Package(name: "DeskFleetLocalFiles", platforms: [.macOS(.v13)], targets: [
  .target(name: "DeskFleetLocalFiles"),
  .testTarget(name: "DeskFleetLocalFilesTests", dependencies: ["DeskFleetLocalFiles"])
])
`)
  const result = spawnSync("swift", ["test", "--disable-sandbox", "--package-path", workspace, "--cache-path", join(workspace, "cache"), "--config-path", join(workspace, "config"), "--security-path", join(workspace, "security"), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(workspace, "module-cache") },
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(workspace, { recursive: true, force: true })
}
