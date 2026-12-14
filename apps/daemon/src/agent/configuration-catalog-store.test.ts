import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { agentConfiguration, type AgentConfigurationMatrix } from "@deskfleet/protocol/agent-configuration"
import { cachedAgentConfiguration } from "@deskfleet/protocol/agent-configuration-matrix"
import { AgentConfigurationCatalogStore } from "./configuration-catalog-store.ts"

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "df-catalog-"))
  const store = new AgentConfigurationCatalogStore(directory)
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }) })
  return { directory, cache: join(directory, "agent-configuration-cache"), store }
}

function draft(model: string, effort: string, available = ["one", "two"]) {
  const _meta = { token: "private-metadata" }
  return agentConfiguration([
    {
      id: "model", category: "model", type: "select", name: "Model", currentValue: model, _meta,
      options: [{ group: "group", name: "Model group", _meta, options: available.map(value => ({ value, name: value, _meta })) }],
    },
    {
      id: "effort", category: "thought_level", type: "select", name: "Effort", currentValue: effort,
      options: [{ value: effort, name: effort, description: "Reasoning", _meta }],
    },
    { id: "fast", type: "boolean", name: "Fast", currentValue: model === "two", _meta },
  ], { id: "demo", name: "Demo" }, { image: true }, {
    commands: [{ name: "private-command", description: "local" }],
    skills: [{ id: "private-skill", invocation: "$local", name: "skill", description: "local" }],
  })
}

function matrix(): AgentConfigurationMatrix {
  return {
    configurations: [draft("one", "low"), draft("two", "high"), draft("two", "private-effort")],
    transitions: [
      { from: 0, selection: { model: "two" }, to: 1 },
      { from: 1, selection: { reasoningEffort: "private-effort" }, to: 2 },
      { from: 0, selection: { model: "two", reasoningEffort: "private-effort" }, to: 2 },
    ],
    complete: true,
  }
}

test("a restart retains only the default catalog and direct model choices, without launch or composer metadata", async t => {
  const { directory, cache, store } = await fixture(t)
  const key = JSON.stringify(["demo", "/private-path", { TOKEN: "private-token" }])
  const source = matrix()
  Object.assign(source.configurations[0]!, { sessionId: "private-session", credentials: "private-credentials" })
  const saving = store.save(key, source)
  source.configurations.length = 0
  await store.close()
  await saving
  const files = await readdir(cache)
  assert.equal(files.length, 1)
  assert.match(files[0]!, /^[a-f0-9]{64}\.json$/u)
  const path = join(cache, files[0]!)
  if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600)
  const text = await readFile(path, "utf8")
  assert.doesNotMatch(text, /private-|_meta|commands|skills|sessionId|credentials/)
  assert.equal(text.split("Model group").length, 2, "The shared model list is stored once")

  const restarted = new AgentConfigurationCatalogStore(directory)
  assert.equal(await restarted.read(key + "-other"), undefined)
  const found = await restarted.read(key)
  assert.ok(found)
  assert.equal(found.complete, false)
  assert.equal(found.configurations.length, 2)
  assert.equal(found.configurations[0]?.models?.currentValue, "one")
  assert.deepEqual(found.configurations[0]?.promptCapabilities, { image: true })
  assert.deepEqual(found.transitions, [{ from: 0, selection: { model: "two" }, to: 1 }])
  const selected = cachedAgentConfiguration(found, undefined, { model: "two" })
  assert.deepEqual(selected?.models?.options.map(item => item.id), ["one", "two"])
  assert.equal(selected?.models?.currentValue, "two")
  assert.equal(selected?.reasoningEfforts?.currentValue, "high")
  assert.equal(selected?.configOptions?.find(item => item.id === "fast")?.currentValue, true)
  await restarted.close()
})

test("a model-specific catalog can replace the available choices without changing the defaults", async t => {
  const { store } = await fixture(t)
  const source = matrix()
  source.configurations[1] = draft("two", "high", ["two", "three"])
  await store.save("demo", source)
  const found = await store.read("demo")
  assert.deepEqual(found?.configurations.map(state => state.models?.options.map(choice => choice.id)), [["one", "two"], ["two", "three"]])
})

test("queued invalidation fences earlier writes and close drains later ones", async t => {
  const { store, directory } = await fixture(t)
  void store.save("old", matrix())
  void store.clear()
  void store.save("new", matrix())
  await store.close()
  const restarted = new AgentConfigurationCatalogStore(directory)
  assert.equal(await restarted.read("old"), undefined)
  assert.ok(await restarted.read("new"))
  await restarted.close()
})

test("missing, malformed, invalid, oversized and inaccessible cache files fall back to discovery", async t => {
  const { cache, store } = await fixture(t)
  assert.equal(await store.read("key"), undefined)
  await store.save("key", matrix())
  const path = join(cache, (await readdir(cache))[0]!)
  const text = await readFile(path, "utf8")
  for (const bad of [
    "{", text.replace('"value":"one"', '"value":false'), text.replace('"model":"two"', '"model":"unknown"'),
    text.replace('"id":"fast"', '"id":"model"'),
    text + " ".repeat(512 * 1024),
  ]) {
    await writeFile(path, bad)
    assert.equal(await store.read("key"), undefined)
  }
  const invalid = new AgentConfigurationCatalogStore(path)
  await invalid.save("demo", matrix())
  assert.equal(await invalid.read("demo"), undefined)
  await invalid.clear()
  await invalid.close()
  await store.save("key", matrix())
  assert.ok(await store.read("key"))
})

test("cached transitions and retained contexts have independent bounds", async t => {
  const { store, cache, directory } = await fixture(t)
  const names = Array.from({ length: 70 }, (_, i) => String(i))
  await store.save("large", {
    configurations: names.map(model => draft(model, "low", names)),
    transitions: names.slice(1).map((model, i) => ({ from: 0, selection: { model }, to: i + 1 })),
    complete: false,
  })
  const found = await store.read("large")
  assert.equal(found?.transitions.length, 64)
  assert.equal(found?.configurations[0]?.models?.options.length, names.length)
  const source = matrix()
  for (let i = 0; i < 129; i++) void store.save(String(i), source)
  await store.close()
  assert.ok((await readdir(cache)).length <= 128)
  assert.ok(await new AgentConfigurationCatalogStore(directory).read("128"))
})
