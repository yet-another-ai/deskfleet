import { isChristmasSeason } from "@deskfleet/client/seasonal"
import { expect, test, vi } from "vitest"

const { setAboutPanelOptions, setIcon } = vi.hoisted(() => ({
  setAboutPanelOptions: vi.fn(),
  setIcon: vi.fn(),
}))

vi.mock("electron", () => ({
  app: { setAboutPanelOptions },
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, setIcon }] },
  nativeImage: { createFromPath: vi.fn() },
}))

import {
  applyDesktopThemeIcons,
  createDesktopThemeSdk,
  onDesktopThemeChanged,
  runtimeMacDockIconPath,
  runtimeTrayIconPath,
  runtimeWindowIconPath,
} from "./seasonal-icon.ts"

test("desktop theme SDK resolves plugin icon paths across auto, default, and explicit preferences", () => {
  const sdk = createDesktopThemeSdk()
  const onChange = vi.fn()
  const unsubscribe = onDesktopThemeChanged(onChange)
  setAboutPanelOptions.mockClear()
  setIcon.mockClear()

  const unregister = sdk.registerTheme({
    id: "christmas",
    isSeasonalActive: isChristmasSeason,
    priority: 10,
    windowIconPath: "/icons/icon-christmas.png",
    macDockIconPath: "/icons/icon-mac-christmas.png",
    trayIconPath: "/icons/tray-christmas.png",
    trayTemplateIconPath: "/icons/trayTemplate-christmas.png",
  })

  try {
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(setAboutPanelOptions).toHaveBeenCalled()

    const christmas = new Date(2026, 11, 25, 12, 0, 0)
    const regular = new Date(2026, 11, 27, 0, 0, 0)

    expect(runtimeWindowIconPath(christmas, "auto")).toBe("/icons/icon-christmas.png")
    expect(runtimeMacDockIconPath(christmas, "auto")).toBe("/icons/icon-mac-christmas.png")
    expect(runtimeTrayIconPath("darwin", christmas, "auto")).toBe("/icons/trayTemplate-christmas.png")
    expect(runtimeTrayIconPath("win32", christmas, "auto")).toBe("/icons/tray-christmas.png")

    expect(runtimeWindowIconPath(regular, "auto")).toMatch(/build[/\\]icon\.png$/u)
    expect(runtimeWindowIconPath(christmas, "default")).toMatch(/build[/\\]icon\.png$/u)
    expect(runtimeWindowIconPath(regular, "christmas")).toBe("/icons/icon-christmas.png")

    setAboutPanelOptions.mockClear()
    applyDesktopThemeIcons("christmas", regular)
    expect(setAboutPanelOptions).toHaveBeenLastCalledWith({
      applicationName: "DeskFleet",
      iconPath: "/icons/icon-christmas.png",
    })

    applyDesktopThemeIcons("auto", regular)
    expect(setAboutPanelOptions).toHaveBeenLastCalledWith({
      applicationName: "DeskFleet",
      iconPath: expect.stringMatching(/build[/\\]icon\.png$/u),
    })
  } finally {
    unregister()
    unsubscribe()
  }

  expect(onChange).toHaveBeenCalledTimes(2)
  expect(runtimeWindowIconPath(new Date(2026, 11, 25), "auto")).toMatch(/build[/\\]icon\.png$/u)
})
