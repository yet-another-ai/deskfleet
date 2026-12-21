import { INTERFACE_THEME_AUTO } from "@deskfleet/client/appearance"
import { assertValidPluginId } from "@deskfleet/client/core/owner"
import { resolveActiveThemeEntry } from "@deskfleet/client/seasonal"
import { app, BrowserWindow, nativeImage } from "electron"
import { existsSync } from "node:fs"
import type { DesktopThemeContribution, DesktopThemeSdk } from "../sdk/themes.ts"
import { buildResourcePath } from "./paths.ts"

let registeredThemes: readonly DesktopThemeContribution[] = []
let currentPreference: string = INTERFACE_THEME_AUTO
const changeListeners = new Set<() => void>()

function notifyListeners(): void {
  for (const listener of changeListeners) listener()
}

export function onDesktopThemeChanged(listener: () => void): () => void {
  changeListeners.add(listener)
  return () => { changeListeners.delete(listener) }
}

function syncDesktopThemeIcons(date: Date = new Date()): void {
  const windowIcon = runtimeWindowIconPath(date)
  app?.setAboutPanelOptions?.({ applicationName: "DeskFleet", iconPath: windowIcon })
  applySeasonalDockIcon(date)
  if (process.platform !== "darwin" && typeof BrowserWindow?.getAllWindows === "function") {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.setIcon(windowIcon)
    }
  }
}

export function createDesktopThemeSdk(): DesktopThemeSdk {
  return {
    registerTheme(contribution) {
      assertValidPluginId(contribution.id)
      registeredThemes = [
        ...registeredThemes.filter(entry => entry.id !== contribution.id),
        contribution,
      ]
      syncDesktopThemeIcons()
      notifyListeners()
      return () => {
        registeredThemes = registeredThemes.filter(entry => entry !== contribution)
        syncDesktopThemeIcons()
        notifyListeners()
      }
    },
    resolveBuildAsset: buildResourcePath,
  }
}

export function activeDesktopTheme(
  preference: string = currentPreference,
  date: Date = new Date(),
  themes: readonly DesktopThemeContribution[] = registeredThemes,
): DesktopThemeContribution | undefined {
  return resolveActiveThemeEntry(themes, preference, date)
}

export function runtimeWindowIconPath(
  date: Date = new Date(),
  preference: string = currentPreference,
  themes: readonly DesktopThemeContribution[] = registeredThemes,
): string {
  return activeDesktopTheme(preference, date, themes)?.windowIconPath ?? buildResourcePath("icon.png")
}

export function runtimeMacDockIconPath(
  date: Date = new Date(),
  preference: string = currentPreference,
  themes: readonly DesktopThemeContribution[] = registeredThemes,
): string {
  return activeDesktopTheme(preference, date, themes)?.macDockIconPath ?? buildResourcePath("icon-mac.png")
}

export function runtimeTrayIconPath(
  platform: NodeJS.Platform = process.platform,
  date: Date = new Date(),
  preference: string = currentPreference,
  themes: readonly DesktopThemeContribution[] = registeredThemes,
): string {
  const theme = activeDesktopTheme(preference, date, themes)
  if (platform === "darwin") {
    return theme?.trayTemplateIconPath ?? buildResourcePath("trayTemplate.png")
  }
  return theme?.trayIconPath ?? buildResourcePath("tray.png")
}

/** Updates the macOS Dock icon to match the active desktop theme without altering the bundle icon. */
export function applySeasonalDockIcon(date: Date = new Date()): void {
  if (process.platform !== "darwin" || !app?.dock) return
  const iconPath = runtimeMacDockIconPath(date)
  if (existsSync(iconPath)) app.dock.setIcon(nativeImage.createFromPath(iconPath))
}

/** Applies the active desktop theme preference to Dock, About panel, and open windows. */
export function applyDesktopThemeIcons(preference: string = currentPreference, date: Date = new Date()): void {
  currentPreference = preference || INTERFACE_THEME_AUTO
  syncDesktopThemeIcons(date)
}
