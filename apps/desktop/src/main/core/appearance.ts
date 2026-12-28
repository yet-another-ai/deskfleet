import { app, nativeTheme } from "electron"
import { DEFAULT_APPEARANCE_SETTINGS, validateAppearanceSettings, type AppearanceSettings } from "@deskfleet/client/appearance"
import { resolveAppLocale } from "@deskfleet/client/i18n"
import { provide, type Container } from "injeca"
import { appearanceChangedEvent, appearanceEvents } from "../../shared/ipc-events.ts"
import { setMainLocale } from "./i18n.ts"
import { handleApi } from "./ipc.ts"
import { desktopPreferencesCoreKey, mainIpcCoreKey } from "./keys.ts"
import { applyDesktopThemeIcons, onDesktopThemeChanged } from "./seasonal-icon.ts"
import { refreshTrayIcon, refreshTrayMenu } from "./tray.ts"

function applyAppearance(settings: AppearanceSettings): void {
  nativeTheme.themeSource = settings.theme
  setMainLocale(settings.language === "system" ? resolveAppLocale(app.getPreferredSystemLanguages()) : settings.language)
  applyDesktopThemeIcons(settings.interfaceTheme)
  refreshTrayIcon()
  refreshTrayMenu()
}

export function provideAppearance(container: Container, onReady?: () => void) {
  return provide(container, "deskfleet:desktop-main:core:appearance", {
    dependsOn: { preferences: desktopPreferencesCoreKey, ctx: mainIpcCoreKey },
    build({ dependsOn: { preferences, ctx }, effect }) {
      // Load native colors and language before constructing windows or the tray.
      try { applyAppearance(preferences.get("appearance")) } catch (error) {
        console.error(error)
        applyAppearance(DEFAULT_APPEARANCE_SETTINGS)
      }
      onReady?.()
      effect(() => onDesktopThemeChanged(() => {
        refreshTrayIcon()
      }))
      effect(() => handleApi(ctx, appearanceEvents, {
        get: () => preferences.get("appearance"),
        set: value => {
          const settings = preferences.set("appearance", validateAppearanceSettings(value))
          applyAppearance(settings)
          void ctx.emit(appearanceChangedEvent, settings)
          return settings
        },
      }))
    },
  })
}
