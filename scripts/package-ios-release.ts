import { execFileSync, spawn } from "node:child_process"
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { readReleaseVersions } from "./release-version.ts"

export interface IosRelease {
  bundleId: "ai.yetanother.deskfleet"
  version: string
  buildNumber: string
  ipa: "App.ipa"
}

interface IosSigning {
  teamId: string
  identity: string
  appProfile: string
  broadcastProfile: string
  shareProfile: string
  p12Path?: string
  p12Password: string
  appProfilePath?: string
  broadcastProfilePath?: string
  shareProfilePath?: string
}

export function useAppleCross(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  return env.DESKFLEET_APPLE_CROSS === "1" || (env.DESKFLEET_APPLE_CROSS !== "0" && platform !== "darwin")
}

export function iosRelease(version: string, env: NodeJS.ProcessEnv): IosRelease {
  const core = version.split("-", 1)[0]!
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(core)) throw new Error("iOS marketing version must be MAJOR.MINOR.PATCH")
  let buildNumber = env.IOS_BUILD_NUMBER?.trim()
  if (!buildNumber) {
    if (env.GITHUB_RUN_NUMBER || env.GITHUB_RUN_ATTEMPT) {
      if (!/^[1-9]\d*$/u.test(env.GITHUB_RUN_NUMBER ?? "") || !/^[1-9]\d*$/u.test(env.GITHUB_RUN_ATTEMPT ?? "")) {
        throw new Error("GITHUB_RUN_NUMBER and GITHUB_RUN_ATTEMPT must both be positive integers")
      }
      buildNumber = `${env.GITHUB_RUN_NUMBER}.${env.GITHUB_RUN_ATTEMPT}`
    } else {
      buildNumber = "1"
    }
  }
  if (!/^[1-9]\d*(?:\.(?:0|[1-9]\d*)){0,2}$/u.test(buildNumber)) {
    throw new Error("IOS_BUILD_NUMBER must contain one to three non-negative integers, beginning with a positive integer")
  }
  return { bundleId: "ai.yetanother.deskfleet", version: core, buildNumber, ipa: "App.ipa" }
}

function signingConfiguration(env: NodeJS.ProcessEnv, appleCross: boolean): IosSigning {
  const required = (name: string): string => {
    const value = env[name]?.trim()
    if (!value) throw new Error(`Missing prepared iOS signing setting: ${name}`)
    return value
  }
  const base: IosSigning = {
    teamId: required("APPLE_TEAM_ID"),
    identity: required("DESKFLEET_IOS_SIGNING_IDENTITY"),
    appProfile: required("DESKFLEET_IOS_APP_PROFILE_UUID"),
    broadcastProfile: required("DESKFLEET_IOS_BROADCAST_PROFILE_UUID"),
    shareProfile: required("DESKFLEET_IOS_SHARE_PROFILE_UUID"),
    p12Password: env.IOS_DIST_CERT_PASSWORD ?? "",
  }
  if (!appleCross) return base
  const p12Path = env.DESKFLEET_IOS_SIGNING_P12_PATH?.trim() || env.IOS_DIST_CERT_P12_PATH?.trim()
  if (!p12Path) throw new Error("Missing prepared iOS signing setting: DESKFLEET_IOS_SIGNING_P12_PATH")
  return {
    ...base,
    p12Path,
    appProfilePath: required("DESKFLEET_IOS_APP_PROFILE_PATH"),
    broadcastProfilePath: required("DESKFLEET_IOS_BROADCAST_PROFILE_PATH"),
    shareProfilePath: required("DESKFLEET_IOS_SHARE_PROFILE_PATH"),
  }
}

