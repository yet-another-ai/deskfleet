import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { parseViewerStoryBuild, webNshRuntimeSource } from "./prepare-viewer-story.ts"

test("webNshRuntimeSource locates the locked nsh-platform-web web directory", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deskfleet-nsh-web-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, "web/browser"), { recursive: true })
  writeFileSync(join(dir, "web/nsh.js"), "")
  writeFileSync(join(dir, "web/browser/runtime.js"), "")

  assert.equal(
    webNshRuntimeSource({ packages: [{ name: "nsh-platform-web", version: "0.9.0", manifest_path: join(dir, "Cargo.toml") }] }),
    join(dir, "web"),
  )
})

test("parseViewerStoryBuild extracts wasm and controls.js paths", () => {
  const out = parseViewerStoryBuild([
    JSON.stringify({ reason: "build-script-executed", package_id: "deskfleet-viewer-story-web@0.34.1", out_dir: "/out" }),
    JSON.stringify({ reason: "compiler-artifact", target: { name: "deskfleet_viewer_story_web" }, filenames: ["/a.rlib", "/a.wasm"] }),
  ].join("\n"))
  assert.deepEqual(out, { wasmPath: "/a.wasm", controlsJsPath: join("/out", "controls.js") })
})
