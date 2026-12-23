import { once } from "node:events"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { defaultWorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { projectConfigPath, readDefaultShell, readRemoteAgentSettings, readWorktreePreferences, readWorktreeRoot } from "./host-settings.ts"
import { runSettingsCli } from "./settings-cli.ts"

async function invoke(directory: string, args: string[], cwd?: string): Promise<string> {
  const lines: string[] = []
  await runSettingsCli(args, { directory, ...(cwd ? { cwd } : {}), log: line => lines.push(line) })
  return lines.join("\n")
}

test("settings CLI gets, sets, and resets remote agent and worktree settings", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-cli-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const customRoot = join(directory, "worktrees")

  const initial = JSON.parse(await invoke(host, ["--global"])) as { remoteAgents: Record<string, boolean>; worktrees: Record<string, unknown>; terminal: { defaultShell: string | null } }
  assert.equal(initial.remoteAgents.allowOperate, false)
  assert.deepEqual(initial.worktrees, { root: null, ...defaultWorktreePreferences() })
  assert.deepEqual(initial.terminal, { defaultShell: null })

  await invoke(host, ["set", "remoteAgents.allowOperate", "true", "--global"])
  await invoke(host, ["set", "remoteAgents.allowSuperAgent", "true", "--global"])
  assert.equal(JSON.parse(await invoke(host, ["get", "remoteAgents.allowOperate", "--global"])), true)
  assert.equal((await readRemoteAgentSettings(host)).allowSuperAgent, true)

  await invoke(host, ["reset", "remoteAgents.allowOperate", "--global"])
  assert.equal((await readRemoteAgentSettings(host)).allowOperate, false)
  assert.equal((await readRemoteAgentSettings(host)).allowSuperAgent, true)
  await invoke(host, ["reset", "remoteAgents", "--global"])
  assert.equal((await readRemoteAgentSettings(host)).allowSuperAgent, false)

  await invoke(host, ["set", "worktrees.root", customRoot, "--global"])
  assert.equal(await readWorktreeRoot(host), customRoot)
  assert.ok((await stat(customRoot)).isDirectory())

  await invoke(host, ["set", "worktrees.branchNaming", "session", "--global"])
  await invoke(host, ["set", "worktrees.cleanup.inactiveDays", "14", "--global"])
  await invoke(host, ["set", "worktrees.cleanup.keepLocalChanges", "all", "--global"])
  assert.equal((await readWorktreePreferences(host)).branchNaming, "session")
  assert.equal((await readWorktreePreferences(host)).cleanup.inactiveDays, 14)

  await invoke(host, ["reset", "worktrees", "--global"])
  assert.equal(await readWorktreeRoot(host), null)
  assert.deepEqual(await readWorktreePreferences(host), defaultWorktreePreferences())

  const customShell = join(directory, "my-shell")
  await writeFile(customShell, "#!/bin/sh\n", { mode: 0o755 })
  if (process.platform !== "win32") await chmod(customShell, 0o755)
  await invoke(host, ["set", "terminal.defaultShell", customShell, "--global"])
  assert.equal(JSON.parse(await invoke(host, ["get", "terminal.defaultShell", "--global"])), customShell)
  assert.equal(await readDefaultShell(host), customShell)
  await invoke(host, ["reset", "terminal.defaultShell", "--global"])
  assert.equal(await readDefaultShell(host), null)
})

test("a headless host can allow loopback forwarding without remote read or operate access", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-ports-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const initial = await readRemoteAgentSettings(directory)
  assert.equal(initial.allowPortForwarding, false)
  await writeFile(join(directory, "remote-agent-settings.json"), JSON.stringify({ allowPortForwarding: true }))
  assert.deepEqual(await readRemoteAgentSettings(directory), { ...initial, allowPortForwarding: true })
  await invoke(directory, ["reset", "remoteAgents.allowPortForwarding", "--global"])
  assert.deepEqual(await readRemoteAgentSettings(directory), initial)
  await invoke(directory, ["set", "remoteAgents.allowOperate", "true", "--global"])
  assert.equal((await readRemoteAgentSettings(directory)).allowPortForwarding, false)
})