function exportOptions(signing: IosSigning): string {
  const xml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>signingStyle</key><string>manual</string>
  <key>teamID</key><string>${xml(signing.teamId)}</string>
  <key>signingCertificate</key><string>${xml(signing.identity)}</string>
  <key>provisioningProfiles</key><dict>
    <key>ai.yetanother.deskfleet</key><string>${xml(signing.appProfile)}</string>
    <key>ai.yetanother.deskfleet.BroadcastUpload</key><string>${xml(signing.broadcastProfile)}</string>
    <key>ai.yetanother.deskfleet.ShareExtension</key><string>${xml(signing.shareProfile)}</string>
  </dict>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>uploadSymbols</key><true/>
</dict></plist>\n`
}

export async function runLoggedCommand(command: string, args: string[], cwd: string, logPath: string): Promise<void> {
  const log = openSync(logPath, existsSync(logPath) ? "a" : "w")
  try {
    await new Promise<void>((resolvePromise, reject) => {
      const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
      child.stdout.on("data", (chunk: Buffer) => { writeSync(log, chunk); process.stdout.write(chunk) })
      child.stderr.on("data", (chunk: Buffer) => { writeSync(log, chunk); process.stderr.write(chunk) })
      child.once("error", reject)
      child.once("close", (code, signal) => {
        if (code === 0) resolvePromise()
        else reject(new Error(`${command} ${args.includes("-exportArchive") ? "export" : "archive"} failed (${signal ?? code}); see ${logPath}`))
      })
    })
  } finally {
    closeSync(log)
  }
}

function applyIosPostBuildPhases(iosAppDir: string, appBundle: string, appId: string): void {
  const firebase = join(iosAppDir, "App/GoogleService-Info.plist")
  if (existsSync(firebase)) copyFileSync(firebase, join(appBundle, "GoogleService-Info.plist"))
  const capConfig = join(appBundle, "capacitor.config.json")
  if (existsSync(capConfig)) {
    const parsed = JSON.parse(readFileSync(capConfig, "utf8"))
    parsed.plugins = { ...parsed.plugins, CapacitorShareTarget: { ...parsed.plugins?.CapacitorShareTarget, appGroupId: `group.${appId}` } }
    writeFileSync(capConfig, `${JSON.stringify(parsed, null, "\t")}\n`)
  }
}

function alignEntitlements(rawEntPath: string, profilePath: string, appId: string, outEntPath: string): void {
  execFileSync("python3", ["-c", `
import plistlib, re, sys
raw_ent, prof_path, app_id, out_path = sys.argv[1:5]
data = open(prof_path, "rb").read()
s, e = data.find(b"<?xml"), data.find(b"</plist>")
prof = plistlib.loads(data[s:e + 8])
pent = prof["Entitlements"]
team = prof["TeamIdentifier"][0]
ent = plistlib.loads(open(raw_ent, "rb").read().replace(b"$(DESKFLEET_IOS_APP_ID)", app_id.encode()))
out = {k: (pent[k] if k == "aps-environment" else v) for k, v in ent.items() if k in pent}
out["application-identifier"] = pent["application-identifier"]
out["com.apple.developer.team-identifier"] = team
if "get-task-allow" in pent: out["get-task-allow"] = bool(pent["get-task-allow"])
open(out_path, "wb").write(plistlib.dumps(out, sort_keys=True))
`, rawEntPath, profilePath, appId, outEntPath], { stdio: ["ignore", "pipe", "pipe"] })
}

async function withResolvedBridgePackage<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const manifestPath = join(repoRoot, "packages/capacitor-bridge/Package.swift")
  if (!existsSync(manifestPath)) return await fn()
  const symlinkDir = join(repoRoot, "apps/web/node_modules/@deskfleet/capacitor-bridge")
  const original = readFileSync(manifestPath, "utf8")
  const patched = original.replace(/(\.package\(\s*name:\s*"capacitor-ios",\s*path:\s*")([^"]+)("\s*\))/u, (full, pre, rel, post) => {
    if (existsSync(resolve(dirname(manifestPath), rel))) return full
    const target = [resolve(symlinkDir, rel), join(repoRoot, "apps/web/node_modules/@capacitor/ios")].find(existsSync)
    return target ? `${pre}${target.replaceAll("\\", "/")}${post}` : full
  })
  if (patched === original) return await fn()
  writeFileSync(manifestPath, patched)
  try {
    return await fn()
  } finally {
    writeFileSync(manifestPath, original)
  }
}

export async function verifyIosDebugBuild(repoRoot: string, env: NodeJS.ProcessEnv = process.env, run: typeof runLoggedCommand = runLoggedCommand): Promise<void> {
  const iosAppDir = join(repoRoot, "apps/web/ios/App")
  const tempDir = mkdtempSync(join(tmpdir(), "deskfleet-ios-debug-"))
  const log = join(tempDir, "debug.log")
  try {
    if (!useAppleCross(env)) {
      await run("xcodebuild", ["-project", "App.xcodeproj", "-scheme", "App", "-destination", "generic/platform=iOS Simulator", "-configuration", "Debug", "ARCHS=arm64", "ONLY_ACTIVE_ARCH=NO", "CODE_SIGNING_ALLOWED=NO", "build"], iosAppDir, log)
      return
    }
    const outDir = join(tempDir, "out")
    const appBundle = join(outDir, "App.app")
    await withResolvedBridgePackage(repoRoot, () => run("apple-cross", ["build-xcodeproj", "--project-path", "App.xcodeproj", "--scheme", "App", "--configuration", "Debug", "--platform", "ios", "--arch", "arm64", "--codesign-identity", "adhoc", "--output-dir", outDir, "--check-linkage"], iosAppDir, log))
    applyIosPostBuildPhases(iosAppDir, appBundle, "ai.yetanother.deskfleet.debug")
    await run("rcodesign", ["sign", appBundle], iosAppDir, log)
    await run("apple-cross", ["verify", appBundle, "--arches", "arm64", "--require-signed", "--check-linkage", "--check-nested"], iosAppDir, log)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

export async function packageIosRelease(
  repoRoot: string,
  signed: boolean,
  env: NodeJS.ProcessEnv = process.env,
  run: typeof runLoggedCommand = runLoggedCommand,
): Promise<void> {
  const appleCross = useAppleCross(env)
  const release = iosRelease(env.IOS_VERSION_NAME?.trim() || readReleaseVersions(repoRoot).root, env)
  const signing = signed ? signingConfiguration(env, appleCross) : undefined
  const iosAppDir = join(repoRoot, "apps/web/ios/App")
  const archivePath = join(iosAppDir, "App.xcarchive")
  const exportDir = join(iosAppDir, "output")
  const exportOptionsPath = join(iosAppDir, "ExportOptions.plist")
  const diagnosticsDir = join(iosAppDir, "diagnostics")
  for (const directory of [archivePath, exportDir, diagnosticsDir]) rmSync(directory, { recursive: true, force: true })
  mkdirSync(diagnosticsDir, { recursive: true })

  if (appleCross) {
    const archiveLog = join(diagnosticsDir, "archive.log")
    const stageDir = join(archivePath, "Products/Applications")
    const appBundle = join(stageDir, "App.app")
    mkdirSync(stageDir, { recursive: true })
    await withResolvedBridgePackage(repoRoot, () => run("apple-cross", ["build-xcodeproj", "--project-path", "App.xcodeproj", "--scheme", "App", "--configuration", "Release", "--platform", "ios", "--arch", "arm64", "--short-version", release.version, "--version", release.buildNumber, "--codesign-identity", "adhoc", "--output-dir", stageDir, "--check-linkage"], iosAppDir, archiveLog))
    rmSync(join(stageDir, release.ipa), { force: true })
    applyIosPostBuildPhases(iosAppDir, appBundle, release.bundleId)
    if (!signing) {
      await run("rcodesign", ["sign", appBundle], iosAppDir, archiveLog)
      await run("apple-cross", ["verify", appBundle, "--arches", "arm64", "--require-signed", "--check-linkage", "--check-nested"], iosAppDir, archiveLog)
      return
    }
    const exportLog = join(diagnosticsDir, "export.log")
    const secrets = mkdtempSync(join(tmpdir(), "deskfleet-ios-export-"))
    try {
      const broadcastAppex = join(appBundle, "PlugIns/BroadcastUpload.appex")
      const shareAppex = join(appBundle, "PlugIns/ShareExtension.appex")
      copyFileSync(signing.appProfilePath!, join(appBundle, "embedded.mobileprovision"))
      copyFileSync(signing.broadcastProfilePath!, join(broadcastAppex, "embedded.mobileprovision"))
      copyFileSync(signing.shareProfilePath!, join(shareAppex, "embedded.mobileprovision"))
      const [appEnt, bcastEnt, shareEnt, passFile] = ["app.ent", "bcast.ent", "share.ent", "p12.pass"].map(name => join(secrets, name)) as [string, string, string, string]
      alignEntitlements(join(iosAppDir, "App/App.entitlements"), signing.appProfilePath!, release.bundleId, appEnt)
      alignEntitlements(join(iosAppDir, "BroadcastUpload/BroadcastUpload.entitlements"), signing.broadcastProfilePath!, release.bundleId, bcastEnt)
      alignEntitlements(join(iosAppDir, "ShareExtension/ShareExtension.entitlements"), signing.shareProfilePath!, release.bundleId, shareEnt)
      writeFileSync(passFile, signing.p12Password, { mode: 0o600 })
      const fwDir = join(appBundle, "Frameworks")
      if (existsSync(fwDir)) {
        for (const entry of readdirSync(fwDir).sort()) {
          if (entry.endsWith(".framework") || entry.endsWith(".dylib")) {
            await run("rcodesign", ["sign", "--p12-file", signing.p12Path!, "--p12-password-file", passFile, join(fwDir, entry)], iosAppDir, exportLog)
          }
        }
      }
      await run("rcodesign", ["sign", "--p12-file", signing.p12Path!, "--p12-password-file", passFile, "--entitlements-xml-file", `PlugIns/BroadcastUpload.appex:${bcastEnt}`, "--entitlements-xml-file", `PlugIns/ShareExtension.appex:${shareEnt}`, "--entitlements-xml-file", appEnt, appBundle], iosAppDir, exportLog)
      for (const [bundle, ent, checkLinkage] of [[broadcastAppex, bcastEnt, false], [shareAppex, shareEnt, false], [appBundle, appEnt, true]] as const) {
        await run("apple-cross", ["verify", bundle, "--arches", "arm64", "--require-signed", checkLinkage ? "--check-linkage" : "--no-check-linkage", "--check-nested", "--entitlements-path", ent], iosAppDir, exportLog)
      }
      mkdirSync(join(secrets, "ipa/Payload"), { recursive: true })
      mkdirSync(exportDir, { recursive: true })
      const ipaPath = join(exportDir, release.ipa)
      await run("cp", ["-a", appBundle, join(secrets, "ipa/Payload/App.app")], iosAppDir, exportLog)
      await run("zip", ["-qry", ipaPath, "Payload"], join(secrets, "ipa"), exportLog)
      if (!existsSync(ipaPath)) throw new Error(`iOS export did not produce ${release.ipa}`)
      writeFileSync(join(exportDir, "release.json"), `${JSON.stringify(release, null, 2)}\n`)
      rmSync(archivePath, { recursive: true, force: true })
    } finally {
      rmSync(secrets, { recursive: true, force: true })
    }
    return
  }

  await run("xcodebuild", [
    "-project", "App.xcodeproj", "-scheme", "App", "-destination", "generic/platform=iOS", "-configuration", "Release",
    "-archivePath", archivePath, "-resultBundlePath", join(diagnosticsDir, "archive.xcresult"),
    `MARKETING_VERSION=${release.version}`, `CURRENT_PROJECT_VERSION=${release.buildNumber}`,
    ...(signing
      ? [`DEVELOPMENT_TEAM=${signing.teamId}`, `DESKFLEET_IOS_SIGNING_IDENTITY=${signing.identity}`, `DESKFLEET_IOS_APP_PROFILE_UUID=${signing.appProfile}`, `DESKFLEET_IOS_BROADCAST_PROFILE_UUID=${signing.broadcastProfile}`, `DESKFLEET_IOS_SHARE_PROFILE_UUID=${signing.shareProfile}`]
      : ["CODE_SIGNING_ALLOWED=NO"]),
    "archive",
  ], iosAppDir, join(diagnosticsDir, "archive.log"))
  if (!signing) return
  mkdirSync(exportDir, { recursive: true })
  writeFileSync(exportOptionsPath, exportOptions(signing))
  try {
    await run("xcodebuild", ["-exportArchive", "-archivePath", archivePath, "-exportOptionsPlist", exportOptionsPath, "-exportPath", exportDir], iosAppDir, join(diagnosticsDir, "export.log"))
    if (!existsSync(join(exportDir, release.ipa))) throw new Error(`iOS export did not produce ${release.ipa}`)
    writeFileSync(join(exportDir, "release.json"), `${JSON.stringify(release, null, 2)}\n`)
    rmSync(archivePath, { recursive: true, force: true })
  } finally {
    rmSync(exportOptionsPath, { force: true })
  }
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, "..")
  if (process.argv.includes("--verify-debug")) await verifyIosDebugBuild(repoRoot)
  else await packageIosRelease(repoRoot, process.argv.includes("--signed") || process.env.DESKFLEET_IOS_SIGNED === "1")
}
