import assert from "node:assert/strict"
import test from "node:test"
import {
  applyHostSettingsPatch,
  defaultHostSettings,
  getHostSettingValue,
  HOST_SETTING_BY_KEY,
  HOST_SETTING_DEFINITIONS,
  mergeHostAndProjectSettings,
  parseHostSettingCliValue,
  parseHostSettingsConfigFile,
  PROJECT_OVERRIDE_SETTING_KEYS,
  validateHostSettingsPatch,
  validateHostSettingValue,
  validateProjectConfig,
} from "./host-settings.ts"
import { SETTINGS_CATALOG } from "./settings-catalog.ts"

test("defaultHostSettings builds the complete daemon settings tree from the definition table", () => {
  const defaults = defaultHostSettings()
  for (const definition of HOST_SETTING_DEFINITIONS) {
    assert.deepEqual(getHostSettingValue(defaults, definition.key), definition.defaultValue)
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

test("project config validation and merge enforce privilege boundaries", () => {
  const host = applyHostSettingsPatch(defaultHostSettings(), {
    "remoteAgents.allowOperate": false,
    "worktrees.cleanup.keepLocalChanges": "all",
  })
  const projectPatch = validateProjectConfig({
    worktrees: {
      branchNaming: "session",
      cleanup: {
        inactiveDays: 10,
      },
    },
  })
  const merged = mergeHostAndProjectSettings(host, projectPatch)
  assert.equal(merged.worktrees.branchNaming, "session")
  assert.equal(merged.worktrees.cleanup.inactiveDays, 10)
  assert.equal(merged.worktrees.cleanup.keepLocalChanges, "all")
  assert.equal(merged.remoteAgents.allowOperate, false)

  for (const forbidden of [
    { remoteAgents: { allowOperate: true } },
    { remoteAgents: { allowRead: true } },
    { worktrees: { root: "/tmp/evil" } },
    { worktrees: { cleanup: { keepLocalChanges: "none" } } },
    { terminal: { defaultShell: "/bin/sh" } },
  ]) {
    assert.throws(() => validateProjectConfig(forbidden), /cannot be overridden by project config/u)
  }
  assert.throws(() => validateProjectConfig({ agentProviders: [] }), /Unknown setting key/u)
  assert.throws(() => parseHostSettingsConfigFile({ unknownSection: {} }), /Unknown setting key/u)
  assert.throws(() => mergeHostAndProjectSettings(host, { "remoteAgents.allowOperate": true }), /cannot be overridden by project config/u)
  assert.ok(PROJECT_OVERRIDE_SETTING_KEYS.includes("worktrees.branchNaming"))
  assert.ok(!PROJECT_OVERRIDE_SETTING_KEYS.includes("worktrees.cleanup.keepLocalChanges"))
})

test("settings catalog declares metadata for all settings", () => {
  const keys = SETTINGS_CATALOG.map(entry => entry.key)
  assert.equal(new Set(keys).size, keys.length)
  for (const expected of [
    "desktop.privacyScreen",
    "client.promptSnippets",
    "scheduledTasks",
    "superAgent.followUp.takeoverAllSessions",
    "desktop.windowsDesktopService.enabled",
    "client.telemetryConsent",
  ]) {
    assert.ok(keys.includes(expected), `Expected catalog entry: ${expected}`)
  }
  for (const entry of SETTINGS_CATALOG) {
    assert.ok(entry.description.length > 0)
    assert.ok(typeof entry.kind === "string")
    assert.equal(typeof entry.cliWritable, "boolean")
    assert.equal(typeof entry.remoteWritable, "boolean")
    assert.equal(typeof entry.projectOverride, "boolean")
    assert.ok("defaultValue" in entry)
  }
})
