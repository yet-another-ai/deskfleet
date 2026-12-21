import { INTERFACE_THEME_AUTO, INTERFACE_THEME_DEFAULT } from "./appearance.ts"

export type AppIconVariant = "default" | "christmas"

export interface ThemeMatchable {
  readonly id: string
  readonly isSeasonalActive?: (date?: Date) => boolean
  readonly priority?: number
}

const CHRISTMAS_MONTH_INDEX = 11
const CHRISTMAS_START_DAY = 20
const CHRISTMAS_END_DAY = 26

/** Returns true during the local Christmas week (December 20–26). */
export function isChristmasSeason(date: Date = new Date()): boolean {
  return date.getMonth() === CHRISTMAS_MONTH_INDEX
    && date.getDate() >= CHRISTMAS_START_DAY
    && date.getDate() <= CHRISTMAS_END_DAY
}

/** Resolves the active theme contribution for an `interfaceTheme` preference ("auto" | "default" | id). */
export function resolveActiveThemeEntry<T extends ThemeMatchable>(
  entries: readonly T[],
  preference: string = INTERFACE_THEME_AUTO,
  date: Date = new Date(),
): T | undefined {
  if (preference === INTERFACE_THEME_DEFAULT) return undefined
  if (preference === INTERFACE_THEME_AUTO) {
    let best: T | undefined
    for (const entry of entries) {
      if (!entry.isSeasonalActive?.(date)) continue
      if (!best || (entry.priority ?? 0) >= (best.priority ?? 0)) best = entry
    }
    return best
  }
  return entries.find(entry => entry.id === preference)
}

/**
 * Stable per-season prompt token so a declined automatic mobile icon prompt is
 * remembered once per Christmas season (or once per post-Christmas revert window).
 */
export function seasonalIconPromptToken(target: AppIconVariant, date: Date = new Date()): string {
  const year = date.getFullYear()
  if (target === "christmas") return `${year}:christmas`
  const seasonYear = date.getMonth() === CHRISTMAS_MONTH_INDEX && date.getDate() > CHRISTMAS_END_DAY ? year : year - 1
  return `${seasonYear}:default`
}
