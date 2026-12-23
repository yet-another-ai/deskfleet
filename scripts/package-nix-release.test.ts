import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { gzipSync } from "node:zlib"
import { packageNixRelease } from "./package-nix-release.ts"

function fixture(context: TestContext, version = "1.2.3"): string {
  const directory = mkdtempSync(join(tmpdir(), "deskfleet-package-nix-test-"))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(join(directory, "nix"))
  mkdirSync(join(directory, "apps/desktop/build"), { recursive: true })
  mkdirSync(join(directory, "packaging/linux"), { recursive: true })
  writeFileSync(join(directory, "package.json"), JSON.stringify({ version }))
  writeFileSync(join(directory, "nix/flake.nix"), '{ outputs = _: {}; }\n')
  writeFileSync(join(directory, "nix/flake.lock"), '{ "nodes": {}, "version": 7 }\n')
  writeFileSync(join(directory, "nix/desktop.nix"), '{}: null\n')
  writeFileSync(join(directory, "nix/desktop-darwin.nix"), '{}: null\n')
  writeFileSync(join(directory, "apps/desktop/build/icon.png"), Buffer.from([137, 80, 78, 71]))
  writeFileSync(join(directory, "packaging/linux/io.github.yet_another_ai.deskfleet.share-servicemenu.desktop"), "[Desktop Entry]\nType=Service\n")
  writeFileSync(join(directory, "unrelated.txt"), "This file must not ship in the release flake")
  return directory
}

function unpack(directory: string, archive: string): string {
  const extracted = join(directory, "extracted")
  mkdirSync(extracted)
  execFileSync("tar", ["-xzf", archive, "-C", extracted])
  assert.deepEqual(readdirSync(extracted), ["deskfleet-nix"])
  return join(extracted, "deskfleet-nix")
}

test("release flake pins Linux archives and both macOS app bundles", async context => {
  const directory = fixture(context)
  const payloads = {
    "x86_64-linux": gzipSync("x64 Electron application and native addon"),
    "aarch64-linux": gzipSync("arm64 Electron application and native addon"),
    "aarch64-darwin": Buffer.from("signed and notarized Apple Silicon macOS app bundle"),
    "x86_64-darwin": Buffer.from("signed and notarized Intel macOS app bundle"),
  }
  const filenames = {
    "x86_64-linux": "deskfleet-1.2.3-linux-x64.tar.gz",
    "aarch64-linux": "deskfleet-1.2.3-linux-arm64.tar.gz",
    "aarch64-darwin": "deskfleet-1.2.3-mac-arm64.zip",
    "x86_64-darwin": "deskfleet-1.2.3-mac-x64.zip",
  }
  for (const [system, filename] of Object.entries(filenames)) {
    writeFileSync(join(directory, filename), payloads[system as keyof typeof payloads])
  }
  const output = join(directory, "release/deskfleet-nix.tar.gz")
  await packageNixRelease(directory, output, Object.values(filenames))
  const extracted = unpack(directory, output)
  assert.deepEqual(readdirSync(extracted).sort(), [
    "desktop-darwin.nix",
    "desktop.nix",
    "flake.lock",
    "flake.nix",
    "icon.png",
    "io.github.yet_another_ai.deskfleet.share-servicemenu.desktop",
    "release.json",
  ])
  for (const filename of ["flake.nix", "flake.lock", "desktop.nix", "desktop-darwin.nix"]) {
    assert.deepEqual(readFileSync(join(extracted, filename)), readFileSync(join(directory, "nix", filename)))
  }
  assert.deepEqual(readFileSync(join(extracted, "icon.png")), readFileSync(join(directory, "apps/desktop/build/icon.png")))
  assert.deepEqual(
    readFileSync(join(extracted, "io.github.yet_another_ai.deskfleet.share-servicemenu.desktop")),
    readFileSync(join(directory, "packaging/linux/io.github.yet_another_ai.deskfleet.share-servicemenu.desktop")),
  )
  const release = JSON.parse(readFileSync(join(extracted, "release.json"), "utf8"))
  assert.equal(release.version, "1.2.3")
  assert.deepEqual(Object.keys(release.sources).sort(), Object.keys(filenames).sort())
  for (const [system, filename] of Object.entries(filenames)) {
    assert.equal(release.sources[system].url, `https://github.com/yet-another-ai/deskfleet/releases/download/v1.2.3/${filename}`)
    const expectedHash = createHash("sha256").update(readFileSync(join(directory, filename))).digest("base64")
    assert.equal(release.sources[system].hash, `sha256-${expectedHash}`)
  }
})

test("CLI packages a single architecture and preserves prerelease versions", context => {
  const directory = fixture(context, "1.2.3-rc.1")
  const filename = "deskfleet-1.2.3-rc.1-linux-arm64.tar.gz"
  writeFileSync(join(directory, filename), gzipSync("arm64 prerelease"))
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "package-nix-release.ts"), "deskfleet-nix.tar.gz", filename], {
    cwd: directory, encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  const extracted = unpack(directory, join(directory, "deskfleet-nix.tar.gz"))
  const release = JSON.parse(readFileSync(join(extracted, "release.json"), "utf8"))
  assert.equal(release.version, "1.2.3-rc.1")
  assert.deepEqual(Object.keys(release.sources), ["aarch64-linux"])
  assert.equal(release.sources["aarch64-linux"].url,
    `https://github.com/yet-another-ai/deskfleet/releases/download/v1.2.3-rc.1/${filename}`)
})

test("publish workflow packages both macOS desktop ZIPs into the Nix release flake", () => {
  const yaml = readFileSync(join(import.meta.dirname, "../.github/workflows/publish.yml"), "utf8")
  const step = yaml.match(/Package the Nix release flake[\s\S]*?mac-arm64\.zip[\s\S]*?(?:\n\n|\n      - name:)/)
  assert.ok(step, "Missing Nix packaging step in publish.yml")
  assert.match(step[0]!, /deskfleet-\$VERSION-mac-arm64\.zip/)
  assert.match(step[0]!, /deskfleet-\$VERSION-mac-x64\.zip/)
})

test("release flake Nix expressions only reference files inside the staged flake root", () => {
  const nixDir = join(import.meta.dirname, "../nix")
  for (const filename of ["flake.nix", "desktop.nix", "desktop-darwin.nix"]) {
    const contents = readFileSync(join(nixDir, filename), "utf8")
    assert.doesNotMatch(contents, /\$\{\s*\.\.\//u, `${filename} must not reference parent paths outside the release flake`)
  }
})

test("rejects mismatched releases, unsupported targets and duplicate architectures before writing output", async context => {
  const directory = fixture(context)
  const output = join(directory, "deskfleet-nix.tar.gz")
  const valid = "deskfleet-1.2.3-linux-x64.tar.gz"
  writeFileSync(join(directory, valid), gzipSync("desktop"))
  await assert.rejects(packageNixRelease(directory, output, []), /at least one/)
  for (const filename of [
    "deskfleet-2.0.0-linux-x64.tar.gz",
    "deskfleet-1.2.3-linux-ia32.tar.gz",
    "deskfleet-1.2.3-mac-arm64.dmg",
    "deskfleet-1.2.3-mac-x64.dmg",
    "deskfleet-linux-x64.tar.gz",
  ]) {
    await assert.rejects(packageNixRelease(directory, output, [filename]), /Expected a deskfleet-1\.2\.3-/)
  }
  await assert.rejects(packageNixRelease(directory, output, [valid, valid]), /Duplicate desktop archive for x86_64-linux/)
  assert.equal(existsSync(output), false)
})
