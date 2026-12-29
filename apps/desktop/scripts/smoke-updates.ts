import assert from "node:assert/strict"
import { mkdir, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { buildSmokeFixture, createElectronSmoke, createSmokeOutput, rendererDirectory } from "./fixtures/electron-smoke.ts"
import type { UpdateSmokeContext, UpdateSmokeResult } from "./fixtures/update-main.ts"

const { directory, outputDirectory, cleanup } = await createSmokeOutput("updates")
const smoke = createElectronSmoke<UpdateSmokeResult>("updates", directory, 90_000, { clearRunAsNode: true, windowsHide: true })
const { profileDirectory } = smoke
const preloadPath = join(directory, "preload.cjs")

try {
  await stat(join(rendererDirectory, "index.html"))
  await mkdir(profileDirectory)
  await Promise.all([
    buildSmokeFixture("update-preload.ts", preloadPath),
    buildSmokeFixture("update-main.ts", smoke.mainPath, { external: ["electron", "electron-updater"] }),
  ])
  const context: UpdateSmokeContext = { rendererDirectory, preloadPath, profileDirectory, outputDirectory }
  const result = await smoke.start(context)
  assert.equal(result.downloads, 2)
  assert.equal(result.installs, 1)
  assert.equal(result.shutdowns, 1)
  await writeFile(join(outputDirectory, "results.json"), JSON.stringify(result, null, 2) + "\n")
  console.log("Production Electron update UI: explicit download consent, retry, progress, shutdown before install, account sidebar, translations and minimum width passed", result)
} catch (error) {
  smoke.printDiagnostics()
  throw error
} finally {
  await smoke.stop()
  await cleanup()
}
