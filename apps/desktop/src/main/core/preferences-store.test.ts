import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import { DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettings } from "@deskfleet/client/appearance"
import {
  DESKTOP_PREFERENCES_FILE,
  DesktopPreferencesStore,
  InvalidDesktopPreferencesError,
} from "./preferences-store.ts"

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "deskfleet-preferences-"))
  directories.push(directory)
  return { directory, store: new DesktopPreferencesStore(directory) }
}

test("fresh directory returns defaults without creating preferences.json", () => {
  const { directory, store } = fixture()
  expect(store.migrateLegacy()).toBe(false)
  expect(store.get("keepAwake")).toEqual({ agent: false, remoteControl: false })
  expect(store.get("privacyScreen")).toEqual({ enabled: false })
  expect(store.get("localAgent")).toEqual({ enabled: true })
  expect(store.get("notifications")).toEqual({ enabled: true, taskCompleted: true, taskNeedsInput: true })
  expect(store.get("appearance")).toEqual(DEFAULT_APPEARANCE_SETTINGS)
  expect(store.get("updates")).toEqual({ enabled: true, pauseOnMetered: true, installOnQuit: true })
  expect(store.get("onboarding")).toBeUndefined()
  expect(store.get("linuxKeyring")).toEqual({ useSystemKeyring: true })
  expect(store.get("miniWindows.remoteControl")).toBeUndefined()
  expect(store.get("miniWindows.transfer")).toBeUndefined()
  expect(existsSync(join(directory, DESKTOP_PREFERENCES_FILE))).toBe(false)
})

test("migrates all valid legacy files atomically into preferences.json while retaining originals", () => {
  const { directory, store } = fixture()
  const legacy: Record<string, unknown> = {
    "keep-awake.json": { enabled: true },
    "privacy-screen.json": { enabled: true },
    "settings.json": { localAgentEnabled: false },
    "notifications.json": { enabled: false, taskCompleted: true, taskNeedsInput: false },
    "appearance.json": { language: "ja-JP", theme: "dark", interfaceFont: "Arial, sans-serif", terminalFont: '"Cascadia Code", monospace' },
    "updates.json": { enabled: false },
    "onboarding.json": { flow: "machine-control", step: "complete" },
    "linux-keyring.json": { useSystemKeyring: false },
    "remote-control-mini-window.json": { x: 100, y: 120 },
    "transfer-mini-window.json": { x: 300, y: 400 },
  }
  for (const [name, value] of Object.entries(legacy)) writeFileSync(join(directory, name), JSON.stringify(value))

  expect(store.migrateLegacy()).toBe(true)
  expect(store.migrateLegacy()).toBe(false)

  expect(JSON.parse(readFileSync(store.path, "utf8"))).toEqual({
    keepAwake: { agent: true, remoteControl: true },
    privacyScreen: { enabled: true },
    localAgent: { enabled: false },
    notifications: { enabled: false, taskCompleted: true, taskNeedsInput: false },
    appearance: { ...DEFAULT_APPEARANCE_SETTINGS, language: "ja-JP", theme: "dark", interfaceFont: "Arial, sans-serif", terminalFont: '"Cascadia Code", monospace' },
    updates: { enabled: false, pauseOnMetered: true, installOnQuit: true },
    onboarding: { flow: "machine-control", step: "complete" },
    linuxKeyring: { useSystemKeyring: false },
    miniWindows: { remoteControl: { x: 100, y: 120 }, transfer: { x: 300, y: 400 } },
  })
  for (const name of Object.keys(legacy)) expect(existsSync(join(directory, name))).toBe(true)
})

test("preferences.json takes precedence over retained legacy files and merges sibling sections on write", () => {
  const { directory, store } = fixture()
  writeFileSync(join(directory, "keep-awake.json"), JSON.stringify({ enabled: true }))
  writeFileSync(join(directory, "privacy-screen.json"), JSON.stringify({ enabled: true }))
  writeFileSync(join(directory, "transfer-mini-window.json"), JSON.stringify({ x: 50, y: 60 }))
  writeFileSync(store.path, JSON.stringify({ keepAwake: { agent: false, remoteControl: false } }))

  expect(store.get("keepAwake")).toEqual({ agent: false, remoteControl: false })
  expect(store.get("privacyScreen")).toEqual({ enabled: true })

  store.set("miniWindows.remoteControl", { x: 10, y: 20 })
  expect(JSON.parse(readFileSync(store.path, "utf8"))).toEqual({
    keepAwake: { agent: false, remoteControl: false },
    privacyScreen: { enabled: true },
    miniWindows: { transfer: { x: 50, y: 60 }, remoteControl: { x: 10, y: 20 } },
  })
})

