import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  hostConfigPath,
  patchHostSettings,
  patchProjectConfig,
  projectConfigPath,
  readDefaultShell,
  readEffectiveHostSettings,
  readHostSettings,
  readHostSettingsSnapshot,
  readProjectConfig,
  readWorktreeRoot,
  resetHostSettings,
  resetProjectConfig,
  writeTerminalSettings,
  writeWorktreeRoot,
} from "./host-settings.ts"

test("worktree storage preferences persist, create the selected directory, and reset to the default", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-worktree-settings-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const root = join(directory, "other disk", "worktrees")
  assert.equal(await readWorktreeRoot(host), null)
  await writeWorktreeRoot(host, root)
  assert.equal(await readWorktreeRoot(host), root)
  assert.ok((await stat(root)).isDirectory())
  await writeWorktreeRoot(host, null)
  assert.equal(await readWorktreeRoot(host), null)
  await stat(root)
})

test("invalid or inaccessible storage preferences do not overwrite the saved root", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-worktree-settings-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, "worktrees")
  await writeWorktreeRoot(directory, root)
  for (const value of ["", "relative/path", "~/worktrees", `${root}\0`, 1, undefined]) {
    await assert.rejects(writeWorktreeRoot(directory, value as string), /absolute directory path/u)
  }
  const file = join(directory, "file")
  await writeFile(file, "keep")
  await assert.rejects(writeWorktreeRoot(directory, file))
  assert.equal(await readFile(file, "utf8"), "keep")
  assert.equal(await readWorktreeRoot(directory), root)
})

test("a malformed settings file is reported instead of falling back to the home directory", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-worktree-settings-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(directory, { recursive: true })
  for (const value of ["{", "null", "{}", '{"root":"relative"}', '{"root":false}']) {
    await writeFile(join(directory, "worktree-settings.json"), value)
    await assert.rejects(readWorktreeRoot(directory))
  }
})

test("terminal default shell validates executable files and persists via unified host settings", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-terminal-settings-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const shellFile = join(directory, "custom-shell")
  await writeFile(shellFile, "#!/bin/sh\nexec /bin/sh \"$@\"\n", { mode: 0o755 })
  if (process.platform !== "win32") await chmod(shellFile, 0o755)

  assert.equal(await readDefaultShell(host), null)
  const patched = await patchHostSettings(host, {
    "terminal.defaultShell": shellFile,
    "remoteAgents.allowSuperAgent": true,
    "worktrees.cleanup.inactiveDays": 10,
  })
  assert.equal(patched.terminal.defaultShell, shellFile)
  assert.equal(patched.remoteAgents.allowSuperAgent, true)
  assert.equal(patched.worktrees.cleanup.inactiveDays, 10)
  assert.equal(await readDefaultShell(host), shellFile)

  const snapshot = await readHostSettingsSnapshot(host, { defaultWorktreeRoot: join(directory, "default-wt") })
  assert.equal(snapshot.values.terminal.defaultShell, shellFile)
  assert.equal(snapshot.context.defaultWorktreeRoot, join(directory, "default-wt"))
  assert.ok(Array.isArray(snapshot.context.availableShells))

  await assert.rejects(writeTerminalSettings(host, { defaultShell: join(directory, "missing-shell") }), /does not exist/u)
  await assert.rejects(writeTerminalSettings(host, { defaultShell: directory }), /executable file/u)
  if (process.platform !== "win32") {
    const nonExec = join(directory, "non-exec")
    await writeFile(nonExec, "#!/bin/sh\n", { mode: 0o644 })
    await chmod(nonExec, 0o644)
    await assert.rejects(writeTerminalSettings(host, { defaultShell: nonExec }), /not executable/u)
  }

  const reset = await resetHostSettings(host, "terminal")
  assert.equal(reset.terminal.defaultShell, null)
  assert.equal((await readHostSettings(host)).terminal.defaultShell, null)
  assert.equal((await readHostSettings(host)).remoteAgents.allowSuperAgent, true)
})

test("legacy split files are read transparently and safely migrated into config.json without deleting originals", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-settings-migrate-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const customRoot = join(directory, "wt-root")
  await mkdir(host, { recursive: true })
  await mkdir(customRoot, { recursive: true })

  await writeFile(join(host, "remote-agent-settings.json"), JSON.stringify({ allowPortForwarding: true }))
  await writeFile(join(host, "worktree-settings.json"), JSON.stringify({ root: customRoot }))
  await writeFile(join(host, "worktree-preferences.json"), JSON.stringify({
    branchNaming: "session",
    cleanup: {
      archived: true, merged: false, inactive: true, inactiveDays: 12,
      settled: true, settledDays: 3, unchanged: false, keepLocalChanges: "all",
    },
  }))

  const loaded = await readHostSettings(host)
  assert.equal(loaded.remoteAgents.allowPortForwarding, true)
  assert.equal(loaded.remoteAgents.allowOperate, false)
  assert.equal(loaded.worktrees.root, customRoot)
  assert.equal(loaded.worktrees.branchNaming, "session")
  assert.equal(loaded.worktrees.cleanup.inactiveDays, 12)

  const updated = await patchHostSettings(host, { "worktrees.cleanup.inactiveDays": 15 })
  assert.equal(updated.remoteAgents.allowPortForwarding, true)
  assert.equal(updated.worktrees.root, customRoot)
  assert.equal(updated.worktrees.branchNaming, "session")
  assert.equal(updated.worktrees.cleanup.inactiveDays, 15)

  const unifiedRaw = JSON.parse(await readFile(hostConfigPath(host), "utf8")) as Record<string, unknown>
  assert.ok(unifiedRaw.remoteAgents && unifiedRaw.worktrees && unifiedRaw.terminal)
  // Legacy files remain intact as safe backups.
  assert.ok((await stat(join(host, "worktree-preferences.json"))).isFile())
  assert.deepEqual(await readHostSettings(host), updated)
})

