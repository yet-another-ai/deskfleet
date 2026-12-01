import { Menu, nativeImage, Tray } from "electron"
import { t } from "./i18n.ts"
import { buildResourcePath } from "./paths.ts"

interface TrayActions {
  show(): void
  quit(): void
}

// A collected Tray disappears from the notification area, so keep a reference.
let tray: Tray | null = null
let trayActions: TrayActions | null = null
let updateVersion: string | null = null

export function createTray(actions: TrayActions): void {
  trayActions = actions
  // The "Template" suffix lets macOS tint the image for the menu bar appearance.
  const image = process.platform === "darwin" ? "trayTemplate.png" : "tray.png"
  tray = new Tray(nativeImage.createFromPath(buildResourcePath(image)))
  tray.setToolTip("DeskFleet")
  refreshTrayMenu()
  // Windows tray icons open their app on click and show the menu on right-click.
  if (process.platform === "win32") tray.on("click", () => actions.show())
}

export function setTrayUpdateVersion(version: string | null): void {
  if (updateVersion === version) return
  updateVersion = version
  refreshTrayMenu()
}

export function destroyTray(): void {
  tray?.destroy()
  tray = null
  trayActions = null
}

export function refreshTrayMenu(): void {
  if (!tray || !trayActions) return
  const actions = trayActions
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: t("tray.show"), click: () => actions.show() },
      { type: "separator" },
      { label: updateVersion ? t("tray.quitAndUpdate", { version: updateVersion }) : t("tray.quit"), click: () => actions.quit() },
    ]),
  )
}
