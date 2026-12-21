import { join } from "node:path"
import { app, nativeTheme } from "electron"
import { DEFAULT_APPEARANCE_SETTINGS, validateAppearanceSettings, type AppearanceSettings } from "@deskfleet/client/appearance"
import { resolveAppLocale } from "@deskfleet/client/i18n"
import { provide, type Container } from "injeca"
import { appearanceChangedEvent, appearanceEvents } from "../../shared/ipc-events.ts"
import { AppearanceSettingsController } from "./appearance-settings.ts"
import { setMainLocale } from "./i18n.ts"
import { handleApi } from "./ipc.ts"
import { windowIpcCoreKey } from "./keys.ts"
import { applyDesktopThemeIcons, onDesktopThemeChanged } from "./seasonal-icon.ts"
import { refreshTrayIcon, refreshTrayMenu } from "./tray.ts"

function applyAppearance(settings: AppearanceSettings): void {
  nativeTheme.themeSource = settings.theme
  setMainLocale(settings.language === "system" ? resolveAppLocale(app.getPreferredSystemLanguages()) : settings.language)
  applyDesktopThemeIcons(settings.interfaceTheme)
  refreshTrayIcon()
  refreshTrayMenu()
}

export function provideAppearance(container: Container, userData: string, onReady?: () => void) {
  const controller = provide(container, "deskfleet:desktop-main:core:appearance-controller", () =>
    new AppearanceSettingsController(join(userData, "appearance.json")))
  const ipc = provide(container, "deskfleet:desktop-main:core:appearance", {
    dependsOn: { controller, ctx: windowIpcCoreKey },
    build({ dependsOn: { controller: ctrl, ctx }, effect }) {
      // Load native colors and language before constructing windows or the tray.
      try { applyAppearance(ctrl.get()) } catch (error) {
        console.error(error)
        applyAppearance(DEFAULT_APPEARANCE_SETTINGS)
      }
      onReady?.()
      effect(() => onDesktopThemeChanged(() => {
        refreshTrayIcon()
      }))
      effect(() => handleApi(ctx, appearanceEvents, {
        get: () => ctrl.get(),
        set: value => {
          const settings = ctrl.set(validateAppearanceSettings(value))
          applyAppearance(settings)
          void ctx.emit(appearanceChangedEvent, settings)
          return settings
        },
      }))
    },
  })
  return { controller, ipc }
}
