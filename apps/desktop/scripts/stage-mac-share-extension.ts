import { execFileSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const extensionBundleId = "io.github.yet-another-ai.deskfleet.ShareExtension"

export function macShareTarget(arch: string = process.arch, minimumSystemVersion = "12.0"): string {
  const cpu = arch === "x64" || arch === "x86_64" ? "x86_64" : "arm64"
  return `${cpu}-apple-macos${minimumSystemVersion}`
}

export function macShareInfoPlist(version: string): string {
  const xml = version.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleDisplayName</key><string>DeskFleet</string>
  <key>CFBundleExecutable</key><string>DeskFleetShare</string>
  <key>CFBundleIdentifier</key><string>${extensionBundleId}</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>DeskFleet Share</string>
  <key>CFBundlePackageType</key><string>XPC!</string>
  <key>CFBundleShortVersionString</key><string>${xml}</string>
  <key>CFBundleVersion</key><string>${xml}</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSPrincipalClass</key><string>NSObject</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionAttributes</key>
    <dict>
      <key>NSExtensionActivationRule</key>
      <dict>
        <key>NSExtensionActivationRule</key><string>TRUEPREDICATE</string>
        <key>NSExtensionActivationSupportsAttachmentsWithMaxCount</key><integer>20</integer>
        <key>NSExtensionActivationSupportsFileWithMaxCount</key><integer>20</integer>
        <key>NSExtensionActivationSupportsImageWithMaxCount</key><integer>20</integer>
        <key>NSExtensionActivationSupportsMovieWithMaxCount</key><integer>10</integer>
      </dict>
    </dict>
    <key>NSExtensionPointIdentifier</key><string>com.apple.share-services</string>
    <key>NSExtensionPrincipalClass</key><string>ShareViewController</string>
  </dict>
</dict>
</plist>
`
}

export function stageMacShareExtension(options: {
  desktopDirectory?: string
  arch?: string
  platform?: NodeJS.Platform
} = {}): string | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined
  const desktop = options.desktopDirectory ?? resolve(import.meta.dirname, "..")
  const outputRoot = join(desktop, "out/mac-share")
  const appex = join(outputRoot, "DeskFleetShare.appex")
  const executable = join(appex, "Contents/MacOS/DeskFleetShare")
  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(join(appex, "Contents/MacOS"), { recursive: true })
  const sdk = execFileSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" }).trim()
  execFileSync("swiftc", [
    "-O",
    "-module-name", "DeskFleetShare",
    "-target", macShareTarget(options.arch),
    "-sdk", sdk,
    "-framework", "Cocoa",
    "-framework", "UniformTypeIdentifiers",
    "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain",
    join(desktop, "native/macos-share/ShareViewController.swift"),
    "-o", executable,
  ], { stdio: "inherit" })
  chmodSync(executable, 0o755)
  const packageJson = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")) as { version?: unknown }
  writeFileSync(join(appex, "Contents/Info.plist"), macShareInfoPlist(typeof packageJson.version === "string" ? packageJson.version : "0.0.0"))
  return appex
}

if (import.meta.main) {
  const appex = stageMacShareExtension()
  if (appex) console.log(`Staged ${appex}`)
}
