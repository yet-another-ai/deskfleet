import { appearanceSettingsSchema } from "@deskfleet/protocol/settings-catalog"
import { isAppLocale, type AppLocale } from "./i18n.ts"
import { isTerminalThemeId, resolveTerminalTheme, validateTerminalColors, type TerminalColors, type TerminalThemeId } from "./terminal-theme.ts"

export const APPEARANCE_CHANNEL = "deskfleet:appearance"
export const APPEARANCE_CHANGED_EVENT = "deskfleet:appearance-changed"

/** Matches Nólëbase SpotlightStyle: Under = wash, Aside = left accent bar. */
export type ReadingSpotlightStyle = "under" | "aside"

export function isReadingSpotlightStyle(value: unknown): value is ReadingSpotlightStyle {
  return value === "under" || value === "aside"
}

export const DEFAULT_THEME_HUE = 272
export const INTERFACE_THEME_AUTO = "auto"
export const INTERFACE_THEME_DEFAULT = "default"
export const INTERFACE_TEXT_SCALES = [85, 100, 115, 130, 150] as const

export interface AppearanceSettings {
  language: "system" | AppLocale
  theme: "system" | "light" | "dark"
  /** Active interface theme plugin override: "auto" (follow seasonal themes), "default", or a theme plugin ID. */
  interfaceTheme: string
  /** Custom OKLCH hue in [0, 360], or null for the default DeskFleet palette. */
  themeHue: number | null
  /** Continuously cycle the theme hue across the spectrum. */
  themeHueDynamic: boolean
  /** Empty uses the application default; otherwise a CSS font-family list. */
  interfaceFont: string
  /** Device-local percentage on clients supporting interface text scaling. */
  interfaceTextScale?: number
  terminalFont: string
  terminalLigatures: boolean
  /** Whether light and dark UI modes use separate terminal presets and color overrides. */
  terminalSeparateThemes: boolean
  terminalTheme: TerminalThemeId
  /** Color overrides applied on top of the selected terminal preset. */
  terminalColors: Partial<TerminalColors>
  terminalLightTheme: TerminalThemeId
  terminalLightColors: Partial<TerminalColors>
  outlineAudio: boolean
  outlineAudioRgb: boolean
  outlineAudioMaxWidth: number
  outlineAudioDecayMs: number
  /** Highlight the hovered prose block/line while reading (Nólëbase-style box, no page dim). */
  readingSpotlight: boolean
  /** Spotlight visual style; defaults to Aside to match Nólëbase `defaultStyle`. */
  readingSpotlightStyle: ReadingSpotlightStyle
}

const { interfaceTextScale: _defaultInterfaceTextScale, ...parsedAppearanceDefaults } = appearanceSettingsSchema.parse({})

export const DEFAULT_APPEARANCE_SETTINGS: AppearanceSettings = {
  ...parsedAppearanceDefaults,
  language: parsedAppearanceDefaults.language as AppearanceSettings["language"],
  interfaceTheme: INTERFACE_THEME_AUTO,
  terminalTheme: parsedAppearanceDefaults.terminalTheme as TerminalThemeId,
  terminalLightTheme: parsedAppearanceDefaults.terminalLightTheme as TerminalThemeId,
}

export const DEFAULT_INTERFACE_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
export const DEFAULT_TERMINAL_FONT = 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace'

export interface AppearanceApi {
  get(): Promise<AppearanceSettings>
  set(value: AppearanceSettings): Promise<AppearanceSettings>
  onChanged(listener: (value: AppearanceSettings) => void): () => void
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isThemeHue(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 360)
}

function isInterfaceTheme(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 64
}

