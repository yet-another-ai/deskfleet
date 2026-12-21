import { isChristmasSeason } from "@deskfleet/client/seasonal"
import { invoke } from "injeca"
import { i18n } from "../../i18n/index.ts"
import { defineUiPlugin, themeSdkKey } from "../../sdk/index.ts"
import WorkingSnowflake from "./WorkingSnowflake.vue"

export const CHRISTMAS_THEME_ID = "christmas"
export const christmasLogoUrl = new URL("../../assets/deskfleet-christmas.svg", import.meta.url).href

export const christmasUiPlugin = defineUiPlugin(CHRISTMAS_THEME_ID, (container, { view }) => {
  const SnowflakeIndicator = view(WorkingSnowflake)

  invoke(container, {
    dependsOn: { themes: themeSdkKey },
    callback({ themes }, { effect }) {
      effect(() => themes.registerTheme({
        id: CHRISTMAS_THEME_ID,
        label: () => i18n.global.t("appearance.interfaceThemeChristmas"),
        isSeasonalActive: isChristmasSeason,
        priority: 10,
        brandLogo: christmasLogoUrl,
        workingIndicator: SnowflakeIndicator,
        favicon: christmasLogoUrl,
        nativeAppIcon: "christmas",
      }))
    },
  })
})
