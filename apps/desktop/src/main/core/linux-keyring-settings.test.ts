import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test, vi } from "vitest"
import {
  configureLinuxPasswordStore,
  LinuxKeyringSettingsController,
  type CommandLineLike,
} from "./linux-keyring-settings.ts"
import { DesktopPreferencesStore } from "./preferences-store.ts"

const roots: string[] = []
function tempPreferences(): DesktopPreferencesStore {
  const dir = mkdtempSync(join(tmpdir(), "deskfleet-linux-keyring-"))
  roots.push(dir)
  return new DesktopPreferencesStore(dir)
}

function fakeCommandLine(initial?: Record<string, string>): CommandLineLike & { switches: Map<string, string> } {
  const switches = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    switches,
    hasSwitch: name => switches.has(name),
    getSwitchValue: name => switches.get(name) ?? "",
    appendSwitch: (name, value = "") => { switches.set(name, value) },
  }
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test("non-Linux platforms never modify password-store switches", () => {
  const preferences = tempPreferences()
  writeFileSync(preferences.path, JSON.stringify({ linuxKeyring: { useSystemKeyring: false } }))
  const commandLine = fakeCommandLine()
  expect(configureLinuxPasswordStore({ platform: "win32", preferences, commandLine, env: { DESKFLEET_PASSWORD_STORE: "basic" } })).toEqual({
    appliedUseSystemKeyring: true,
    overriddenExternally: false,
  })
  expect(commandLine.switches.size).toBe(0)
})

test("Linux startup applies basic password-store when persisted preference disables system keyring", () => {
  const preferences = tempPreferences()
  const missingCmd = fakeCommandLine()
  expect(configureLinuxPasswordStore({ platform: "linux", preferences, commandLine: missingCmd })).toEqual({
    appliedUseSystemKeyring: true,
    overriddenExternally: false,
  })
  expect(missingCmd.switches.has("password-store")).toBe(false)

  writeFileSync(preferences.path, JSON.stringify({ linuxKeyring: { useSystemKeyring: false } }))
  const disabledCmd = fakeCommandLine()
  expect(configureLinuxPasswordStore({ platform: "linux", preferences, commandLine: disabledCmd })).toEqual({
    appliedUseSystemKeyring: false,
    overriddenExternally: false,
  })
  expect(disabledCmd.switches.get("password-store")).toBe("basic")
})

test("Linux startup transparently falls back to legacy linux-keyring.json before app.whenReady()", () => {
  const preferences = tempPreferences()
  writeFileSync(join(preferences.directory, "linux-keyring.json"), JSON.stringify({ useSystemKeyring: false }))
  const commandLine = fakeCommandLine()
  expect(configureLinuxPasswordStore({ platform: "linux", preferences, commandLine })).toEqual({
    appliedUseSystemKeyring: false,
    overriddenExternally: false,
  })
  expect(commandLine.switches.get("password-store")).toBe("basic")
})

test("CLI --password-store takes precedence over DESKFLEET_PASSWORD_STORE and saved preference", () => {
  const preferences = tempPreferences()
  writeFileSync(preferences.path, JSON.stringify({ linuxKeyring: { useSystemKeyring: false } }))

  const cliCmd = fakeCommandLine({ "password-store": "gnome-libsecret" })
  expect(configureLinuxPasswordStore({
    platform: "linux",
    preferences,
    commandLine: cliCmd,
    env: { DESKFLEET_PASSWORD_STORE: "basic" },
  })).toEqual({ appliedUseSystemKeyring: true, overriddenExternally: true })
  expect(cliCmd.switches.get("password-store")).toBe("gnome-libsecret")

  const envCmd = fakeCommandLine()
  expect(configureLinuxPasswordStore({
    platform: "linux",
    preferences,
    commandLine: envCmd,
    env: { DESKFLEET_PASSWORD_STORE: "kwallet6" },
  })).toEqual({ appliedUseSystemKeyring: true, overriddenExternally: true })
  expect(envCmd.switches.get("password-store")).toBe("kwallet6")

  const basicEnvCmd = fakeCommandLine()
  expect(configureLinuxPasswordStore({
    platform: "linux",
    preferences: tempPreferences(),
    commandLine: basicEnvCmd,
    env: { DESKFLEET_PASSWORD_STORE: "basic" },
  })).toEqual({ appliedUseSystemKeyring: false, overriddenExternally: true })
  expect(basicEnvCmd.switches.get("password-store")).toBe("basic")

  const warn = vi.fn()
  const invalidEnvCmd = fakeCommandLine()
  expect(configureLinuxPasswordStore({
    platform: "linux",
    preferences,
    commandLine: invalidEnvCmd,
    env: { DESKFLEET_PASSWORD_STORE: "bogus" },
    warn,
  })).toEqual({ appliedUseSystemKeyring: false, overriddenExternally: false })
  expect(warn).toHaveBeenCalledOnce()
  expect(invalidEnvCmd.switches.get("password-store")).toBe("basic")
})

test("corrupt saved preference falls back to system keyring without crashing startup", () => {
  const preferences = tempPreferences()
  writeFileSync(preferences.path, "{not-json")
  const warn = vi.fn()
  const commandLine = fakeCommandLine()
  expect(configureLinuxPasswordStore({ platform: "linux", preferences, commandLine, warn })).toEqual({
    appliedUseSystemKeyring: true,
    overriddenExternally: false,
  })
  expect(warn).toHaveBeenCalledOnce()
  expect(commandLine.switches.has("password-store")).toBe(false)
})

test("controller persists useSystemKeyring and reports restartRequired against applied startup state", () => {
  const preferences = tempPreferences()
  const controller = new LinuxKeyringSettingsController(preferences, true, false)
  expect(controller.get()).toEqual({ useSystemKeyring: true, restartRequired: false, overriddenExternally: false })
  expect(controller.setUseSystemKeyring(false)).toEqual({ useSystemKeyring: false, restartRequired: true, overriddenExternally: false })
  expect(JSON.parse(readFileSync(preferences.path, "utf8"))).toEqual({ linuxKeyring: { useSystemKeyring: false } })
  expect(controller.setUseSystemKeyring(true)).toEqual({ useSystemKeyring: true, restartRequired: false, overriddenExternally: false })

  // After restarting with basic storage applied, reading the saved false value requires no restart.
  controller.setUseSystemKeyring(false)
  const restarted = new LinuxKeyringSettingsController(preferences, false, false)
  expect(restarted.get()).toEqual({ useSystemKeyring: false, restartRequired: false, overriddenExternally: false })
  expect(restarted.setUseSystemKeyring(true)).toEqual({ useSystemKeyring: true, restartRequired: true, overriddenExternally: false })
})

test("CLI or env overrides reflect active backend without falsely requiring a restart", () => {
  const preferences = tempPreferences()
  // Even when preferences.json is missing (default true), an external basic
  // override must report useSystemKeyring=false and restartRequired=false.
  const controller = new LinuxKeyringSettingsController(preferences, false, true)
  expect(controller.get()).toEqual({
    useSystemKeyring: false,
    restartRequired: false,
    overriddenExternally: true,
  })
  expect(() => controller.setUseSystemKeyring(true)).toThrow("--password-store")
})
