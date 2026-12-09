import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  patchHostSettings,
  readDefaultShell,
  readHostSettings,
  readHostSettingsSnapshot,
  readWorktreeRoot,
  resetHostSettings,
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
