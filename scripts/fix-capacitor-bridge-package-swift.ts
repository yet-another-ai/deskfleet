#!/usr/bin/env node
/**
 * Cap 9 sync rewrites plugin Package.swift deps using the pnpm symlink path under
 * apps/web/node_modules/@deskfleet/capacitor-bridge. SwiftPM then resolves that
 * Package.swift from the real packages/capacitor-bridge directory, so the symlink-
 * relative `../../@capacitor/ios` path breaks. Rewrite to a path that is valid from
 * the real package directory after every sync.
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const bridgeDir = existsSync(join(scriptDir, "../packages/capacitor-bridge/Package.swift"))
  ? join(scriptDir, "../packages/capacitor-bridge")
  : process.cwd()
const packageSwift = join(bridgeDir, "Package.swift")
const webRoot = process.env.CAPACITOR_ROOT_DIR ?? join(bridgeDir, "../../apps/web")
const iosEntry = join(webRoot, "node_modules/@capacitor/ios")

if (!existsSync(iosEntry) || !existsSync(packageSwift)) {
  console.warn("fix-capacitor-bridge-package-swift: skipped (missing Package.swift or @capacitor/ios)")
  process.exit(0)
}

// Keep the apps/web node_modules entry (stable across Cap patch bumps); resolve only the
// bridge directory so the relative path is from the real packages/capacitor-bridge root.
const bridgeRoot = realpathSync(bridgeDir)
const rel = relative(bridgeRoot, iosEntry).split("\\").join("/")
const nextDep = `.package(name: "capacitor-ios", path: "${rel}")`
const current = readFileSync(packageSwift, "utf8")
const rewritten = current
  .replace(/\.package\(\s*name:\s*"capacitor-ios"\s*,\s*path:\s*"[^"]+"\s*\)/, nextDep)
  .replace(/\.package\(\s*url:\s*"https:\/\/github\.com\/ionic-team\/capacitor-swift-pm\.git"[^)]*\)/, nextDep)

if (rewritten === current && !current.includes(nextDep)) {
  console.warn(`fix-capacitor-bridge-package-swift: no capacitor dependency matched in ${packageSwift}`)
  process.exit(0)
}

if (rewritten !== current) {
  writeFileSync(packageSwift, rewritten)
  console.log(`Fixed DeskfleetCapacitorBridge Package.swift → ${rel}`)
}
