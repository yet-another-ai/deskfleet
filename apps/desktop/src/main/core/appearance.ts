import { app, nativeTheme } from "electron"
import { DEFAULT_APPEARANCE_SETTINGS, validateAppearanceSettings, type AppearanceSettings } from "@deskfleet/client/appearance"
import { resolveAppLocale } from "@deskfleet/client/i18n"
import { invoke, type Container } from "injeca"
import { appearanceChangedEvent, appearanceEvents } from "../../shared/ipc-events.ts"
import type { AppearanceSettingsController } from "./appearance-settings.ts"
import { setMainLocale } from "./i18n.ts"
import { handleApi } from "./ipc.ts"
import { windowIpcCoreKey } from "./keys.ts"
import { refreshTrayMenu } from "./tray.ts"

function applyAppearance(settings: AppearanceSettings): void {
  nativeTheme.themeSource = settings.theme
  setMainLocale(settings.language === "system" ? resolveAppLocale(app.getPreferredSystemLanguages()) : settings.language)
  refreshTrayMenu()
}

export function invokeAppearance(
  container: Container,
  controller: AppearanceSettingsController,
  onReady?: () => void,
): void {
  invoke(container, {
    dependsOn: { ctx: windowIpcCoreKey },
    callback({ ctx }, { on }) {
      // Load native colors and language before constructing windows or the tray.
      try { applyAppearance(controller.get()) } catch (error) {
        console.error(error)
        applyAppearance(DEFAULT_APPEARANCE_SETTINGS)
      }
      onReady?.()
      on("stop", handleApi(ctx, appearanceEvents, {
        get: () => controller.get(),
        set: value => {
          const settings = controller.set(validateAppearanceSettings(value))
          applyAppearance(settings)
          void ctx.emit(appearanceChangedEvent, settings)
          return settings
        },
      }))
    },
  })
}
