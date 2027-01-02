import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { desktopArch, macCross } from "../build/target.ts"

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
  crossMac?: boolean
} = {}): string | undefined {
  const hostPlatform = options.platform ?? process.platform
  if (hostPlatform !== "darwin" && !options.crossMac) return undefined
  const desktop = options.desktopDirectory ?? resolve(import.meta.dirname, "..")
  const outputRoot = join(desktop, "out/mac-share")
  const appex = join(outputRoot, "DeskFleetShare.appex")
  const executable = join(appex, "Contents/MacOS/DeskFleetShare")
  rmSync(outputRoot, { recursive: true, force: true })
  mkdirSync(join(appex, "Contents/MacOS"), { recursive: true })
  const sdk = execFileSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], { encoding: "utf8" }).trim()
  const swiftCompiler = hostPlatform === "darwin"
    ? "swiftc"
    : options.arch === "x64" || options.arch === "x86_64"
      ? "macos-x64-swiftc"
      : "macos-arm64-swiftc"
  execFileSync(swiftCompiler, [
    "-O",
    "-module-name", "DeskFleetShare",
    "-target", macShareTarget(options.arch),
    "-runtime-compatibility-version", "none",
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

export type MacShareCommandRunner = (
  file: string,
  args: readonly string[],
  options?: { encoding?: BufferEncoding; stdio?: "pipe" | "ignore" },
) => string | Buffer

export function parseKeychainList(output: string): string[] {
  return output
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => (line.startsWith("\"") && line.endsWith("\"") ? line.slice(1, -1) : line))
}

const defaultCommandRunner: MacShareCommandRunner = (file, args, options) => {
  if (options?.encoding) return execFileSync(file, args, { encoding: options.encoding })
  return execFileSync(file, args, { stdio: options?.stdio ?? "pipe" })
}

/**
 * Electron Builder's signer ignores Contents/PlugIns (`MacTargetHelper.js`), so
 * sign our sandboxed Share Extension explicitly before the main app is sealed.
 */
export function signMacShareExtension(
  appPath: string,
  env: NodeJS.ProcessEnv = process.env,
  runCommand: MacShareCommandRunner = defaultCommandRunner,
  hostPlatform: NodeJS.Platform = process.platform,
): void {
  const appex = join(appPath, "Contents/PlugIns/DeskFleetShare.appex")
  if (!existsSync(appex)) return
  const entitlements = join(import.meta.dirname, "../native/macos-share/ShareExtension.entitlements")
  const link = env.CSC_LINK?.trim()

  if (hostPlatform !== "darwin") {
    if (!link) {
      runCommand("rcodesign", [
        "sign", "--code-signature-flags", "runtime", "--entitlements-xml-file", entitlements, appex,
      ], { stdio: "pipe" })
      return
    }
    const temporary = realpathSync(mkdtempSync(join(tmpdir(), "deskfleet-mac-share-sign-")))
    try {
      const certificate = cscLinkToFile(link, temporary)
      const passwordFile = join(temporary, "certificate.pass")
      writeFileSync(passwordFile, env.CSC_KEY_PASSWORD ?? "", { mode: 0o600 })
      runCommand("rcodesign", [
        "sign",
        "--p12-file", certificate,
        "--p12-password-file", passwordFile,
        "--code-signature-flags", "runtime",
        "--entitlements-xml-file", entitlements,
        appex,
      ], { stdio: "pipe" })
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
    return
  }

  if (!link) {
    runCommand("codesign", ["--force", "--sign", "-", "--options", "runtime", "--entitlements", entitlements, appex], { stdio: "pipe" })
    return
  }
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "deskfleet-mac-share-sign-")))
  const keychain = join(temporary, "signing.keychain-db")
  const password = randomBytes(32).toString("base64")
  try {
    const certificate = cscLinkToFile(link, temporary)
    const previousKeychains = parseKeychainList(
      String(runCommand("security", ["list-keychains", "-d", "user"], { encoding: "utf8" })),
    )
    runCommand("security", ["create-keychain", "-p", password, keychain], { stdio: "pipe" })
    let searchListUpdated = false
    try {
      runCommand("security", ["set-keychain-settings", "-lut", "21600", keychain], { stdio: "pipe" })
      runCommand("security", ["unlock-keychain", "-p", password, keychain], { stdio: "pipe" })
      // `codesign --keychain` on macOS 26 fails with `no identity found` unless the temporary
      // keychain is also on the user's keychain search list (matching electron-builder's macCodeSign).
      const searchList = previousKeychains.includes(keychain) ? previousKeychains : [keychain, ...previousKeychains]
      runCommand("security", ["list-keychains", "-d", "user", "-s", ...searchList], { stdio: "pipe" })
      searchListUpdated = true
      runCommand("security", [
        "import", certificate, "-P", env.CSC_KEY_PASSWORD ?? "", "-f", "pkcs12",
        "-k", keychain, "-T", "/usr/bin/codesign", "-T", "/usr/bin/security",
      ], { stdio: "pipe" })
      runCommand("security", [
        "set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", password, keychain,
      ], { stdio: "pipe" })
      const identities = String(runCommand("security", ["find-identity", "-v", "-p", "codesigning", keychain], { encoding: "utf8" }))
      const identity = identities.match(/\b([0-9A-F]{40})\s+"/u)?.[1]
      if (!identity) throw new Error("Could not find an imported codesigning identity for the macOS Share Extension")
      runCommand("codesign", [
        "--force", "--timestamp", "--options", "runtime", "--entitlements", entitlements,
        "--keychain", keychain, "--sign", identity, appex,
      ], { stdio: "pipe" })
    } finally {
      if (searchListUpdated && previousKeychains.length > 0) {
        try { runCommand("security", ["list-keychains", "-d", "user", "-s", ...previousKeychains], { stdio: "ignore" }) } catch { /* Best-effort cleanup */ }
      }
      try { runCommand("security", ["delete-keychain", keychain], { stdio: "ignore" }) } catch { /* Best-effort cleanup */ }
    }
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const appex = stageMacShareExtension({ arch: desktopArch, crossMac: macCross })
  if (appex) console.log(`Staged ${appex}`)
}
