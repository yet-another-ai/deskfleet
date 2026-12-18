import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function cscLinkToFile(link: string, directory: string): string {
  if (link.startsWith("file://")) return decodeURIComponent(new URL(link).pathname)
  if (existsSync(link)) return link
  const encoded = link.startsWith("data:") ? link.slice(link.indexOf(",") + 1) : link
  const file = join(directory, "certificate.p12")
  writeFileSync(file, Buffer.from(encoded, "base64"), { mode: 0o600 })
  return file
}

/**
 * Electron Builder's signer ignores Contents/PlugIns to preserve historic
 * Electron helpers. Sign our own Share Extension explicitly before the main app
 * bundle is sealed so notarization sees a sandboxed Developer ID nested plug-in.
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