test("settings CLI validates input and prints help", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-cli-"))
  context.after(() => rm(directory, { recursive: true, force: true }))

  assert.match(await invoke(directory, ["--help"]), /remoteAgents\.allowOperate/u)
  assert.match(await invoke(directory, ["--help"]), /terminal\.defaultShell/u)
  await assert.rejects(invoke(directory, ["set", "remoteAgents.allowOperate", "yes", "--global"]), /expected true or false/u)
  await assert.rejects(invoke(directory, ["set", "worktrees.cleanup.inactiveDays", "0", "--global"]), /between 1 and 3650/u)
  await assert.rejects(invoke(directory, ["set", "worktrees.root", "null", "--global"]), /reset worktrees\.root/u)
  await assert.rejects(invoke(directory, ["set", "terminal.defaultShell", "null", "--global"]), /reset terminal\.defaultShell/u)
  await assert.rejects(invoke(directory, ["set", "remoteAgents.unknown", "true", "--global"]), /Unknown setting key/u)
  await assert.rejects(invoke(directory, ["unknown"]), /Unknown settings action/u)
})

test("settings list describes capabilities without reading local files", async () => {
  const entries = JSON.parse(await invoke("", ["list"]))
  assert.equal(new Set(entries.map((d: { key: string }) => d.key)).size, entries.length)
  for (const entry of entries) {
    assert.ok(entry.description)
    assert.equal(typeof entry.projectOverride, "boolean")
    assert.deepEqual(JSON.parse(await invoke("", ["list", entry.key])), [entry])
  }
  assert.equal(JSON.parse(await invoke("", ["list", "worktrees.cleanup"])).length, 9)
  assert.equal(JSON.parse(await invoke("", ["list", "worktrees.cleanup.removableArtifacts"]))[0].projectOverride, true)
  assert.equal(JSON.parse(await invoke("", ["list", "worktrees.cleanup.removableArtifacts"]))[0].kind, "string-list")
  assert.equal(JSON.parse(await invoke("", ["list", "remoteAgents.allowRead"]))[0].remoteWritable, false)
  assert.equal(JSON.parse(await invoke("", ["list", "remoteAgents.allowRead"]))[0].projectOverride, false)
  assert.equal(JSON.parse(await invoke("", ["list", "worktrees.cleanup.keepLocalChanges"]))[0].projectOverride, false)
  assert.equal(JSON.parse(await invoke("", ["list", "worktrees.branchNaming"]))[0].projectOverride, true)
  assert.equal(JSON.parse(await invoke("", ["list", "agentProviders"]))[0].remoteWritable, true)
  await assert.rejects(invoke("", ["set", "appearance.theme", "light"]), /Catalog only/)
  await assert.rejects(invoke("", ["list", "missing"]), /Unknown setting/)
  await assert.rejects(invoke("", ["reset", "worktrees", "--team-id", "t", "--machine-id", "m"]), /Target flags/)
  await assert.rejects(invoke("", ["get", "agentProviders", "--machine-id", "m"]), /--team-id/)
  await assert.rejects(invoke("", ["get", "mcpServers", "--team-id", "t"]), /--machine-id/)
  await assert.rejects(invoke("", ["get", "agentProviders", "--team-id", "t", "--machine-id", "m", "--global"]), /cannot be combined/)
})

