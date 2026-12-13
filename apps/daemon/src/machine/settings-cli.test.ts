import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { defaultWorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { readDefaultShell, readRemoteAgentSettings, readWorktreePreferences, readWorktreeRoot } from "./host-settings.ts"
import { runSettingsCli } from "./settings-cli.ts"

async function invoke(directory: string, args: string[]): Promise<string> {
  const lines: string[] = []
  await runSettingsCli(args, { directory, log: line => lines.push(line) })
  return lines.join("\n")
}

test("settings CLI gets, sets, and resets remote agent and worktree settings", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-cli-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const customRoot = join(directory, "worktrees")

  const initial = JSON.parse(await invoke(host, [])) as { remoteAgents: Record<string, boolean>; worktrees: Record<string, unknown>; terminal: { defaultShell: string | null } }
  assert.equal(initial.remoteAgents.allowOperate, false)
  assert.deepEqual(initial.worktrees, { root: null, ...defaultWorktreePreferences() })
  assert.deepEqual(initial.terminal, { defaultShell: null })

  await invoke(host, ["set", "remoteAgents.allowOperate", "true"])
  await invoke(host, ["set", "remoteAgents.allowSuperAgent", "true"])
  assert.equal(JSON.parse(await invoke(host, ["get", "remoteAgents.allowOperate"])), true)
  assert.equal((await readRemoteAgentSettings(host)).allowSuperAgent, true)

  await invoke(host, ["reset", "remoteAgents.allowOperate"])
  assert.equal((await readRemoteAgentSettings(host)).allowOperate, false)
  assert.equal((await readRemoteAgentSettings(host)).allowSuperAgent, true)
  await invoke(host, ["reset", "remoteAgents"])
  assert.equal((await readRemoteAgentSettings(host)).allowSuperAgent, false)

  await invoke(host, ["set", "worktrees.root", customRoot])
  assert.equal(await readWorktreeRoot(host), customRoot)
  assert.ok((await stat(customRoot)).isDirectory())

  await invoke(host, ["set", "worktrees.branchNaming", "session"])
  await invoke(host, ["set", "worktrees.cleanup.inactiveDays", "14"])
  await invoke(host, ["set", "worktrees.cleanup.keepLocalChanges", "all"])
  assert.equal((await readWorktreePreferences(host)).branchNaming, "session")
  assert.equal((await readWorktreePreferences(host)).cleanup.inactiveDays, 14)

  await invoke(host, ["reset", "worktrees"])
  assert.equal(await readWorktreeRoot(host), null)
  assert.deepEqual(await readWorktreePreferences(host), defaultWorktreePreferences())

  const customShell = join(directory, "my-shell")
  await writeFile(customShell, "#!/bin/sh\n", { mode: 0o755 })
  if (process.platform !== "win32") await chmod(customShell, 0o755)
  await invoke(host, ["set", "terminal.defaultShell", customShell])
  assert.equal(JSON.parse(await invoke(host, ["get", "terminal.defaultShell"])), customShell)
  assert.equal(await readDefaultShell(host), customShell)
  await invoke(host, ["reset", "terminal.defaultShell"])
  assert.equal(await readDefaultShell(host), null)
})

test("a headless host can allow loopback forwarding without remote read or operate access", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-ports-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const initial = await readRemoteAgentSettings(directory)
  assert.equal(initial.allowPortForwarding, false)
  await writeFile(join(directory, "remote-agent-settings.json"), JSON.stringify({ allowPortForwarding: true }))
  assert.deepEqual(await readRemoteAgentSettings(directory), { ...initial, allowPortForwarding: true })
  await invoke(directory, ["reset", "remoteAgents.allowPortForwarding"])
  assert.deepEqual(await readRemoteAgentSettings(directory), initial)
  await invoke(directory, ["set", "remoteAgents.allowOperate", "true"])
  assert.equal((await readRemoteAgentSettings(directory)).allowPortForwarding, false)
})

test("settings CLI validates input and prints help", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-cli-"))
  context.after(() => rm(directory, { recursive: true, force: true }))

  assert.match(await invoke(directory, ["--help"]), /remoteAgents\.allowOperate/u)
  assert.match(await invoke(directory, ["--help"]), /terminal\.defaultShell/u)
  await assert.rejects(invoke(directory, ["set", "remoteAgents.allowOperate", "yes"]), /expected true or false/u)
  await assert.rejects(invoke(directory, ["set", "worktrees.cleanup.inactiveDays", "0"]), /between 1 and 3650/u)
  await assert.rejects(invoke(directory, ["set", "worktrees.root", "null"]), /reset worktrees\.root/u)
  await assert.rejects(invoke(directory, ["set", "terminal.defaultShell", "null"]), /reset terminal\.defaultShell/u)
  await assert.rejects(invoke(directory, ["set", "remoteAgents.unknown", "true"]), /Unknown setting key/u)
  await assert.rejects(invoke(directory, ["unknown"]), /Unknown settings action/u)
})
