import { execFileSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, closeSync, readSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { stringify } from "yaml"
import { verifyMacosDesktopContents } from "./verify-macos-x64.ts"

const MH_MAGIC_64 = 0xfeedfacf
const FAT_MAGIC = 0xcafebabe
const LC_RPATH = 0x8000001c

function isAllowedBundleRpath(rpath: string): boolean {
  return rpath.replace(/\/+$/u, "") === "/usr/lib/swift"
    || rpath === "@executable_path" || rpath.startsWith("@executable_path/")
    || rpath === "@loader_path" || rpath.startsWith("@loader_path/")
}

export function scrubMachORpaths(binary: Buffer): Buffer | null {
  let changed = false
  const buf = Buffer.from(binary)
  const slices: { offset: number; size: number }[] = []
  if (buf.length >= 8 && buf.readUInt32BE(0) === FAT_MAGIC) {
    const count = buf.readUInt32BE(4)
    for (let i = 0; i < count && 8 + (i + 1) * 20 <= buf.length; i++) {
      slices.push({ offset: buf.readUInt32BE(8 + i * 20 + 8), size: buf.readUInt32BE(8 + i * 20 + 12) })
    }
  } else if (buf.length >= 32 && buf.readUInt32LE(0) === MH_MAGIC_64) {
    slices.push({ offset: 0, size: buf.length })
  }
  for (const { offset, size } of slices) {
    if (size < 32 || offset + size > buf.length || buf.readUInt32LE(offset) !== MH_MAGIC_64) continue
    let ncmds = buf.readUInt32LE(offset + 16)
    let sizeofcmds = buf.readUInt32LE(offset + 20)
    if (32 + sizeofcmds > size) continue
    let cursor = offset + 32
    for (let i = 0; i < ncmds; i++) {
      const cmd = buf.readUInt32LE(cursor)
      const cmdsize = buf.readUInt32LE(cursor + 4)
      if (cmdsize < 8 || cursor + cmdsize > offset + 32 + sizeofcmds) break
      if (cmd === LC_RPATH && cmdsize >= 12) {
        const strOff = buf.readUInt32LE(cursor + 8)
        if (strOff >= 12 && strOff < cmdsize) {
          const raw = buf.subarray(cursor + strOff, cursor + cmdsize)
          const nul = raw.indexOf(0)
          const rpath = (nul >= 0 ? raw.subarray(0, nul) : raw).toString("utf8")
          if (!isAllowedBundleRpath(rpath)) {
            const cmdsEnd = offset + 32 + sizeofcmds
            buf.copy(buf, cursor, cursor + cmdsize, cmdsEnd)
            buf.fill(0, cmdsEnd - cmdsize, cmdsEnd)
            ncmds -= 1
            sizeofcmds -= cmdsize
            buf.writeUInt32LE(ncmds, offset + 16)
            buf.writeUInt32LE(sizeofcmds, offset + 20)
            changed = true
            i -= 1
            continue
          }
        }
      }
      cursor += cmdsize
    }
  }
  return changed ? buf : null
}

function scrubDirectoryMachORpaths(root: string): void {
  if (!existsSync(root)) return
  const head = Buffer.alloc(4)
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) visit(full)
      else if (stat.isFile() && stat.size >= 32) {
        const fd = openSync(full, "r")
        let bytes = 0
        try { bytes = readSync(fd, head, 0, 4, 0) } finally { closeSync(fd) }
        if (bytes === 4 && (head.readUInt32LE(0) === MH_MAGIC_64 || head.readUInt32BE(0) === FAT_MAGIC)) {
          const scrubbed = scrubMachORpaths(readFileSync(full))
          if (scrubbed) writeFileSync(full, scrubbed)
        }
      }
    }
  }
  visit(root)
}

export type MacDesktopPlatform = "macos-arm64" | "macos-x64"

export interface BlockMapResult {
  size: number
  sha512: string
  blockMapSize: number
}

