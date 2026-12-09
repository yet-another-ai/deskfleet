import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import { readDefaultShell, readRemoteAgentSettings, readWorktreePreferences, readWorktreeRoot } from "@deskfleet/daemon/host-settings"
import { defaultWorktreePreferences } from "@deskfleet/protocol/worktree-preferences"
import { HostSettingsController } from "./host-settings-controller.ts"

const directories: string[] = []
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }) })

test("desktop reads and patches unified daemon host settings across all sections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-host-settings-"))
  directories.push(directory)
  const controller = new HostSettingsController(directory)

  const initial = await controller.get()
  expect(initial.values.worktrees.root).toBeNull()
  expect(initial.values.terminal.defaultShell).toBeNull()
  expect(initial.context.defaultWorktreeRoot).toBe(directory)
  expect(Array.isArray(initial.context.availableShells)).toBe(true)

  const customRoot = join(directory, "other-disk")
  const customShell = join(directory, "custom-shell")
  await writeFile(customShell, "#!/bin/sh\n", { mode: 0o755 })
  if (process.platform !== "win32") await chmod(customShell, 0o755)

  const updated = await controller.patch({
    "worktrees.root": customRoot,
    "worktrees.cleanup.settledDays": 0,
    "worktrees.cleanup.keepLocalChanges": "all",
    "remoteAgents.allowSuperAgent": true,
    "terminal.defaultShell": customShell,
  })

  expect(updated.values.worktrees.root).toBe(customRoot)
  expect(updated.values.worktrees.cleanup.settledDays).toBe(0)
  expect(updated.values.worktrees.cleanup.keepLocalChanges).toBe("all")
  expect(updated.values.remoteAgents.allowSuperAgent).toBe(true)
  expect(updated.values.terminal.defaultShell).toBe(customShell)

  expect(await readWorktreeRoot(directory)).toBe(customRoot)
  expect((await readWorktreePreferences(directory)).cleanup.settledDays).toBe(0)
  expect((await readWorktreePreferences(directory)).cleanup.keepLocalChanges).toBe("all")
  expect((await readRemoteAgentSettings(directory)).allowSuperAgent).toBe(true)
  expect(await readDefaultShell(directory)).toBe(customShell)

  const reset = await controller.patch({
    "worktrees.root": null,
    "terminal.defaultShell": null,
  })
  expect(reset.values.worktrees.root).toBeNull()
  expect(reset.values.terminal.defaultShell).toBeNull()
  expect((await readWorktreePreferences(directory)).branchNaming).toBe(defaultWorktreePreferences().branchNaming)
})
