import { getClient } from "@deskfleet/client/platform"
import {
  DEFAULT_APPEARANCE_SETTINGS, DEFAULT_INTERFACE_FONT, DEFAULT_TERMINAL_FONT, DEFAULT_THEME_HUE,
  resolveActiveTerminalTheme, validateAppearanceSettings, type AppearanceSettings,
} from "@deskfleet/client/appearance"
import { intlLocale, resolveAppLocale } from "@deskfleet/client/i18n"
import { chromaticColorFrom, fittedOklch, type Shade } from "@proj-airi/chromatic"
import { useEventListener, usePreferredDark, usePreferredLanguages, useRafFn, useStorage } from "@vueuse/core"
import { defineStore, type Pinia } from "pinia"
import { computed, hasInjectionContext, inject, onScopeDispose, ref, watch, type InjectionKey } from "vue"
import { i18n } from "../i18n/index.ts"

export const APPEARANCE_STORAGE_KEY = "deskfleet.appearance"

// 20 FPS (~1.8deg/step at 36deg/s) stays perceptually smooth in OKLCH while cutting :root style invalidations by two-thirds.
const DYNAMIC_HUE_FRAME_MS = 50
const LIGHT_CHROMA_SCALE = 0.68
const DARK_CHROMA_SCALE = 0.78

const THEME_HUE_PROPERTIES = [
  "--ui-color-accent",
  "--ui-color-action",
  "--ui-color-action-hover",
  "--ui-color-avatar",
  "--ui-color-focus",
  "--ui-color-accent-alt",
] as const

export function chromaticShadeCss(shade: Shade, hue: number, alpha?: number, chromaScale = 1): string {
  const { l, c, h } = fittedOklch(shade, hue)
  const suffix = alpha === undefined ? "" : ` / ${alpha}`
  return `oklch(${l.toFixed(3)} ${(c * chromaScale).toFixed(3)} ${h.toFixed(1)}deg${suffix})`
}

export function chromaticShadeHex(shade: Shade, hue: number): string {
  return chromaticColorFrom(hue, { shade }).toHex()
}

/** Mini preview variables scoped to AppearanceThemePicker rather than refreshed globally on :root. */
export function themePickerPreviewVars(hue: number | null): Record<string, string> | undefined {
  if (hue === null) return undefined
  const darkAccent = chromaticShadeCss(400, hue, undefined, DARK_CHROMA_SCALE)
  return {
    "--ui-color-mini-accent-light": chromaticShadeCss(500, hue),
    "--ui-color-mini-bubble-light": chromaticShadeCss(100, hue),
    "--ui-color-mini-accent-dark": darkAccent,
    "--ui-color-mini-bubble-dark": `color-mix(in srgb, ${darkAccent} 22%, #262a35)`,
  }
}

function applyThemeHueTokens(style: CSSStyleDeclaration, hue: number | null, dark: boolean): void {
  if (hue === null) {
    for (const name of THEME_HUE_PROPERTIES) style.removeProperty(name)
    return
  }
  const lightAccent = chromaticShadeCss(600, hue, undefined, LIGHT_CHROMA_SCALE)
  const darkAccent = chromaticShadeCss(400, hue, undefined, DARK_CHROMA_SCALE)
  const accent = dark ? darkAccent : lightAccent
  style.setProperty("--ui-color-accent", accent)
  style.setProperty("--ui-color-action", accent)
  style.setProperty("--ui-color-focus", accent)
  style.setProperty("--ui-color-action-hover", chromaticShadeCss(dark ? 300 : 700, hue, undefined, dark ? DARK_CHROMA_SCALE : LIGHT_CHROMA_SCALE))
  style.setProperty("--ui-color-avatar", dark ? chromaticShadeCss(500, hue, undefined, 0.75) : lightAccent)
  style.setProperty("--ui-color-accent-alt", chromaticShadeCss(dark ? 400 : 600, hue + 40, undefined, dark ? DARK_CHROMA_SCALE : LIGHT_CHROMA_SCALE))
}

/** Keeps browser/PWA status-bar `theme-color` aligned with active theme and mobile Settings chrome. */
export function syncThemeColor(): void {
  if (typeof document === "undefined") return
  const dark = document.documentElement.dataset.theme === "dark"
  const sidebar = Boolean(document.querySelector("[data-mobile-settings]"))
  const color = sidebar ? (dark ? "#121419" : "#f3f4f8") : (dark ? "#17191f" : "#fbfbfd")
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) meta.content = color
}

