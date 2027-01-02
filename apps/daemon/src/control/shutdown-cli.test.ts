import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openInMemoryCatalog } from "@deskfleet/native"
import type { ShutdownParams } from "@deskfleet/protocol/control"
import { startDaemon } from "../daemon.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import { daemonDiscoveryPath, readDaemonDiscovery } from "./discovery.ts"
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  parseShutdownCliArgs,
  runShutdownCli,
  waitForDaemonExit,
} from "./shutdown-cli.ts"

test("parseShutdownCliArgs parses flags and rejects invalid inputs", () => {
  assert.deepEqual(parseShutdownCliArgs([]), {
    help: false, autoContinue: false, wait: false, timeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS, ifRunning: false,
  })
  assert.deepEqual(parseShutdownCliArgs(["-h"]), { help: true })
  assert.deepEqual(
    parseShutdownCliArgs(["--continue-prompt", "Resume after update", "--wait", "--timeout", "12000", "--if-running", "-d", "/tmp/df"]),
    { help: false, autoContinue: true, continuePrompt: "Resume after update", wait: true, timeoutMs: 12_000, ifRunning: true, directory: "/tmp/df" },
  )
  for (const bad of [["--timeout", "0"], ["--timeout=-5"], ["--timeout", "abc"], ["--continue-prompt", " "], ["--directory", " "], ["--unknown"], ["extra"]]) {
    assert.throws(() => parseShutdownCliArgs(bad))
  }
})

test("runShutdownCli prints help and handles missing, stale, and corrupt discovery", async context => {
  const lines: string[] = []
  await runShutdownCli(["--help"], { log: line => lines.push(line) })
  assert.match(lines.join("\n"), /Usage: deskfleet-daemon shutdown \[options\]/u)

  const directory = await mkdtemp(join(tmpdir(), "df-shutdown-cli-missing-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  await assert.rejects(runShutdownCli(["-d", directory]), /No running DeskFleet daemon found/u)
  await runShutdownCli(["-d", directory, "--if-running"])

  const staleEndpoint = process.platform === "win32" ? "\\\\.\\pipe\\deskfleet-stale-cli-test" : join(directory, "missing.sock")
  await writeFile(daemonDiscoveryPath(directory), JSON.stringify({ endpoint: staleEndpoint, token: "a".repeat(64) }))
  await assert.rejects(runShutdownCli(["-d", directory]), /No running DeskFleet daemon found/u)
  await runShutdownCli(["-d", directory, "--if-running"])

  await writeFile(daemonDiscoveryPath(directory), "{not json")
  await assert.rejects(runShutdownCli(["-d", directory, "--if-running"]))
})

test("waitForDaemonExit waits for both discovery removal and pid exit and enforces timeout", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-shutdown-cli-wait-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const discovery = { endpoint: join(directory, "c.sock"), token: "c".repeat(64), pid: 999999 }
  await writeFile(daemonDiscoveryPath(directory), JSON.stringify(discovery))

  let checks = 0
  setTimeout(() => { void rm(daemonDiscoveryPath(directory), { force: true }) }, 40)
  await waitForDaemonExit(directory, discovery, Date.now() + 5_000, () => ++checks < 2)
  assert.equal(checks, 2)

  await assert.rejects(
    waitForDaemonExit(directory, discovery, Date.now() + 80, () => true),
    /Timed out waiting for DeskFleet daemon to exit/u,
  )
})

test("runShutdownCli shuts down a live daemon end-to-end with --auto-continue and --wait", { timeout: 15_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-shutdown-cli-live-"))
  const received: ShutdownParams[] = []
  const daemon = await startDaemon(0, {
    controlDirectory: directory,
    agentQuotas: new TestAgentQuotas(),
    openCatalog: (_path, name) => openInMemoryCatalog(name),
    permissionPlatform: "darwin",
    requestScreenCaptureAccess: async () => null,
    requestAccessibilityAccess: async () => null,
    requestFullDiskAccess: async () => null,
    onShutdownRequested: params => received.push(params),
  })
  context.after(async () => { await daemon.close(); await rm(directory, { recursive: true, force: true }) })

  assert.equal((await readDaemonDiscovery(directory)).pid, process.pid)
  await runShutdownCli(["-d", directory, "--auto-continue", "--continue-prompt", "Continue", "--wait", "--timeout", "10000"])
  await daemon.closed
  assert.deepEqual(received, [{ autoContinue: true, continuePrompt: "Continue" }])
  await assert.rejects(readDaemonDiscovery(directory), { code: "ENOENT" })
  await runShutdownCli(["-d", directory, "--if-running"])
})