export function validateAppearanceSettings(value: unknown): AppearanceSettings {
  if (!value || typeof value !== "object"
    || !("language" in value) || (value.language !== "system" && !isAppLocale(value.language))
    || !("theme" in value) || (value.theme !== "system" && value.theme !== "light" && value.theme !== "dark")
    || ("interfaceTheme" in value && !isInterfaceTheme(value.interfaceTheme))
    || ("themeHue" in value && !isThemeHue(value.themeHue))
    || ("themeHueDynamic" in value && typeof value.themeHueDynamic !== "boolean")
    || !("interfaceFont" in value) || typeof value.interfaceFont !== "string"
    || !("terminalFont" in value) || typeof value.terminalFont !== "string"
    || ("terminalLigatures" in value && typeof value.terminalLigatures !== "boolean")
    || ("terminalSeparateThemes" in value && typeof value.terminalSeparateThemes !== "boolean")
    || ("terminalTheme" in value && !isTerminalThemeId(value.terminalTheme))
    || ("terminalLightTheme" in value && !isTerminalThemeId(value.terminalLightTheme))
    || ("outlineAudio" in value && typeof value.outlineAudio !== "boolean")
    || ("outlineAudioRgb" in value && typeof value.outlineAudioRgb !== "boolean")
    || ("outlineAudioMaxWidth" in value && !isNonNegativeNumber(value.outlineAudioMaxWidth))
    || ("outlineAudioDecayMs" in value && !isNonNegativeNumber(value.outlineAudioDecayMs))
    || ("readingSpotlight" in value && typeof value.readingSpotlight !== "boolean")
    || ("readingSpotlightStyle" in value && !isReadingSpotlightStyle(value.readingSpotlightStyle))) {
    throw new Error("Invalid appearance settings")
  }
  return {
    language: value.language,
    theme: value.theme,
    interfaceTheme: "interfaceTheme" in value && isInterfaceTheme(value.interfaceTheme)
      ? value.interfaceTheme.trim()
      : INTERFACE_THEME_AUTO,
    themeHue: "themeHue" in value && typeof value.themeHue === "number" ? value.themeHue : null,
    themeHueDynamic: "themeHueDynamic" in value && value.themeHueDynamic === true,
    interfaceFont: value.interfaceFont,
    ...("interfaceTextScale" in value && INTERFACE_TEXT_SCALES.some(scale => scale === value.interfaceTextScale)
      ? { interfaceTextScale: value.interfaceTextScale as number } : {}),
    terminalFont: value.terminalFont,
    terminalLigatures: "terminalLigatures" in value && value.terminalLigatures === true,
    terminalSeparateThemes: "terminalSeparateThemes" in value && value.terminalSeparateThemes === true,
    terminalTheme: "terminalTheme" in value ? value.terminalTheme as TerminalThemeId : "deskfleet",
    terminalColors: "terminalColors" in value ? validateTerminalColors(value.terminalColors) : {},
    terminalLightTheme: "terminalLightTheme" in value ? value.terminalLightTheme as TerminalThemeId : "catppuccin-latte",
    terminalLightColors: "terminalLightColors" in value ? validateTerminalColors(value.terminalLightColors) : {},
    outlineAudio: "outlineAudio" in value && value.outlineAudio === true,
    outlineAudioRgb: "outlineAudioRgb" in value && value.outlineAudioRgb === true,
    outlineAudioMaxWidth: "outlineAudioMaxWidth" in value && typeof value.outlineAudioMaxWidth === "number"
      ? value.outlineAudioMaxWidth
      : DEFAULT_APPEARANCE_SETTINGS.outlineAudioMaxWidth,
    outlineAudioDecayMs: "outlineAudioDecayMs" in value && typeof value.outlineAudioDecayMs === "number"
      ? value.outlineAudioDecayMs
      : DEFAULT_APPEARANCE_SETTINGS.outlineAudioDecayMs,
    readingSpotlight: "readingSpotlight" in value && value.readingSpotlight === true,
    readingSpotlightStyle: "readingSpotlightStyle" in value && isReadingSpotlightStyle(value.readingSpotlightStyle)
      ? value.readingSpotlightStyle
      : DEFAULT_APPEARANCE_SETTINGS.readingSpotlightStyle,
  }
}

export function resolveActiveTerminalTheme(
  settings: Pick<AppearanceSettings, "terminalSeparateThemes" | "terminalTheme" | "terminalColors" | "terminalLightTheme" | "terminalLightColors">,
  isDark: boolean,
): TerminalColors {
  return settings.terminalSeparateThemes && !isDark
    ? resolveTerminalTheme(settings.terminalLightTheme, settings.terminalLightColors)
    : resolveTerminalTheme(settings.terminalTheme, settings.terminalColors)
}
