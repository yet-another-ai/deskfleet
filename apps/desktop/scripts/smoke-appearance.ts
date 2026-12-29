import assert from "node:assert/strict"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { buildSmokeFixture, createElectronSmoke, createSmokeOutput, rendererDirectory } from "./fixtures/electron-smoke.ts"
import type { AppearanceSmokeContext, AppearanceSmokeResult } from "./fixtures/appearance-main.ts"

const { directory, outputDirectory, cleanup } = await createSmokeOutput("appearance")
const smoke = createElectronSmoke<AppearanceSmokeResult>("appearance", directory, 60_000, { clearRunAsNode: true, windowsHide: true })
const { profileDirectory } = smoke
const preloadPath = join(directory, "preload.cjs")

async function launch(phase: AppearanceSmokeContext["phase"]): Promise<AppearanceSmokeResult> {
  const context: AppearanceSmokeContext = { phase, rendererDirectory, preloadPath, profileDirectory, outputDirectory }
  return smoke.run(context, { label: `appearance ${phase}` })
}

try {
  await stat(join(rendererDirectory, "index.html"))
  await mkdir(profileDirectory)
  // A damaged profile must still let the user edit Appearance and repair it through a normal save.
  await writeFile(join(profileDirectory, "preferences.json"), '{"appearance":')
  await Promise.all([
    buildSmokeFixture("appearance-preload.ts", preloadPath),
    buildSmokeFixture("appearance-main.ts", smoke.mainPath),
  ])
  const changed = await launch("change")
  const saved = JSON.parse(await readFile(join(profileDirectory, "preferences.json"), "utf8")).appearance
  assert.deepEqual(saved, changed.settings)
  const restored = await launch("restore")
  assert.deepEqual(restored.settings, changed.settings)
  if (process.platform === "darwin") {
    assert.equal(restored.settings.interfaceTextScale, 150)
    assert.equal(restored.textScaleProperty, "1.5")
    assert.equal(restored.bodyFontSize, "21px")
    assert.equal(restored.rootFontSize, "16px")
  }
  const results = { changed, restored }
  await writeFile(join(outputDirectory, "results.json"), JSON.stringify(results, null, 2) + "\n")
  console.log("Production Electron Appearance: corrupt profile recovery, theme thumbnails, language, native theme, CSS fonts, live xterm font/ligature/color preview, terminal presets and custom colors, padding, restart persistence, and minimum window layout passed", results)
} catch (error) {
  smoke.printDiagnostics()
  throw error
} finally {
  await cleanup()
}