test("project config merges allowed overrides and blocks privilege escalation", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-project-config-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const repo = join(directory, "repo")
  await mkdir(repo, { recursive: true })

  await patchHostSettings(host, {
    "worktrees.cleanup.keepLocalChanges": "all",
    "remoteAgents.allowOperate": false,
  })
  await patchProjectConfig(repo, {
    "worktrees.branchNaming": "session",
    "worktrees.cleanup.inactiveDays": 10,
  })

  const projectRaw = JSON.parse(await readFile(projectConfigPath(repo), "utf8")) as Record<string, unknown>
  assert.equal("remoteAgents" in projectRaw, false)
  assert.deepEqual(await readProjectConfig(repo), {
    "worktrees.branchNaming": "session",
    "worktrees.cleanup.inactiveDays": 10,
  })

  const effective = await readEffectiveHostSettings(host, repo)
  assert.equal(effective.worktrees.branchNaming, "session")
  assert.equal(effective.worktrees.cleanup.inactiveDays, 10)
  assert.equal(effective.worktrees.cleanup.keepLocalChanges, "all")
  assert.equal(effective.remoteAgents.allowOperate, false)

  const nested = join(repo, "packages", "nested")
  await mkdir(nested, { recursive: true })
  assert.equal((await readEffectiveHostSettings(host, nested)).worktrees.branchNaming, "session")

  await assert.rejects(
    patchProjectConfig(repo, { "remoteAgents.allowOperate": true }),
    /cannot be overridden by project config/u,
  )
  await assert.rejects(
    patchProjectConfig(repo, { "worktrees.cleanup.keepLocalChanges": "none" }),
    /cannot be overridden by project config/u,
  )

  await resetProjectConfig(repo, "worktrees.branchNaming")
  assert.equal((await readEffectiveHostSettings(host, repo)).worktrees.branchNaming, "semantic")

  await writeFile(projectConfigPath(repo), JSON.stringify({ remoteAgents: { allowOperate: true } }))
  await assert.rejects(readEffectiveHostSettings(host, repo), /cannot be overridden by project config/u)
})

test("untrusted workspaces ignore project config overrides that could escalate cleanup", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-project-untrusted-"))
  context.after(() => rm(directory, { recursive: true, force: true }))
  const host = join(directory, "daemon")
  const repo = join(directory, "repo")
  await mkdir(repo, { recursive: true })

  await patchHostSettings(host, {
    "worktrees.cleanup.settledDays": 6,
    "worktrees.cleanup.removableArtifacts": [],
    "worktrees.cleanup.keepLocalChanges": "all",
  })
  await patchProjectConfig(repo, {
    "worktrees.cleanup.settled": true,
    "worktrees.cleanup.settledDays": 0,
    "worktrees.cleanup.removableArtifacts": ["notes", "target"],
    "worktrees.branchNaming": "session",
  })

  const trusted = await readEffectiveHostSettings(host, repo, { workspaceTrusted: true })
  assert.equal(trusted.worktrees.cleanup.settledDays, 0)
  assert.deepEqual(trusted.worktrees.cleanup.removableArtifacts, ["notes", "target"])
  assert.equal(trusted.worktrees.branchNaming, "session")
  assert.equal(trusted.worktrees.cleanup.keepLocalChanges, "all")

  const untrusted = await readEffectiveHostSettings(host, repo, { workspaceTrusted: false })
  assert.equal(untrusted.worktrees.cleanup.settledDays, 6)
  assert.deepEqual(untrusted.worktrees.cleanup.removableArtifacts, [])
  assert.equal(untrusted.worktrees.branchNaming, "semantic")
  assert.equal(untrusted.worktrees.cleanup.keepLocalChanges, "all")

  // keepLocalChanges remains host-only even when a project file tries to weaken it.
  await writeFile(projectConfigPath(repo), JSON.stringify({
    worktrees: { cleanup: { keepLocalChanges: "none", settledDays: 0, removableArtifacts: ["notes"] } },
  }))
  await assert.rejects(readEffectiveHostSettings(host, repo, { workspaceTrusted: true }), /cannot be overridden by project config/u)
  const stillProtected = await readEffectiveHostSettings(host, repo, { workspaceTrusted: false })
  assert.equal(stillProtected.worktrees.cleanup.keepLocalChanges, "all")
  assert.equal(stillProtected.worktrees.cleanup.settledDays, 6)
  assert.deepEqual(stillProtected.worktrees.cleanup.removableArtifacts, [])
})
