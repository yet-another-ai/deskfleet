import { isChristmasSeason } from "@deskfleet/client/seasonal"
import { invoke } from "injeca"
import { defineDesktopMainPlugin, desktopThemeSdkKey } from "../../sdk/index.ts"

export const christmasDesktopMainPlugin = defineDesktopMainPlugin("christmas", container => {
  invoke(container, {
    dependsOn: { themes: desktopThemeSdkKey },
    callback({ themes }, { effect }) {
      effect(() => themes.registerTheme({
        id: "christmas",
        isSeasonalActive: isChristmasSeason,
        priority: 10,
        windowIconPath: themes.resolveBuildAsset("icon-christmas.png"),
        macDockIconPath: themes.resolveBuildAsset("icon-mac-christmas.png"),
        trayIconPath: themes.resolveBuildAsset("tray-christmas.png"),
        trayTemplateIconPath: themes.resolveBuildAsset("trayTemplate-christmas.png"),
      }))
    },
  })
})
