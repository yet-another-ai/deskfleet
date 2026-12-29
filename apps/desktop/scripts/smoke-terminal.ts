import { serveSmokeMachine } from "./fixtures/smoke-machine.ts"
import assert from "node:assert/strict"
import { randomFillSync } from "node:crypto"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build } from "esbuild"
import { buildSmokeFixture, createElectronSmoke } from "./fixtures/electron-smoke.ts"
import sharp from "sharp"
import { startDaemon } from "../../daemon/src/daemon.ts"
import { rendererContentSecurityPolicy } from "../src/shared/renderer-csp.ts"

const directory = await mkdtemp(join(tmpdir(), "deskfleet-terminal-smoke-"))
const fixtures = join(import.meta.dirname, "fixtures")
const smoke = createElectronSmoke<Record<string, unknown>>("terminal", directory, 40_000)
const { profileDirectory } = smoke
const controlDirectory = join(profileDirectory, "daemon")
const imagePath = join(directory, "terminal image.png")
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined

async function launchClient(context: Record<string, unknown>): Promise<Record<string, unknown>> {
  return smoke.run(context, { attach: child => serveSmokeMachine(child, daemon!) })
}

try {
  // An incompressible image makes its OSC output exceed the terminal's 1 MiB window.
  const pixels = randomFillSync(Buffer.alloc(768 * 512 * 3))
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) pixels.set([255, 0, 0], (y * 768 + x) * 3)
  }
  await sharp(pixels, { raw: { width: 768, height: 512, channels: 3 } }).png().toFile(imagePath)
  assert.ok((await stat(imagePath)).size > 1_048_576)
  await Promise.all([
    buildSmokeFixture("terminal-main.ts", smoke.mainPath),
    buildSmokeFixture("terminal-preload.ts", join(directory, "preload.cjs")),
    build({ entryPoints: [join(fixtures, "terminal-renderer.ts")], outfile: join(directory, "renderer.js"), bundle: true, platform: "browser", format: "esm", target: "chrome140" }),
  ])
  await writeFile(join(directory, "index.html"), `<!doctype html>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${rendererContentSecurityPolicy(true)}">
<link rel="stylesheet" href="/renderer.css"><div id="terminal"></div><script type="module" src="/renderer.js"></script>`)
  daemon = await startDaemon(0, { controlDirectory, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  const first = await launchClient({ phase: "write", imagePath })
  assert.equal(daemon.terminals.list().length, 2)
  assert.ok((await stat(join(controlDirectory, "machine", "terminals", String(first.terminalId), "output.bin"))).size > 1_048_576)
  const result = await launchClient({ ...first, phase: "resume" })
  assert.equal(result.dataOnly, true)
  assert.equal(result.exitCode, 7)
  assert.equal(result.imageReplayed, true)
  for (const id of [first.terminalId, first.secondId]) {
    await assert.rejects(stat(join(controlDirectory, "machine", "terminals", String(id))), { code: "ENOENT" })
  }
  console.log("Electron/native PTY: dial, independent shells, icat image pixels, durable full replay on a fresh client, and signaling hangup passed", result)
} catch (error) {
  smoke.printDiagnostics()
  throw error
} finally {
  await daemon?.close()
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
