import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

export const MAC_SHARE_EXTENSION_BUNDLE_ID = "io.github.yet-another-ai.deskfleet.ShareExtension"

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
  <key>CFBundleIdentifier</key><string>${MAC_SHARE_EXTENSION_BUNDLE_ID}</string>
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

function cscLinkToFile(link: string, directory: string): string {
  if (link.startsWith("file://")) return decodeURIComponent(new URL(link).pathname)
  if (existsSync(link)) return link
  const encoded = link.startsWith("data:") ? link.slice(link.indexOf(",") + 1) : link
  const file = join(directory, "certificate.p12")
  writeFileSync(file, Buffer.from(encoded, "base64"), { mode: 0o600 })
  return file
}

/**
 * Electron Builder's signer ignores Contents/PlugIns (`MacTargetHelper.js`), so
 * sign our sandboxed Share Extension explicitly before the main app is sealed.
 */
export function signMacShareExtension(appPath: string, env: NodeJS.ProcessEnv = process.env): void {
  const appex = join(appPath, "Contents/PlugIns/DeskFleetShare.appex")
  if (!existsSync(appex)) return
  const entitlements = join(import.meta.dirname, "../native/macos-share/ShareExtension.entitlements")
  const link = env.CSC_LINK?.trim()
  if (!link) {
    execFileSync("codesign", ["--force", "--sign", "-", "--options", "runtime", "--entitlements", entitlements, appex], { stdio: "pipe" })
    return
  }
  const temporary = mkdtempSync(join(tmpdir(), "deskfleet-mac-share-sign-"))
  const keychain = join(temporary, "signing.keychain-db")
  const password = "deskfleet-mac-share"
  try {
    const certificate = cscLinkToFile(link, temporary)
    execFileSync("security", ["create-keychain", "-p", password, keychain], { stdio: "pipe" })
    try {
      execFileSync("security", ["set-keychain-settings", "-lut", "21600", keychain], { stdio: "pipe" })
      execFileSync("security", ["unlock-keychain", "-p", password, keychain], { stdio: "pipe" })
      execFileSync("security", ["import", certificate, "-P", env.CSC_KEY_PASSWORD ?? "", "-A", "-t", "cert", "-f", "pkcs12", "-k", keychain], { stdio: "pipe" })
      execFileSync("security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-k", password, keychain], { stdio: "pipe" })
      const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning", keychain], { encoding: "utf8" })
      const identity = identities.match(/\b([0-9A-F]{40})\s+"/u)?.[1]
      if (!identity) throw new Error("Could not find an imported codesigning identity for the macOS Share Extension")
      execFileSync("codesign", [
        "--force", "--timestamp", "--options", "runtime", "--entitlements", entitlements,
        "--keychain", keychain, "--sign", identity, appex,
      ], { stdio: "pipe" })
    } finally {
      try { execFileSync("security", ["delete-keychain", keychain], { stdio: "ignore" }) } catch { /* Best-effort cleanup */ }
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const appex = stageMacShareExtension()
  if (appex) console.log(`Staged ${appex}`)
}
