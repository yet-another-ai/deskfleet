import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { openInMemoryCatalog } from "@deskfleet/native"
import { machineCaller } from "../fixtures/machine-caller.ts"
import { startDaemon } from "../daemon.ts"

test("authenticated provider CRUD broadcasts changes and survives daemon restart", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-provider-control-"))
  let starting: ReturnType<typeof startDaemon> | undefined
  t.after(async () => {
    try { await (await starting)?.close() }
    finally { await rm(directory, { recursive: true, force: true }) }
  })
  const options = {
    agentQuotas: new TestAgentQuotas(), controlDirectory: directory,
    // Provider settings persist in agent-providers.json, independently of SQLite.
    // Each daemon still gets a new catalog; this test does not retain catalog state.
    openCatalog: (_path: string, name: string) => openInMemoryCatalog(name),
    permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null,
  }
  starting = startDaemon(0, options)
  let daemon = await starting
  t.signal.throwIfAborted()
  const call = machineCaller(daemon.registrations.current.operations)
  assert.deepEqual((await call("providerList", {})).providers, [])
  const missing = { template: "acp" as const, name: "Missing", binaryPath: join(directory, "missing-binary"), env: {} }
  assert.equal((await call("providerProbe", { provider: missing })).status, "missing")
  await assert.rejects(call("providerInstall", { provider: missing }))
  await assert.rejects(call("providerLogin", { provider: missing }))
  const notification = new Promise<void>(resolve => { const unsubscribe = daemon.registrations.current.providers.onChanged(() => { unsubscribe(); resolve() }) })
  const created = await call("providerCreate", { provider: { template: "acp", name: "Custom", env: { API_KEY: "private" } } })
  await notification
  assert.deepEqual(await call("providerDiscoverMcpServers", { providerId: created.id }), { supported: false, candidates: [], warnings: [] })
  await assert.rejects(call("providerDiscoverMcpServers", { providerId: "unregistered-agent" }), /unavailable/u)
  const updated = await call("providerUpdate", { providerId: created.id, changes: { name: "Work", binaryPath: "/usr/local/bin/acp", env: { MODE: "work" } } })
  assert.equal(updated.template, "acp")
  assert.deepEqual((await call("providerList", {})).providers.find(provider => provider.id === created.id), updated)
  if (process.platform !== "win32") {
    // A slow provider probe must leave other management operations available.
    const silent = join(directory, "silent-agent")
    await writeFile(silent, "#!/bin/sh\nsleep 2\n", { mode: 0o700 })
    let settled = false
    const testing = call("providerTest", { provider: { template: "acp", name: "Silent", binaryPath: silent, env: {} } })
      .finally(() => { settled = true })
    assert.equal((await call("providerList", {})).providers.length, 1)
    assert.equal(settled, false)
    await assert.rejects(testing, /closed|exited/u)
  }
  await daemon.close()
  assert.deepEqual(JSON.parse(await readFile(join(directory, "machine", "agent-providers.json"), "utf8")).providers, [updated])
  t.signal.throwIfAborted()
  starting = startDaemon(0, options)
  daemon = await starting
  t.signal.throwIfAborted()
  const reopened = machineCaller(daemon.registrations.current.operations)
  assert.deepEqual((await reopened("providerList", {})).providers, [updated])
  await reopened("providerRemove", { providerId: created.id })
  assert.deepEqual((await reopened("providerList", {})).providers, [])
})
