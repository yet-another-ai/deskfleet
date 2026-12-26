import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

interface CargoPackage {
  name: string
  version: string
  manifest_path: string
}

interface CargoMetadata {
  packages: CargoPackage[]
}

const DESKFLEET_VIEWER_TYPES = `
// DeskFleet native viewer, NSH controls overlay, and TCP port forwarding exports.
export declare function viewerStart(sessionId: string, onEvent: (payload: string) => void): void
export declare function viewerSendCommand(sessionId: string, commandJson: string): void
export declare function viewerSendSequence(sessionId: string, eventsJson: string): void
export declare function viewerSendChord(sessionId: string, codes: Array<string>): void
export declare function viewerStop(sessionId: string): void
export declare function viewerSurfaceCreated(sessionId: string, surfaceId: string, width: number, height: number): void
export declare function viewerSurfaceChanged(sessionId: string, surfaceId: string, width: number, height: number): void
export declare function viewerSurfaceDestroyed(sessionId: string, surfaceId: string): void
export declare function viewerSendPointer(sessionId: string, phaseCode: number, mask: number, x: number, y: number): void
export declare function viewerSendTouch(sessionId: string, kind: number, x: number, y: number, dx: number, dy: number): void
export declare function viewerSendTouchFrame(
  sessionId: string,
  cancelled: boolean,
  flags: number,
  density: number,
  count: number,
  id0: number,
  x0: number,
  y0: number,
  id1: number,
  x1: number,
  y1: number,
  id2: number,
  x2: number,
  y2: number,
): void
export declare function viewerResetTouch(sessionId: string): void
export declare function viewerAttachControls(
  sessionId: string,
  surface: NshSurface,
  stateJson: string,
  onAction: (actionJson: string) => void,
): number
export declare function viewerUpdateControls(handle: number, stateJson: string): void
export declare function viewerDetachControls(handle: number): void
export declare function viewerControlsHit(handle: number, x: number, y: number): boolean
export declare function viewerControlsOwnFocus(handle: number): boolean
export declare function viewerControlEffects(stateJson: string, actionJson: string): string
export declare function portsInit(onEvent: (payload: string) => void): void
export declare function portsCall(requestJson: string): string
export declare function portsCloseAll(): void
export declare function testNat(server: string, onDone: (resultJson: string) => void): void
`

/** Use Cargo's checksum-verified, locked crate sources for the matching ArkTS host bindings. */
export function ohosNshArktsSource(metadata: CargoMetadata): string {
  const packages = metadata.packages.filter(pkg => pkg.name === "nsh-platform-harmonyos")
  if (packages.length !== 1) throw new Error("Expected one locked nsh-platform-harmonyos dependency")
  const source = join(dirname(packages[0]!.manifest_path), "arkts")
  if (!existsSync(join(source, "index.ets")) || !existsSync(join(source, "src/main/ets/core/NshHost.ets"))) {
    throw new Error(`NSH ${packages[0]!.version} does not contain its HarmonyOS ArkTS sources`)
  }
  return source
}

export function prepareOhosNsh(repoRoot: string): string {
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", "--locked", "--format-version", "1", "--filter-platform", "aarch64-unknown-linux-ohos"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    ),
  ) as CargoMetadata
  const arktsRoot = ohosNshArktsSource(metadata)

  const etsDest = join(repoRoot, "packages/capacitor-bridge/ohos/src/main/ets/generated/nsh")
  rmSync(etsDest, { recursive: true, force: true })
  mkdirSync(dirname(etsDest), { recursive: true })
  cpSync(join(arktsRoot, "src/main/ets"), etsDest, { recursive: true })

  const rawIndex = readFileSync(join(arktsRoot, "index.ets"), "utf8")
  const rewrittenIndex = rawIndex.replaceAll('"./src/main/ets/', '"./')
  writeFileSync(join(etsDest, "index.ets"), rewrittenIndex, "utf8")

  // Bind via compile-time HAR native import rather than `loadNativeModule(...)`, which
  // otherwise rejects native `.so` dependencies declared inside a secondary HAR module.
  const hostPath = join(etsDest, "core/NshHost.ets")
  const rawHost = readFileSync(hostPath, "utf8")
  if (!rawHost.includes("loaded = loadNativeModule(libraryName);")) {
    throw new Error("Unexpected NshHost.ets native loader layout in nsh-platform-harmonyos")
  }
  const rewrittenHost = `import * as nshStaticNativeModule from "libnsh_platform_harmonyos.so";\n${rawHost.replace(
    "loaded = loadNativeModule(libraryName);",
    "loaded = nshStaticNativeModule as ESObject;",
  )}`
  writeFileSync(hostPath, rewrittenHost, "utf8")

  const typesSourceDir = join(arktsRoot, "src/main/cpp/types/libnsh_platform_harmonyos")
  // Stage outside `build/` so Hvigor `:deskfleet_capacitor_bridge:clean` never deletes the linked types package,
  // and emit lowercase `index.d.ts` for case-sensitive Linux ArkTS resolution.
  const typesDestDir = join(
    repoRoot,
    "packages/capacitor-bridge/ohos/src/main/cpp/types/libnsh_platform_harmonyos",
  )
  rmSync(typesDestDir, { recursive: true, force: true })
  mkdirSync(typesDestDir, { recursive: true })
  const upstreamDts = readFileSync(join(typesSourceDir, "Index.d.ts"), "utf8")
  writeFileSync(join(typesDestDir, "index.d.ts"), `${upstreamDts.trimEnd()}\n${DESKFLEET_VIEWER_TYPES}`, "utf8")
  const upstreamPkg = JSON.parse(readFileSync(join(typesSourceDir, "oh-package.json5"), "utf8")) as Record<
    string,
    unknown
  >
  upstreamPkg.types = "./index.d.ts"
  writeFileSync(join(typesDestDir, "oh-package.json5"), `${JSON.stringify(upstreamPkg, null, 2)}\n`, "utf8")

  console.log(`Prepared pinned NSH HarmonyOS ArkTS bindings at ${etsDest}`)
  return etsDest
}

if (import.meta.main) prepareOhosNsh(resolve(import.meta.dirname, ".."))
