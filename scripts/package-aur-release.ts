import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, createReadStream, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import { validateReleaseTag } from "./release-version.ts"

const architectures = { x64: "x86_64", arm64: "aarch64" } as const
const helpers = [
  "deskfleet",
  "io.github.yet_another_ai.deskfleet.desktop",
  "io.github.yet_another_ai.deskfleet.share.desktop",
  "io.github.yet_another_ai.deskfleet.share-servicemenu.desktop",
  "icon.png",
  "LICENSE",
  "LICENSE.packaging",
] as const

export async function packageAurRelease(
  directory: string,
  destination: string,
  archives: readonly string[],
  version = (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { version: string }).version,
): Promise<void> {
  if (archives.length === 0) throw new Error("Provide at least one Linux desktop archive")
  validateReleaseTag(`v${version}`, { root: version, desktop: version, cargo: version })
  const sources = new Map<string, { archive: string; filename: string; hash: string }>()
  for (const archive of archives) {
    const filename = basename(archive)
    const platform = Object.entries(architectures).find(([arch]) => filename === `deskfleet-${version}-linux-${arch}.tar.gz`)
    if (!platform) throw new Error(`Expected a deskfleet-${version}-linux-{x64,arm64}.tar.gz desktop archive; received ${filename}`)
    const arch = platform[1]
    if (sources.has(arch)) throw new Error(`Duplicate desktop archive for ${arch}`)
    const absolute = resolve(directory, archive)
    // electron-builder prefixes tar members with the archive's basename.
    const prefix = filename.slice(0, -".tar.gz".length)
    const missing = new Set(["deskfleet", "chrome-sandbox", "resources/app.asar", "resources/app.asar.unpacked/out/main/deskfleet.node"]
      .map(member => `${prefix}/${member}`))
    // Runtime dependencies make the listing large; retain only the required members.
    const listing = spawn("tar", ["-tzf", absolute], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true })
    const lines = createInterface({ input: listing.stdout, crlfDelay: Infinity })
    lines.on("line", path => missing.delete(path.replaceAll("/./", "/")))
    try {
      await new Promise<void>((resolveExit, reject) => {
        listing.once("error", reject)
        listing.once("close", (code, signal) => {
          if (code === 0) resolveExit()
          else reject(new Error(`Could not inspect desktop archive ${filename}: tar exited with ${signal ?? code}`))
        })
      })
    } finally { lines.close() }
    const [member] = missing
    if (member) throw new Error(`Desktop archive ${filename} is missing ${member}`)
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(absolute)) hash.update(chunk)
    sources.set(arch, { archive: absolute, filename, hash: hash.digest("hex") })
  }

  const inputs = new Map(helpers.map(filename => {
    const source = filename === "icon.png" ? "docs/content/public/logo.png"
      : filename === "LICENSE" ? "LICENSE" : `packaging/aur/${filename}`
    return [filename, readFileSync(join(directory, source))]
  }))
  const ordered = Object.values(architectures).filter(arch => sources.has(arch))
  const archiveSources = ordered.map(arch => {
    const source = sources.get(arch)!
    return `source_${arch}=('https://github.com/yet-another-ai/deskfleet/releases/download/v${version}/${source.filename}')\nsha256sums_${arch}=('${source.hash}')`
  }).join("\n")
  const template = readFileSync(join(directory, "packaging/aur/PKGBUILD.in"), "utf8")
  const pkgbuild = template
    .replaceAll("@PKGVER@", version.replaceAll("-", "_"))
    .replaceAll("@VERSION@", version)
    .replaceAll("@ARCHITECTURES@", ordered.map(arch => `'${arch}'`).join(" "))
    .replaceAll("@HELPER_HASHES@", helpers.map(filename => `'${createHash("sha256").update(inputs.get(filename)!).digest("hex")}'`).join("\n            "))
    .replaceAll("@ARCHIVE_SOURCES@", archiveSources)
  const output = resolve(directory, destination)
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, "PKGBUILD"), pkgbuild)
  for (const [filename, contents] of inputs) writeFileSync(join(output, filename), contents)
  // makepkg can verify local artifacts before a release is published. AUR sync
  // uploads only the recipe and helpers, never these cached binary archives.
  for (const source of sources.values()) {
    const target = join(output, source.filename)
    if (target !== source.archive) copyFileSync(source.archive, target)
  }
}

export function stageAurRecipe(directory: string): void {
  // Only the unqualified sources are local. The architecture-specific
  // sources are release URLs whose cached archives must stay out of AUR.
  const metadata = readFileSync(join(directory, ".SRCINFO"), "utf8")
  const sources = Array.from(metadata.matchAll(/^\s*source = (.+)$/gm), match => match[1])
  assert.deepEqual(sources, helpers, "AUR .SRCINFO sources must match the checksummed helpers")

  const recipe = join(directory, "recipe")
  mkdirSync(recipe)
  for (const file of ["PKGBUILD", ".SRCINFO", ...helpers]) {
    copyFileSync(join(directory, file), join(recipe, file))
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ options: { version: { type: "string" } }, allowPositionals: true })
  const [destination, ...archives] = positionals
  if (!destination || archives.length === 0) {
    throw new Error("Usage: node scripts/package-aur-release.ts [--version <version>] <output-dir> <desktop.tar.gz> [desktop.tar.gz ...]")
  }
  await packageAurRelease(process.cwd(), destination, archives, values.version)
  console.log(`Prepared AUR package: ${destination}`)
}