test.each(["zh-cmn-Hans-CN", "ja-JP"] as const)("appearance persists %s, text scale, and isolated nested color objects across restarts", language => {
  const { directory, store } = fixture()
  const selected: AppearanceSettings = {
    ...DEFAULT_APPEARANCE_SETTINGS,
    language, theme: "dark", interfaceTextScale: 150, interfaceFont: '"Segoe UI", sans-serif',
    terminalFont: '"Cascadia Code", "Noto Sans Mono CJK SC", monospace',
    terminalLigatures: true, terminalTheme: "dracula", terminalColors: { background: "#123456" },
    terminalSeparateThemes: true, terminalLightTheme: "catppuccin-latte", terminalLightColors: { background: "#eff0f4" },
  }
  const saved = store.set("appearance", selected)
  expect(saved).toEqual(selected)
  selected.terminalColors.background = "#000000"
  saved.terminalLightColors.background = "#ffffff"
  expect(new DesktopPreferencesStore(directory).get("appearance")).toMatchObject({
    language, interfaceTextScale: 150,
    terminalColors: { background: "#123456" }, terminalLightColors: { background: "#eff0f4" },
  })
})

test.each([
  ["malformed preferences.json", DESKTOP_PREFERENCES_FILE, '{"appearance":'],
  ["invalid appearance schema", DESKTOP_PREFERENCES_FILE, JSON.stringify({ appearance: { ...DEFAULT_APPEARANCE_SETTINGS, theme: "sepia" } })],
  ["corrupt legacy appearance.json", "appearance.json", '{"theme":'],
])("appearance %s falls back to defaults without modifying disk until saved", (_name, file, raw) => {
  const { directory, store } = fixture()
  writeFileSync(join(directory, file), raw)
  expect(store.get("appearance")).toEqual(DEFAULT_APPEARANCE_SETTINGS)
  expect(readFileSync(join(directory, file), "utf8")).toBe(raw)
  const repaired: AppearanceSettings = { ...DEFAULT_APPEARANCE_SETTINGS, theme: "dark", terminalLigatures: true }
  expect(store.set("appearance", repaired)).toEqual(repaired)
  expect(new DesktopPreferencesStore(directory).get("appearance")).toEqual(repaired)
})

test("notifications and updates validate schemas, preserve sub-preferences, and reject corrupt documents", () => {
  const { directory, store } = fixture()
  const notifications = { enabled: false, taskCompleted: false, taskNeedsInput: true }
  expect(store.set("notifications", notifications)).toEqual(notifications)
  expect(new DesktopPreferencesStore(directory).get("notifications")).toEqual(notifications)

  writeFileSync(store.path, JSON.stringify({ notifications: { enabled: "false", taskCompleted: true, taskNeedsInput: true } }))
  expect(() => store.get("notifications")).toThrow("boolean preferences")

  writeFileSync(store.path, JSON.stringify({ updates: { enabled: false } }))
  expect(store.get("updates")).toEqual({ enabled: false, pauseOnMetered: true, installOnQuit: true })
  for (const invalid of ["false", null, 0, {}]) {
    writeFileSync(store.path, JSON.stringify({ updates: { enabled: false, pauseOnMetered: invalid } }))
    expect(() => store.get("updates")).toThrow("Invalid automatic update settings")
    writeFileSync(store.path, JSON.stringify({ updates: { enabled: false, pauseOnMetered: false, installOnQuit: invalid } }))
    expect(() => store.get("updates")).toThrow("Invalid automatic update settings")
  }

  writeFileSync(store.path, '{"keepAwake":')
  expect(() => store.get("keepAwake")).toThrow(InvalidDesktopPreferencesError)
  expect(() => store.set("keepAwake", { agent: true, remoteControl: false })).toThrow(InvalidDesktopPreferencesError)
})

test("corrupt legacy files are skipped during migration and filesystem errors remain actionable", () => {
  const { directory, store } = fixture()
  writeFileSync(join(directory, "keep-awake.json"), JSON.stringify({ enabled: true }))
  writeFileSync(join(directory, "appearance.json"), '{"theme":')
  writeFileSync(join(directory, "notifications.json"), JSON.stringify({ enabled: "bad" }))
  expect(store.migrateLegacy()).toBe(true)
  expect(JSON.parse(readFileSync(store.path, "utf8"))).toEqual({ keepAwake: { agent: true, remoteControl: true } })
  expect(() => store.get("notifications")).toThrow("boolean preferences")

  rmSync(store.path)
  mkdirSync(store.path)
  expect(() => store.get("appearance")).toThrow()
  expect(() => store.set("appearance", DEFAULT_APPEARANCE_SETTINGS)).toThrow()
  rmdirSync(store.path)
  writeFileSync(store.path, JSON.stringify({ appearance: { ...DEFAULT_APPEARANCE_SETTINGS, theme: "dark" } }))
  expect(store.get("appearance").theme).toBe("dark")
})