export interface PackageMacosDependencies {
  run: (file: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => void
  buildBlockMap: (artifactPath: string, blockMapPath: string) => Promise<BlockMapResult>
  nowIso: () => string
}

async function defaultBuildBlockMap(artifactPath: string, blockMapPath: string): Promise<BlockMapResult> {
  const desktopRequire = createRequire(new URL("../apps/desktop/package.json", import.meta.url))
  const ablEntry = createRequire(desktopRequire.resolve("electron-builder")).resolve("app-builder-lib")
  const { buildBlockMap } = createRequire(ablEntry)(join(dirname(ablEntry), "targets/blockmap/blockmap.js")) as {
    buildBlockMap: (file: string, compression: "gzip", output: string) => Promise<{ size: number; sha512: string }>
  }
  const info = await buildBlockMap(artifactPath, "gzip", blockMapPath)
  return { size: info.size, sha512: info.sha512, blockMapSize: statSync(blockMapPath).size }
}

function resolveUnpackedMacApp(releaseDir: string, arch: "arm64" | "x64"): string {
  for (const dir of [`mac-${arch}`, "mac"]) {
    for (const name of ["deskfleet.app", "DeskFleet.app"]) {
      const candidate = join(releaseDir, dir, name)
      if (existsSync(join(candidate, "Contents/Info.plist"))) return candidate
    }
  }
  throw new Error(`Could not locate unpacked macOS .app bundle under ${releaseDir}`)
}

export async function packageMacosDesktop(
  repoRoot: string,
  platform: MacDesktopPlatform,
  productionRelease: boolean,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<PackageMacosDependencies> = {},
): Promise<void> {
  const arch = platform === "macos-x64" ? "x64" : "arm64"
  const machoArch = arch === "x64" ? "x86_64" : "arm64"
  const run = overrides.run ?? ((file, args, opts) => execFileSync(file, args, { cwd: opts?.cwd, env: opts?.env ?? process.env, stdio: "inherit" }))
  const buildBlockMap = overrides.buildBlockMap ?? defaultBuildBlockMap
  const nowIso = overrides.nowIso ?? (() => new Date().toISOString())

  if (productionRelease) {
    for (const secret of ["MAC_CSC_LINK", "MAC_CSC_KEY_PASSWORD", "APPLE_API_KEY_P8", "APPLE_API_KEY_ID", "APPLE_API_ISSUER"]) {
      if (!env[secret]?.trim()) throw new Error(`Missing required release secret: ${secret}`)
    }
  }

  const desktopDir = join(repoRoot, "apps/desktop")
  const releaseDir = join(desktopDir, "release")
  const entitlements = join(desktopDir, "build/entitlements.mac.plist")
  const shareEntitlements = join(desktopDir, "native/macos-share/ShareExtension.entitlements")
  const { version } = JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")) as { version: string }

  rmSync(releaseDir, { recursive: true, force: true })
  mkdirSync(releaseDir, { recursive: true })

  run("pnpm", ["--filter", "@deskfleet/desktop", "run", "package:dir", "--mac", `--${arch}`, "-c.electronFuses.resetAdHocDarwinSignature=false", "-c.mac.identity=null"], {
    cwd: repoRoot,
    env: {
      ...env,
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
      DESKFLEET_BUILD_PLATFORM: platform,
      DESKFLEET_NATIVE_PREBUILT: env.DESKFLEET_NATIVE_PREBUILT ?? "1",
      ...(productionRelease ? { CSC_LINK: env.MAC_CSC_LINK!.trim(), CSC_KEY_PASSWORD: env.MAC_CSC_KEY_PASSWORD! } : {}),
    },
  })
  const unpackedApp = resolveUnpackedMacApp(releaseDir, arch)
  scrubDirectoryMachORpaths(join(unpackedApp, "Contents/Resources/dsh"))
  const frameworksDir = join(unpackedApp, "Contents/Frameworks")
  const helpers = existsSync(frameworksDir) ? readdirSync(frameworksDir).filter(n => n.endsWith(".app")).sort().map(n => join(frameworksDir, n)) : []
  for (const helper of [...helpers, join(unpackedApp, "Contents/MacOS/auv"), join(unpackedApp, "Contents/Resources/native/deskfleet-native-ui")]) {
    if (existsSync(helper)) run("rcodesign", ["sign", "--code-signature-flags", "runtime", "--entitlements-xml-file", entitlements, helper], { cwd: desktopDir, env })
  }

  const workDir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), `deskfleet-macos-${arch}-`))
  try {
    const appBundleName = basename(unpackedApp)
    const appName = basename(unpackedApp, ".app")
    const signedDir = join(workDir, "signed")
    mkdirSync(signedDir, { recursive: true })
    const dmgName = `deskfleet-${version}-mac-${arch}.dmg`
    const zipName = `deskfleet-${version}-mac-${arch}.zip`
    const dmgPath = join(releaseDir, dmgName)
    const zipPath = join(releaseDir, zipName)

    run("apple-cross", [
      "package", "--app-name", appName, "--bundle-id", "io.github.yet-another-ai.deskfleet",
      "--version", version, "--short-version", version, "--min-macos-version", "12.0",
      "--app-bundle", unpackedApp, "--no-strip-symbols", "--entitlements-path", entitlements,
      "--output-dir", signedDir, "--dmg-out", dmgPath,
      ...(productionRelease ? ["--codesign-identity", "Developer ID Application", "--notarize"] : []),
    ], {
      cwd: desktopDir,
      env: productionRelease
        ? {
            ...env,
            APPSTORE_CERTIFICATES_FILE_BASE64: env.MAC_CSC_LINK!.trim(),
            APPSTORE_CERTIFICATES_PASSWORD: env.MAC_CSC_KEY_PASSWORD!,
            APPSTORE_API_KEY_ID: env.APPLE_API_KEY_ID!.trim(),
            APPSTORE_ISSUER_ID: env.APPLE_API_ISSUER!.trim(),
            APPSTORE_API_PRIVATE_KEY: env.APPLE_API_KEY_P8!.trim(),
          }
        : env,
    })

    const signedApp = join(signedDir, appBundleName)
    if (productionRelease) run("rcodesign", ["staple", signedApp], { cwd: desktopDir, env })

    verifyMacosDesktopContents(join(signedApp, "Contents"), machoArch, overrides.run
      ? cmd => { run(cmd[0], cmd.slice(1), { cwd: desktopDir, env }); return machoArch }
      : undefined)
    for (const [bundle, ent] of [
      [join(signedApp, "Contents/Frameworks/DeskFleet Helper (Renderer).app"), entitlements],
      [join(signedApp, "Contents/PlugIns/DeskFleetShare.appex"), shareEntitlements],
    ] as const) {
      if (existsSync(bundle)) run("apple-cross", ["verify", bundle, "--arches", machoArch, "--require-signed", "--no-check-linkage", "--entitlements-path", ent], { cwd: desktopDir, env })
    }

    run("zip", ["-qry", "--symlinks", zipPath, appBundleName], { cwd: signedDir, env })
    const zipInfo = await buildBlockMap(zipPath, `${zipPath}.blockmap`)
    const dmgInfo = await buildBlockMap(dmgPath, `${dmgPath}.blockmap`)
    writeFileSync(join(releaseDir, "latest-mac.yml"), stringify({
      version,
      files: [
        { url: zipName, sha512: zipInfo.sha512, size: zipInfo.size, blockMapSize: zipInfo.blockMapSize },
        { url: dmgName, sha512: dmgInfo.sha512, size: dmgInfo.size, blockMapSize: dmgInfo.blockMapSize },
      ],
      path: zipName,
      sha512: zipInfo.sha512,
      releaseDate: nowIso(),
    }))
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const release = args.includes("--release") || process.env.DESKFLEET_MACOS_PRODUCTION_RELEASE === "1"
  const [platform, ...extra] = args.filter(arg => arg !== "--release")
  const selected = platform ?? process.env.DESKFLEET_BUILD_PLATFORM ?? ""
  if (extra.length || (selected !== "macos-arm64" && selected !== "macos-x64")) {
    throw new Error("Usage: node scripts/package-macos-desktop.ts <macos-arm64 | macos-x64> [--release]")
  }
  await packageMacosDesktop(resolve(import.meta.dirname, ".."), selected, release)
}
