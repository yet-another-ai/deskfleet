import { INTERFACE_THEME_AUTO } from "@deskfleet/client/appearance"
import { resolveActiveThemeEntry } from "@deskfleet/client/seasonal"
import { computed, type ComputedRef } from "vue"
import { getActiveThemeSdk } from "../core/container.ts"
import type { UiThemeContribution } from "../sdk/themes.ts"
import { useAppearanceStore } from "../stores/appearance.ts"

export interface ActiveThemeState {
  readonly preference: ComputedRef<string>
  readonly themes: ComputedRef<readonly UiThemeContribution[]>
  readonly activeTheme: ComputedRef<UiThemeContribution | undefined>
}

export function useActiveTheme(now?: () => Date): ActiveThemeState {
  const appearance = useAppearanceStore()
  const preference = computed(() => appearance.settings.interfaceTheme || INTERFACE_THEME_AUTO)
  const themes = computed<readonly UiThemeContribution[]>(() => getActiveThemeSdk()?.themes.value ?? [])
  const activeTheme = computed(() => resolveActiveThemeEntry(themes.value, preference.value, now?.()))
  return { preference, themes, activeTheme }
}
