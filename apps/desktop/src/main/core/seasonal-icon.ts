import { isChristmasSeason } from "@deskfleet/client/seasonal"
import { app, nativeImage } from "electron"
import { existsSync } from "node:fs"
import { buildResourcePath } from "./paths.ts"

export function runtimeWindowIconFilename(date: Date = new Date()): string {
  return isChristmasSeason(date) ? "icon-christmas.png" : "icon.png"
}

export function runtimeMacDockIconFilename(date: Date = new Date()): string {
  return isChristmasSeason(date) ? "icon-mac-christmas.png" : "icon-mac.png"
}

export function runtimeTrayIconFilename(platform: NodeJS.Platform = process.platform, date: Date = new Date()): string {
  if (platform === "darwin") {
    return isChristmasSeason(date) ? "trayTemplate-christmas.png" : "trayTemplate.png"
  }
  return isChristmasSeason(date) ? "tray-christmas.png" : "tray.png"
}

export function runtimeWindowIconPath(date: Date = new Date()): string {
  return buildResourcePath(runtimeWindowIconFilename(date))
}

export function runtimeTrayIconPath(platform: NodeJS.Platform = process.platform, date: Date = new Date()): string {
  return buildResourcePath(runtimeTrayIconFilename(platform, date))
}

/** Updates the macOS Dock icon during Christmas season without altering the packaged bundle icon. */
export function applySeasonalDockIcon(date: Date = new Date()): void {
  if (process.platform !== "darwin" || !app.dock) return
  const iconPath = buildResourcePath(runtimeMacDockIconFilename(date))
  if (existsSync(iconPath)) app.dock.setIcon(nativeImage.createFromPath(iconPath))
}
