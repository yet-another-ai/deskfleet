import { serveSmokeMachine } from "./fixtures/smoke-machine.ts"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { buildSmokeFixture, createElectronSmoke, rendererDirectory } from "./fixtures/electron-smoke.ts"
import { startDaemon } from "../../daemon/src/daemon.ts"
import type { CatalogSmokeContext, CatalogSmokeResult } from "./fixtures/catalog-main.ts"

const directory = await realpath(await mkdtemp(join(tmpdir(), "deskfleet-catalog-smoke-")))
const smoke = createElectronSmoke<CatalogSmokeResult>("catalog", directory, 45_000)
const { profileDirectory } = smoke
const controlDirectory = join(profileDirectory, "daemon")
const preloadPath = join(directory, "local-preload.cjs")
const checkoutPath = join(directory, "checkout")
const initialPath = join(directory, "initial-checkout")
const updatedPath = join(directory, "updated-checkout")
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined

function ancestors(path: string): string[] {
  const paths = [path]
  while (dirname(paths[0]!) !== paths[0]) paths.unshift(dirname(paths[0]!))
  return paths
}

async function launchClient(phase: CatalogSmokeContext["phase"], previous?: CatalogSmokeResult): Promise<CatalogSmokeResult> {
  const context: CatalogSmokeContext = {
    phase, rendererDirectory, preloadPath, checkoutPath, initialPath, updatedPath,
    checkoutAncestors: ancestors(checkoutPath),
    initialAncestors: ancestors(initialPath),
    updatedAncestors: ancestors(updatedPath),
    ...previous,
  }
  return smoke.run(context, { attach: child => serveSmokeMachine(child, daemon!) })
}

async function verifyShellDirectory(terminalId: string): Promise<void> {
  assert.equal(daemon!.terminals.list().length, 1)
  assert.equal(daemon!.terminals.snapshot(terminalId).summary.cwd, updatedPath)
  const command = process.platform === "win32"
    ? "@echo off\rfor %I in (.) do @echo DF_CWD:%~fI\r"
    : "printf 'DF_%s:%s\\n' CWD \"$(pwd -P)\"\r"
  await daemon!.terminals.input(terminalId, Buffer.from(command))
  const deadline = Date.now() + 10_000
  let output = ""
  while (Date.now() < deadline) {
    const end = daemon!.terminals.snapshot(terminalId).end
    output = (await daemon!.terminals.read(terminalId, Math.max(0, end - 65_536), 65_536)).toString("utf8")
    if (output.includes(`DF_CWD:${updatedPath}`)) return
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
  }
  throw new Error(`The real shell did not report the selected directory: ${output.slice(-2_000)}`)
}

try {
  await buildSmokeFixture("local-preload.ts", preloadPath)
  await Promise.all([stat(join(rendererDirectory, "index.html")), stat(preloadPath)])
  await Promise.all([mkdir(checkoutPath), mkdir(initialPath), mkdir(updatedPath)])
  await buildSmokeFixture("catalog-main.ts", smoke.mainPath)
  daemon = await startDaemon(0, { controlDirectory, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  const created = await launchClient("create")
  assert.ok(created.terminalId)
  await verifyShellDirectory(created.terminalId)
  await daemon.terminals.hangup(created.terminalId)
  const restored = await launchClient("restore", created)
  assert.equal(restored.restored, true)
  console.log("Production Electron catalog: folder picker creation and editing, automatic main worktree, default directory order and shell cwd, persistence, and deletion passed", restored)
} catch (error) {
  smoke.printDiagnostics()
  throw error
} finally {
  await daemon?.close()
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
