import { INTERFACE_THEME_AUTO } from "@deskfleet/client/appearance"
import { resolveActiveThemeEntry } from "@deskfleet/client/seasonal"
import { getActivePinia, piniaSymbol } from "pinia"
import { computed, hasInjectionContext, inject, type ComputedRef } from "vue"
import { getActiveThemeSdk } from "../core/container.ts"
import type { UiThemeContribution } from "../sdk/themes.ts"
import { appearanceStoreKey, useAppearanceStore } from "../stores/appearance.ts"

export interface ActiveThemeState {
  readonly preference: ComputedRef<string>
  readonly themes: ComputedRef<readonly UiThemeContribution[]>
  readonly activeTheme: ComputedRef<UiThemeContribution | undefined>
}

export function useActiveTheme(now?: () => Date): ActiveThemeState {
  const inSetup = hasInjectionContext()
  const injectedStore = inSetup ? inject(appearanceStoreKey, undefined) : undefined
  const pinia = inSetup ? inject(piniaSymbol, undefined) : getActivePinia()
  const appearance = injectedStore ?? (pinia ? useAppearanceStore(pinia) : undefined)
  const preference = computed(() => appearance?.settings.interfaceTheme || INTERFACE_THEME_AUTO)
  const themes = computed<readonly UiThemeContribution[]>(() => getActiveThemeSdk()?.themes.value ?? [])
  const activeTheme = computed(() => resolveActiveThemeEntry(themes.value, preference.value, now?.()))
  return { preference, themes, activeTheme }
}
