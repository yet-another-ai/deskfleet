import { createContext } from "@moeru/eventa"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettings } from "@deskfleet/client/appearance"
import type { AppearanceSettingsController } from "./appearance-settings.ts"
import type { MainIpcContext } from "./ipc.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { nativeTheme, refreshTrayMenu } = vi.hoisted(() => ({ nativeTheme: { themeSource: "system" }, refreshTrayMenu: vi.fn() }))
vi.mock("electron", () => ({ ipcMain: {}, nativeTheme, app: { getPreferredSystemLanguages: () => ["en-US"] } }))
vi.mock("./tray.ts", () => ({ refreshTrayMenu }))
import { createContainer, provide, start, stop, type Container } from "injeca"
import { invokeAppearance } from "./appearance.ts"
import { getMainLocale, setMainLocale, t } from "./i18n.ts"
import { windowIpcCoreKey } from "./keys.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
const containers: Container[] = []
beforeEach(() => { vi.clearAllMocks(); nativeTheme.themeSource = "system" })
afterEach(async () => { await Promise.all(containers.splice(0).map(c => stop(c))); setMainLocale("en-US") })

async function setup(settings: AppearanceSettings = { ...DEFAULT_APPEARANCE_SETTINGS }) {
  const ctx = createContext() as unknown as MainIpcContext
  const controller = {
    get: vi.fn(() => settings),
    set: vi.fn((value: AppearanceSettings) => { settings = value; return value }),
  }
  const container = createContainer()
  provide(container, windowIpcCoreKey, () => ctx)
  invokeAppearance(container, controller as unknown as AppearanceSettingsController)
  await start(container)
  containers.push(container)
  const client = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx })
  return { controller, api: client.api.appearance! }
}

test.each([
  ["zh-cmn-Hans-CN", "显示 DeskFleet"],
  ["ja-JP", "DeskFleet を表示"],
] as const)("saved %s appearance applies before windows and broadcasts updates", async (language, trayLabel) => {
  const saved: AppearanceSettings = { ...DEFAULT_APPEARANCE_SETTINGS, language, theme: "dark" }
  const { api } = await setup(saved)
  expect(nativeTheme.themeSource).toBe("dark")
  expect(getMainLocale()).toBe(language)
  expect(t("tray.show")).toBe(trayLabel)
  expect(refreshTrayMenu).toHaveBeenCalledOnce()
  const first = vi.fn(), second = vi.fn()
  api.onChanged(first)
  const stopSecond = api.onChanged(second)
  await expect(api.get()).resolves.toEqual(saved)

  const changed: AppearanceSettings = { ...saved, language: "system", theme: "light", interfaceTextScale: 130, terminalLigatures: true }
  await expect(api.set(changed)).resolves.toEqual(changed)
  expect(nativeTheme.themeSource).toBe("light")
  expect(getMainLocale()).toBe("en-US")
  expect(first).toHaveBeenCalledExactlyOnceWith(changed)
  expect(second).toHaveBeenCalledExactlyOnceWith(changed)

  stopSecond()
  second.mockClear()
  await api.set(DEFAULT_APPEARANCE_SETTINGS)
  expect(nativeTheme.themeSource).toBe("system")
  expect(second).not.toHaveBeenCalled()
})

test("appearance rejects invalid settings before writing", async () => {
  const { controller, api } = await setup()
  for (const value of [null, {}, { ...DEFAULT_APPEARANCE_SETTINGS, language: "fr" }, { ...DEFAULT_APPEARANCE_SETTINGS, theme: "sepia" }, { ...DEFAULT_APPEARANCE_SETTINGS, terminalFont: [] }, { ...DEFAULT_APPEARANCE_SETTINGS, terminalLigatures: "true" }]) {
    await expect(api.set(value as AppearanceSettings)).rejects.toThrow("Invalid appearance settings")
  }
  expect(controller.set).not.toHaveBeenCalled()
})

test("failed saves do not change native appearance or notify listeners", async () => {
  const { controller, api } = await setup()
  const changed = vi.fn()
  api.onChanged(changed)
  controller.set.mockImplementationOnce(() => { throw new Error("Disk unavailable") })
  refreshTrayMenu.mockClear()
  await expect(api.set({ ...DEFAULT_APPEARANCE_SETTINGS, theme: "dark", language: "zh-cmn-Hans-CN" })).rejects.toThrow("Disk unavailable")
  expect(nativeTheme.themeSource).toBe("system")
  expect(getMainLocale()).toBe("en-US")
  expect(refreshTrayMenu).not.toHaveBeenCalled()
  expect(changed).not.toHaveBeenCalled()
})
