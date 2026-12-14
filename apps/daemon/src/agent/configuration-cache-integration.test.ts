import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { openInMemoryCatalog } from "@deskfleet/native"
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable"
import { AgentProviders } from "../providers/providers.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import { AgentSessions } from "./sessions.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import type { AgentClient, AgentConfig, AgentProvider } from "../acp/connection.ts"
import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { AgentConfiguration } from "@deskfleet/protocol/agent-configuration"

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!ready()) {
    assert.ok(Date.now() < deadline, "Background configuration warmup did not finish")
    await delay(5)
  }
}

test("registration startup and provider edits warm every configured Agent and Workspace", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-config-cache-service-"))
  const catalog = new DaemonCatalog(directory)
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  const workspace = await catalog.native.createWorkspace("Workspace", [{ path: directory }])
  const launches: AgentConfig[] = []
  let closed = 0
  const provider: AgentProvider = {
    id: "codex",
    async connect(config, client) {
      launches.push(config)
      assert.equal(config.authentication, "existing")
      let selected = "first"
      const options = (): SessionConfigOption[] => [{
        id: "model", category: "model", type: "select", name: "Model", currentValue: selected,
        options: ["first", "second"].map(value => ({ value, name: value })),
      }]
      return {
        initialization: { protocolVersion: 1 },
        async newSession(params) {
          assert.deepEqual(params.mcpServers, [])
          assert.equal(params.cwd, config.cwd)
          client.onUpdate({ sessionId: "discovery", update: { sessionUpdate: "available_commands_update", availableCommands: [] } })
          return { sessionId: "discovery", configOptions: options() }
        },
        async setConfigOption(params) { selected = String(params.value); return { configOptions: options() } },
        async prompt() { assert.fail("Warmup must not send a prompt") },
        async resume() { assert.fail("Warmup must not resume a Session") },
        async steer() { assert.fail("Warmup must not steer") },
        async cancel() {},
        async close() { closed++ },
      }
    },
  }
  const providers = new AgentProviders(directory, provider)
  await providers.init()
  const first = await providers.create({ template: "codex", name: "First", inheritShellEnvironment: false, env: { CACHE_TEST_SECRET: "private-setting" } })
  await providers.create({ template: "codex", name: "Second", inheritShellEnvironment: false, env: {} })
  const service = new AgentSessions(catalog, catalog.native, provider, providers)
  await service.init()
  t.after(async () => { await service.close(); await catalog.close(); await rm(directory, { recursive: true, force: true }) })

  service.startConfigurationCache()
  await until(() => closed === 4)
  assert.equal(launches.length, 4)
  assert.deepEqual(new Set(launches.map(value => `${value.name}:${value.cwd}`)), new Set([
    `First:${homedir()}`, `First:${directory}`, `Second:${homedir()}`, `Second:${directory}`,
  ]))
  const params = { provider: first.id, workspaceId: workspace.id, cache: true }
  const configuration = await service.handle("_deskfleet/agent/configuration", params, service.actor()) as AgentConfiguration
  assert.deepEqual(configuration.matrix?.transitions, [{ from: 0, selection: { model: "second" }, to: 1 }])
  assert.equal(configuration.models?.currentValue, "first")
  const selected = await service.handle("_deskfleet/agent/configuration", { ...params, model: "second" }, service.actor()) as AgentConfiguration
  assert.equal(selected.models?.currentValue, "second")
  assert.equal(launches.length, 4, "Warmed configurations do not reconnect on selection")
  assert.ok(!JSON.stringify(selected).includes("private-setting"))
  assert.deepEqual(await service.journal.list(), [])

  await providers.update(first.id, { name: "Changed", inheritShellEnvironment: false, env: {} })
  await until(() => closed === 8)
  const changed = await service.handle("_deskfleet/agent/configuration", params, service.actor()) as AgentConfiguration
  assert.equal(changed.provider.name, "Changed")
  assert.equal(launches.length, 8)

  await catalog.native.updateWorkspace(workspace.id, "Moved", [{ path: tmpdir() }])
  catalog.changed()
  await until(() => closed === 10)
  assert.equal(launches.length, 10, "Only the new Workspace directory needs warming")
  assert.ok(launches.slice(-2).every(value => value.cwd === tmpdir()))
})

