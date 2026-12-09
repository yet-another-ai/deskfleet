import assert from "node:assert/strict"
import test from "node:test"
import {
  applyHostSettingsPatch,
  defaultHostSettings,
  getHostSettingValue,
  HOST_SETTING_BY_KEY,
  HOST_SETTING_DEFINITIONS,
  parseHostSettingCliValue,
  validateHostSettingsPatch,
  validateHostSettingValue,
} from "./host-settings.ts"

test("defaultHostSettings builds the complete daemon settings tree from the definition table", () => {
  const defaults = defaultHostSettings()
  for (const definition of HOST_SETTING_DEFINITIONS) {
    assert.equal(getHostSettingValue(defaults, definition.key), definition.defaultValue)
    assert.equal(HOST_SETTING_BY_KEY[definition.key], definition)
  }
  assert.equal(defaults.remoteAgents.allowOperate, false)
  assert.equal(defaults.worktrees.root, null)
  assert.equal(defaults.worktrees.branchNaming, "semantic")
  assert.equal(defaults.worktrees.cleanup.inactiveDays, 5)
  assert.equal(defaults.terminal.defaultShell, null)
})

test("validateHostSettingsPatch and applyHostSettingsPatch validate keys and constraints", () => {
  const defaults = defaultHostSettings()
  const updated = applyHostSettingsPatch(defaults, {
    "remoteAgents.allowSuperAgent": true,
    "worktrees.branchNaming": "session",
    "worktrees.cleanup.settledDays": 0,
    "terminal.defaultShell": "/bin/zsh",
  })
  assert.equal(updated.remoteAgents.allowSuperAgent, true)
  assert.equal(updated.worktrees.branchNaming, "session")
  assert.equal(updated.worktrees.cleanup.settledDays, 0)
  assert.equal(updated.terminal.defaultShell, "/bin/zsh")
  assert.equal(defaults.terminal.defaultShell, null, "applyHostSettingsPatch does not mutate the original tree")

  assert.throws(() => validateHostSettingsPatch({ "unknown.key": true }), /Unrecognized key/u)
  assert.throws(() => validateHostSettingValue("worktrees.cleanup.inactiveDays", 0), /between 1 and 3650/u)
  assert.throws(() => validateHostSettingValue("worktrees.branchNaming", "custom"), /expected one of/u)
  assert.throws(() => validateHostSettingValue("terminal.defaultShell", "zsh"), /absolute executable path/u)
  assert.throws(() => validateHostSettingValue("terminal.defaultShell", "/bin/zsh\0"), /absolute executable path/u)
  assert.equal(validateHostSettingValue("terminal.defaultShell", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "C:\\Program Files\\PowerShell\\7\\pwsh.exe")
  assert.equal(validateHostSettingValue("terminal.defaultShell", null), null)
})

test("parseHostSettingCliValue parses booleans, integers, enums, and nullable paths", () => {
  assert.equal(parseHostSettingCliValue("remoteAgents.allowOperate", "true"), true)
  assert.throws(() => parseHostSettingCliValue("remoteAgents.allowOperate", "yes"), /expected true or false/u)
  assert.equal(parseHostSettingCliValue("worktrees.cleanup.inactiveDays", "14"), 14)
  assert.throws(() => parseHostSettingCliValue("worktrees.cleanup.inactiveDays", "0"), /between 1 and 3650/u)
  assert.throws(() => parseHostSettingCliValue("worktrees.root", "null"), /reset worktrees\.root/u)
  assert.throws(() => parseHostSettingCliValue("terminal.defaultShell", "null"), /reset terminal\.defaultShell/u)
  assert.equal(parseHostSettingCliValue("terminal.defaultShell", "/bin/bash"), "/bin/bash")
})