test("settings CLI defaults to project overrides and enforces privilege guards", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-project-cli-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const repo = join(directory, "repo")
  const nested = join(repo, "packages", "app")
  await mkdir(host, { recursive: true })
  await mkdir(nested, { recursive: true })
  await mkdir(join(repo, ".git"), { recursive: true })

  assert.equal(JSON.parse(await invoke(host, ["set", "worktrees.branchNaming", "session"], nested)), "session")
  assert.equal(JSON.parse(await invoke(host, ["set", "worktrees.cleanup.inactiveDays", "10"], nested)), 10)
  assert.deepEqual(JSON.parse(await invoke(host, ["set", "worktrees.cleanup.removableArtifacts", "target, node_modules"], nested)), ["target", "node_modules"])
  assert.deepEqual(JSON.parse(await invoke(host, ["get", "worktrees.cleanup.removableArtifacts"], nested)), ["target", "node_modules"])
  assert.deepEqual(JSON.parse(await invoke(host, ["get", "worktrees.cleanup.removableArtifacts", "--global"], nested)), [])
  assert.deepEqual(JSON.parse(await invoke(host, ["set", "worktrees.cleanup.removableArtifacts", '["dist","apps/web/.next"]'], nested)), ["dist", "apps/web/.next"])
  await assert.rejects(invoke(host, ["set", "worktrees.cleanup.removableArtifacts", "../outside"], nested), /'\.' or '\.\.'/u)
  assert.ok((await stat(projectConfigPath(repo))).isFile())
  assert.equal(JSON.parse(await invoke(host, ["get", "worktrees.branchNaming"], nested)), "session")
  assert.equal(JSON.parse(await invoke(host, ["get", "worktrees.branchNaming", "--global"], nested)), "semantic")

  await assert.rejects(
    invoke(host, ["set", "remoteAgents.allowOperate", "true"], nested),
    /Use --global/u,
  )
  await assert.rejects(
    invoke(host, ["set", "worktrees.cleanup.keepLocalChanges", "none"], nested),
    /Use --global/u,
  )
  await assert.rejects(
    invoke(host, ["reset", "remoteAgents.allowOperate"], nested),
    /Use --global/u,
  )

  assert.equal(JSON.parse(await invoke(host, ["reset", "worktrees.branchNaming"], nested)), "semantic")
})

test("registration CLI scopes management requests and suppresses secrets", async context => {
  const { createServer } = await import("node:http")
  const requests: Array<{ path: string; auth?: string; method: string; params: unknown }> = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const { method, params } = JSON.parse(body)
    requests.push({ path: req.url!, auth: req.headers.authorization, method, params })
    const item = { id: "p", name: "test", env: { KEY: "secret" }, headers: { Authorization: "secret" } }
    if (method === "providerRemove") { res.writeHead(403); res.end("secret"); return }
    res.end(JSON.stringify(method === "mcpServerList" ? { servers: [item] } : item))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  context.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  const env = { DESKFLEET_SERVER_URL: `http://127.0.0.1:${address.port}`, DESKFLEET_API_TOKEN: "token" }
  const run = async (args: string[], body = "") => {
    let output = ""
    async function* input() { yield body }
    await runSettingsCli([...args, "--machine-id", "machine", "--team-id", "team"], { env, input: input(), log: line => { output = line } })
    return JSON.parse(output)
  }
  const changes = { name: "test", env: { KEY: "secret" } }
  const summary = { id: "p", name: "test" }
  assert.deepEqual(await run(["set", "agentProviders", "p"], JSON.stringify(changes)), summary)
  assert.deepEqual(requests[0], { path: "/api/teams/team/machines/machine/rpc", auth: "Bearer token", method: "providerUpdate", params: { providerId: "p", changes } })
  assert.deepEqual(await run(["get", "mcpServers"]), [summary])
  await assert.rejects(run(["remove", "agentProviders", "p"]), { message: "providerRemove failed (HTTP 403)" })
  await assert.rejects(run(["create", "agentProviders"], "secret"), { message: "Expected a JSON object on stdin" })
  assert.deepEqual(await run(["create", "agentProviders"], JSON.stringify({ ...changes, template: "codex" })), summary)
  const serverInput = { name: "test", enabled: true, transport: "http", url: "https://example.org", headers: { Authorization: "secret" } }
  assert.deepEqual(await run(["set", "mcpServers", "p"], JSON.stringify(serverInput)), summary)
  assert.deepEqual(requests[4]?.params, { serverId: "p", changes: serverInput })
  assert.deepEqual(await run(["remove", "mcpServers", "p"]), { removed: "p" })
  assert.equal(requests.length, 6)
})