test("live model changes recheck only the matching draft directory and keep Session defaults private", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-live-catalog-"))
  const catalog = new DaemonCatalog(directory)
  await catalog.init((_path, name) => openInMemoryCatalog(name))
  const workspace = await catalog.native.createWorkspace("Workspace", [{ path: directory }])
  const probes: string[] = []
  let live!: AgentClient
  let models = ["original"]
  const options = (selected: string): SessionConfigOption[] => [{
    id: "model", category: "model", type: "select", name: "Model", currentValue: selected,
    options: models.map(value => ({ value, name: value })),
  }]
  const provider: AgentProvider = {
    id: "codex",
    async connect(config, client) {
      const draft = config.authentication === "existing"
      if (!draft) live = client
      return {
        initialization: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
        async newSession({ cwd }) {
          if (draft) probes.push(cwd)
          await client.onUpdate({ sessionId: "fixture", update: { sessionUpdate: "available_commands_update", availableCommands: [] } })
          return { sessionId: "fixture", configOptions: options(draft ? "original" : "chosen") }
        },
        async resume() { return { configOptions: options("chosen") } },
        async setConfigOption({ value }) { return { configOptions: options(String(value)) } },
        async prompt() { assert.fail("Discovery must not send prompts") },
        async steer() { assert.fail("Discovery must not steer") },
        async cancel() {},
        async close() {},
      }
    },
  }
  const providers = new AgentProviders(directory, provider)
  await providers.init()
  const configured = await providers.create({ template: "codex", name: "Agent", inheritShellEnvironment: false, env: {} })
  const service = new AgentSessions(catalog, catalog.native, provider, providers, undefined, undefined, new TestAgentQuotas())
  await service.init()
  t.after(async () => { await service.close(); await catalog.close(); await rm(directory, { recursive: true, force: true }) })
  service.startConfigurationCache()
  const target = { workspaceId: workspace.id, provider: configured.id }
  const actor = service.actor()
  const read = () => service.handle("_deskfleet/agent/configuration", { ...target, cache: true, includeMatrix: false }, actor) as Promise<AgentConfiguration>
  await until(() => probes.length === 2)
  assert.equal((await read()).models?.currentValue, "original")

  models = ["original", "chosen"]
  const created = await service.handle("_deskfleet/session/create", { ...target, operationId: randomUUID(), context: "directory" }, actor) as AgentSnapshot
  assert.equal(created.session.error, undefined)
  await until(() => probes.length === 3)
  assert.equal((await read()).models?.currentValue, "original", "A live selection is never a draft default")
  assert.deepEqual((await read()).models?.options.map(choice => choice.id), models)

  const notify = (sessionId: string) => live.onUpdate({ sessionId, update: { sessionUpdate: "config_option_update", configOptions: options("chosen") } })
  live.onSubagentSession!("child")
  models = ["original", "chosen", "child-only"]
  await notify("child")
  models = ["original", "chosen", "added"]
  await notify("fixture")
  await until(() => probes.length === 4)
  assert.deepEqual((await read()).models?.options.map(choice => choice.id), models)
  await notify("fixture")

  const sessionId = created.session.id
  await service.handle("_deskfleet/session/stop", { sessionId, operationId: randomUUID() }, actor)
  models = ["original", "chosen"]
  await service.handle("_deskfleet/session/resume", { sessionId, operationId: randomUUID() }, actor)
  await until(() => probes.length === 5)
  assert.deepEqual((await read()).models?.options.map(choice => choice.id), models)
  assert.deepEqual(probes.slice(2), [directory, directory, directory])

  // A snapshot taken before the move must not evict the new directory or revive the old one.
  const previous = await catalog.native.snapshot()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  t.mock.method(catalog.native, "snapshot", async () => { await pending; return previous }, { times: 1 })
  catalog.changed()
  await catalog.native.updateWorkspace(workspace.id, "Moved", [{ path: tmpdir() }])
  catalog.changed()
  await until(() => probes.length === 6)
  release()
  models = ["original", "chosen", "from-old-directory"]
  await notify("fixture")
  assert.deepEqual((await read()).models?.options.map(choice => choice.id), ["original", "chosen"])
  assert.equal(probes.length, 6, "Signals from the old directory cannot refresh the moved Workspace")

  models = ["original", "chosen"]
  await catalog.native.updateWorkspace(workspace.id, "Workspace", [{ path: directory }])
  catalog.changed()
  await until(() => probes.length === 7)
  await providers.update(configured.id, { name: "Agent", inheritShellEnvironment: false, env: {} })
  await until(() => probes.length === 9)
  models = ["original", "chosen", "from-old-settings"]
  await notify("fixture")
  assert.deepEqual((await read()).models?.options.map(choice => choice.id), ["original", "chosen"])
  assert.equal(probes.length, 9, "A process launched under an earlier revision cannot trigger new discovery")
})