const defineAppearanceStore = defineStore("appearance", () => {
  // Appearance belongs to the viewing client, even while its machine adapter changes.
  const host = getClient()
  const api = host.appearance
  const error = ref<string | null>(null)
  const reportError = (reason: unknown) => { error.value = reason instanceof Error ? reason.message : String(reason) }
  const settings = api
    ? ref<AppearanceSettings>(validateAppearanceSettings(DEFAULT_APPEARANCE_SETTINGS))
    : useStorage<AppearanceSettings>(APPEARANCE_STORAGE_KEY, validateAppearanceSettings(DEFAULT_APPEARANCE_SETTINGS), undefined, {
      writeDefaults: false,
      flush: "sync",
      serializer: { read: raw => validateAppearanceSettings(JSON.parse(raw)), write: JSON.stringify },
      onError: reportError,
    })
  const ready = ref(!api)
  const saving = ref(false)
  const previewHue = ref<number | null>(null)
  const dynamicHue = ref<number>(DEFAULT_THEME_HUE)
  let currentDynamicHue = DEFAULT_THEME_HUE
  let dynamicElapsedMs = 0
  let ownsDynamicHueAttr = false

  const preferredDark = usePreferredDark()
  const languages = usePreferredLanguages()
  const isDark = computed(() => settings.value.theme === "system" ? preferredDark.value : settings.value.theme === "dark")
  const activeThemeHue = computed<number | null>(() => settings.value.themeHueDynamic
    ? dynamicHue.value
    : (previewHue.value ?? settings.value.themeHue))
  const themeHue = computed<number>(() => activeThemeHue.value ?? DEFAULT_THEME_HUE)
  const interfaceTextScale = computed(() => settings.value.interfaceTextScale ?? 100)
  const interfaceFont = computed(() => settings.value.interfaceFont.trim() || DEFAULT_INTERFACE_FONT)
  const terminalFont = computed(() => settings.value.terminalFont.trim() || DEFAULT_TERMINAL_FONT)
  const terminalLigatures = computed(() => settings.value.terminalLigatures)
  const terminalTheme = computed(() => resolveActiveTerminalTheme(settings.value, isDark.value))
  const locale = computed(() => settings.value.language === "system"
    ? (host.platform === "web" ? resolveAppLocale(languages.value) : host.locale)
    : settings.value.language)

  function applyDynamicHueFrame(hue: number): void {
    dynamicHue.value = hue
    applyThemeHueTokens(document.documentElement.style, hue, isDark.value)
  }

  const { pause: pauseDynamicHue, resume: resumeDynamicHue } = useRafFn(({ delta }) => {
    if (document.hidden) {
      pauseDynamicHue()
      return
    }
    const dt = delta > 0 ? Math.min(64, delta) : 16.67
    currentDynamicHue = (currentDynamicHue + dt * 0.036) % 360
    dynamicElapsedMs += dt
    if (dynamicElapsedMs < DYNAMIC_HUE_FRAME_MS) return
    dynamicElapsedMs %= DYNAMIC_HUE_FRAME_MS
    applyDynamicHueFrame(currentDynamicHue)
  }, { immediate: false })

  let loading: Promise<void> | undefined
  let stopEffects: (() => void)[] = []
  let effectsInstalled = false
  let disposed = false
  let revision = 0
  const unsubscribe = api?.onChanged(value => { revision++; settings.value = value })

  // Install document effects once at the client root, before any screen mounts.
  async function initialize(): Promise<void> {
    if (loading) return loading
    if (effectsInstalled && ready.value) return
    loading = (async () => {
      if (api && !ready.value) {
        const before = revision
        try {
          const value = await api.get()
          if (disposed) return
          if (revision === before) settings.value = value
          ready.value = true
          error.value = null
        } catch (reason) { if (!disposed) reportError(reason) }
      }
      if (disposed || effectsInstalled) return
      effectsInstalled = true

      stopEffects = [
        watch([() => settings.value.theme, isDark], () => {
          document.documentElement.dataset.theme = isDark.value ? "dark" : "light"
          document.documentElement.style.colorScheme = settings.value.theme === "system" ? "light dark" : settings.value.theme
          const hue = settings.value.themeHueDynamic ? currentDynamicHue : (previewHue.value ?? settings.value.themeHue)
          applyThemeHueTokens(document.documentElement.style, hue, isDark.value)
          syncThemeColor()
        }, { immediate: true, flush: "sync" }),

        watch([() => settings.value.themeHue, previewHue], () => {
          if (!settings.value.themeHueDynamic) {
            applyThemeHueTokens(document.documentElement.style, previewHue.value ?? settings.value.themeHue, isDark.value)
          }
        }, { flush: "sync" }),

        watch(() => settings.value.themeHueDynamic, enabled => {
          if (enabled) {
            currentDynamicHue = previewHue.value ?? settings.value.themeHue ?? DEFAULT_THEME_HUE
            dynamicElapsedMs = 0
            document.documentElement.dataset.dynamicHue = "true"
            ownsDynamicHueAttr = true
            applyDynamicHueFrame(currentDynamicHue)
            if (!document.hidden) resumeDynamicHue()
            else pauseDynamicHue()
          } else {
            pauseDynamicHue()
            if (ownsDynamicHueAttr) {
              delete document.documentElement.dataset.dynamicHue
              ownsDynamicHueAttr = false
            }
            applyThemeHueTokens(document.documentElement.style, previewHue.value ?? settings.value.themeHue, isDark.value)
          }
        }, { immediate: true, flush: "sync" }),

        useEventListener(document, "visibilitychange", () => {
          if (!settings.value.themeHueDynamic) return
          if (document.hidden) {
            pauseDynamicHue()
          } else {
            dynamicElapsedMs = 0
            applyDynamicHueFrame(currentDynamicHue)
            resumeDynamicHue()
          }
        }),

        watch(interfaceTextScale, value => {
          host.setInterfaceTextScale?.(value)
        }, { immediate: true, flush: "sync" }),

        watch(interfaceFont, value => {
          document.documentElement.style.setProperty("--ui-font-interface", value)
        }, { immediate: true, flush: "sync" }),

        watch(() => terminalTheme.value.background, value => {
          document.documentElement.style.setProperty("--ui-color-terminal", value)
        }, { immediate: true, flush: "sync" }),

        watch(locale, value => {
          document.documentElement.lang = intlLocale(value)
          i18n.global.locale.value = value
        }, { immediate: true, flush: "sync" }),
      ]
    })()
    await loading
    loading = undefined
  }

  function previewThemeHue(hue: number | null): void {
    previewHue.value = hue === null || !Number.isFinite(hue) ? null : Math.min(360, Math.max(0, hue))
  }

  async function set(patch: Partial<AppearanceSettings>): Promise<void> {
    if (saving.value || !ready.value) return
    saving.value = true
    error.value = null
    try {
      const next = validateAppearanceSettings({ ...settings.value, ...patch })
      const saved = api ? await api.set(next) : next
      if (!disposed) settings.value = saved
    } catch (reason) { if (!disposed) reportError(reason) }
    finally { saving.value = false }
  }

  onScopeDispose(() => {
    disposed = true
    unsubscribe?.()
    for (const stop of stopEffects) stop()
    stopEffects = []
    pauseDynamicHue()
    if (ownsDynamicHueAttr) {
      delete document.documentElement.dataset.dynamicHue
      ownsDynamicHueAttr = false
    }
  })
  return {
    settings, ready, saving, error, isDark, activeThemeHue, themeHue,
    interfaceFont, interfaceTextScale, supportsTextScale: !!host.setInterfaceTextScale, terminalFont, terminalLigatures, terminalTheme,
    initialize, previewThemeHue, set,
  }
})

type AppearanceStore = ReturnType<typeof defineAppearanceStore>
export const appearanceStoreKey: InjectionKey<AppearanceStore> = Symbol("client-appearance")

/** Nested machine apps reuse the client-owned store rather than resetting preferences. */
export function useAppearanceStore(pinia?: Pinia): AppearanceStore {
  return (!pinia && hasInjectionContext() ? inject(appearanceStoreKey, undefined) : undefined)
    ?? defineAppearanceStore(pinia)
}
