import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"
import { ohosNshArktsSource, prepareOhosNsh } from "./prepare-ohos-nsh.ts"

test("HarmonyOS NSH bindings come from the resolved Cargo package", context => {
  const directory = mkdtempSync(join(tmpdir(), "deskfleet-ohos-nsh-source-"))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  const source = join(directory, "arkts")
  mkdirSync(join(source, "src/main/ets/core"), { recursive: true })
  writeFileSync(join(source, "index.ets"), 'export { NshSurface } from "libnsh_platform_harmonyos.so";')
  writeFileSync(join(source, "src/main/ets/core/NshHost.ets"), "// NSH host")
  const dependency = {
    name: "nsh-platform-harmonyos",
    version: "0.9.0",
    manifest_path: join(directory, "Cargo.toml"),
  }
  assert.equal(
    ohosNshArktsSource({
      packages: [{ name: "nsh-core", version: "0.9.0", manifest_path: "/other/Cargo.toml" }, dependency],
    }),
    source,
  )
  assert.throws(
    () => ohosNshArktsSource({ packages: [dependency, { ...dependency, version: "0.9.1" }] }),
    /one locked/,
  )
})

test("missing dependency or ArkTS sources stop packaging instead of producing a mismatched N-API host", () => {
  assert.throws(() => ohosNshArktsSource({ packages: [] }), /one locked/)
  assert.throws(
    () =>
      ohosNshArktsSource({
        packages: [
          { name: "nsh-platform-harmonyos", version: "0.9.0", manifest_path: "/nonexistent/nsh/Cargo.toml" },
        ],
      }),
    /does not contain/,
  )
})

test("prepareOhosNsh stages native declarations outside build/ with lowercase index.d.ts", () => {
  const repoRoot = resolve(import.meta.dirname, "..")
  prepareOhosNsh(repoRoot)
  const typesDir = join(repoRoot, "packages/capacitor-bridge/ohos/src/main/cpp/types/libnsh_platform_harmonyos")
  assert.equal(existsSync(join(typesDir, "index.d.ts")), true)
  const dts = readFileSync(join(typesDir, "index.d.ts"), "utf8")
  assert.match(dts, /export declare function viewerControlsHit\(handle: number, x: number, y: number\): boolean/)
  assert.doesNotMatch(dts, /viewerDragToolbar|viewerDismissPanel/)
  const pkg = JSON.parse(readFileSync(join(typesDir, "oh-package.json5"), "utf8")) as { types?: string }
  assert.equal(pkg.types, "./index.d.ts")
})
