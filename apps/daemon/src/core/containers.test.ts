import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openInMemoryCatalog } from "@deskfleet/native"
import { createNoopLogger, graph, peek, type Logger } from "injeca"
import { startDaemon } from "../daemon.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import { WorktreeCleanup } from "../worktrees/cleanup.ts"
import { createMachineContainer } from "./machine-container.ts"

const stubPeers = {
  create: async () => { throw new Error("Unexpected native peer creation") },
  close: async () => {},
}
const stubCapabilities = async () => ({ displays: [], audio: false })

function spyLogger(): { logger: Logger; warnings: string[] } {
  const warnings: string[] = []
  return { warnings, logger: { ...createNoopLogger(), warn: message => { warnings.push(message) } } }
}

test("MachineContainer preserves two-stage stop/close ordering and stops agents before terminals without deadlocking central.stop()", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-machine-container-"))
  const { logger, warnings } = spyLogger()
  const events: string[] = []
  const machine = createMachineContainer(join(directory, "machine"), directory, {
    serverUrl: "http://127.0.0.1:8080", teamId: "team-alpha",
    peers: stubPeers, capabilities: stubCapabilities, agentQuotas: new TestAgentQuotas(),
    openCatalog: (_path, name) => openInMemoryCatalog(name), logger,
  })
  context.after(async () => { await machine.close(); await rm(directory, { recursive: true, force: true }) })

  await machine.start()
  assert.deepEqual(machine.storageContainer.owner, { kind: "registration", serverUrl: "http://127.0.0.1:8080", teamId: "team-alpha" })

  let releaseCentral!: () => void
  const centralWaitingOnAgents = new Promise<void>(resolve => { releaseCentral = resolve })
  const originalCentralStop = machine.central.stop.bind(machine.central)
  machine.central.stop = async () => { events.push("central:stop:begin"); await centralWaitingOnAgents; await originalCentralStop(); events.push("central:stop:end") }
  const originalAgentsClose = machine.agents.close.bind(machine.agents)
  machine.agents.close = async () => { events.push("agents:close:begin"); releaseCentral(); await originalAgentsClose(); events.push("agents:close:end") }
  const originalTerminalsClose = machine.terminals.close.bind(machine.terminals)
  machine.terminals.close = async () => { events.push("terminals:close"); await originalTerminalsClose() }
  const originalCentralClose = machine.central.close.bind(machine.central)
  machine.central.close = async () => { events.push("central:close"); await originalCentralClose() }
  const originalCatalogClose = machine.catalog.close.bind(machine.catalog)
  machine.catalog.close = async () => { events.push("catalog:close"); await originalCatalogClose() }

  await machine.stop()
  assert.ok(events.includes("central:stop:end"))
  assert.ok(events.indexOf("agents:close:end") < events.indexOf("terminals:close"))
  assert.equal(events.includes("central:close"), false)
  assert.equal(events.includes("catalog:close"), false)

  await machine.close()
  assert.ok(events.indexOf("central:close") < events.indexOf("catalog:close"))
  assert.deepEqual(warnings, [])
})

test("MachineContainer supports dev hot-reload via restartRuntime() and single-unit replace()", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-machine-hotreload-"))
  const { logger, warnings } = spyLogger()
  const machine = createMachineContainer(join(directory, "machine"), directory, {
    serverUrl: "http://127.0.0.1:8080", teamId: "team-hot",
    peers: stubPeers, capabilities: stubCapabilities, agentQuotas: new TestAgentQuotas(),
    openCatalog: (_path, name) => openInMemoryCatalog(name), logger,
  })
  context.after(async () => { await machine.close(); await rm(directory, { recursive: true, force: true }) })

  await machine.start()
  const initialCatalog = machine.catalog
  const initialAgents = machine.agents
  const initialCentral = machine.central
  const initialCleanup = peek(machine.runtimeContainer, machine.units.cleanup)
  assert.equal(initialCleanup.kind, "resolved")

  await initialCatalog.native.createWorkspace("Persisted Across Reload", [{ path: directory }])

  let replacementStopped = false
  let replacementInstance: WorktreeCleanup | undefined
  const replaced = await machine.units.cleanup.replace(({ on }) => {
    const next = new WorktreeCleanup({ agents: machine.agents, catalog: machine.catalog, pullRequest: async () => ({ pullRequest: null }) })
    replacementInstance = next
    on("stop", async () => { replacementStopped = true; await next.close() })
    return next
  })
  assert.equal(replaced, true)
  const afterReplace = peek(machine.runtimeContainer, machine.units.cleanup)
  assert.equal(afterReplace.kind, "resolved")
  assert.equal(afterReplace.value, replacementInstance)
  assert.equal(machine.agents, initialAgents)
  assert.equal(machine.central, initialCentral)

  await machine.restartRuntime()
  assert.equal(replacementStopped, true)
  assert.equal(machine.catalog, initialCatalog)
  assert.notEqual(machine.agents, initialAgents)
  assert.notEqual(machine.central, initialCentral)
  assert.equal((await machine.catalog.snapshot()).workspaces[0]?.name, "Persisted Across Reload")
  assert.deepEqual(warnings, [])
})

test("startDaemon mounts registrations under hostContainer and closes without warnings", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-host-container-"))
  const { logger, warnings } = spyLogger()
  const daemon = await startDaemon(0, {
    controlDirectory: directory, permissionPlatform: "darwin",
    agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name),
    requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null,
    logger,
  })
  context.after(async () => { await daemon.close(); await rm(directory, { recursive: true, force: true }) })

  const units = graph(daemon.hostContainer).units()
  assert.ok(units.some(unit => unit.owner.kind === "daemon-host"))
  assert.ok(units.some(unit => unit.owner.kind === "registration"))

  await daemon.close()
  assert.deepEqual(warnings, [])
})

test("startDaemon stops spawned Android Emulators on shutdown after closing peers", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-host-android-cleanup-"))
  const { logger, warnings } = spyLogger()
  const events: string[] = []
  const daemon = await startDaemon(0, {
    controlDirectory: directory, permissionPlatform: "darwin",
    agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name),
    requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null,
    stopAllAndroidEmulators: async () => { events.push("android-emulators:stop"); return 1 },
    logger,
  })
  context.after(async () => { await daemon.close(); await rm(directory, { recursive: true, force: true }) })

  const originalCloseAll = daemon.peers.closeAll.bind(daemon.peers)
  daemon.peers.closeAll = async () => { events.push("peers:closeAll"); await originalCloseAll() }

  await daemon.close()
  assert.deepEqual(events, ["peers:closeAll", "android-emulators:stop"])
  assert.deepEqual(warnings, [])
})
