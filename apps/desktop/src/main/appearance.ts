import { app, nativeTheme } from "electron"
import { DEFAULT_APPEARANCE_SETTINGS, validateAppearanceSettings, type AppearanceSettings } from "@deskfleet/client/appearance"
import { resolveAppLocale } from "@deskfleet/client/i18n"
import { appearanceChangedEvent, appearanceEvents } from "../shared/ipc-events.ts"
import type { AppearanceSettingsController } from "./appearance-settings.ts"
import { setMainLocale } from "./i18n.ts"
import { getWindowIpc, handleApi, type MainIpcContext } from "./ipc.ts"
import { refreshTrayMenu } from "./tray.ts"

function applyAppearance(settings: AppearanceSettings): void {
  nativeTheme.themeSource = settings.theme
  setMainLocale(settings.language === "system" ? resolveAppLocale(app.getPreferredSystemLanguages()) : settings.language)
  refreshTrayMenu()
}

export function installAppearance(controller: AppearanceSettingsController, ctx: MainIpcContext = getWindowIpc()): () => void {
  // Load native colors and language before constructing windows or the tray.
  try { applyAppearance(controller.get()) } catch (error) {
    console.error(error)
    applyAppearance(DEFAULT_APPEARANCE_SETTINGS)
  }
  return handleApi(ctx, appearanceEvents, {
    get: () => controller.get(),
    set: value => {
      const settings = controller.set(validateAppearanceSettings(value))
      applyAppearance(settings)
      void ctx.emit(appearanceChangedEvent, settings)
      return settings
    },
  })
}
