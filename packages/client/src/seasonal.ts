export type AppIconVariant = "default" | "christmas"

const CHRISTMAS_MONTH_INDEX = 11
const CHRISTMAS_START_DAY = 20
const CHRISTMAS_END_DAY = 26

/** Returns true during the local Christmas week (December 20–26). */
export function isChristmasSeason(date: Date = new Date()): boolean {
  return date.getMonth() === CHRISTMAS_MONTH_INDEX
    && date.getDate() >= CHRISTMAS_START_DAY
    && date.getDate() <= CHRISTMAS_END_DAY
}

/** Returns the seasonal app icon matching the local calendar date. */
export function desiredSeasonalAppIcon(date: Date = new Date()): AppIconVariant {
  return isChristmasSeason(date) ? "christmas" : "default"
}

/**
 * Stable per-season prompt token so a declined mobile icon switch is remembered
 * once per Christmas season (or once per post-Christmas revert window).
 */
export function seasonalIconPromptToken(target: AppIconVariant, date: Date = new Date()): string {
  const year = date.getFullYear()
  if (target === "christmas") return `${year}:christmas`
  // Late December (27–31) belongs to the same post-Christmas revert cycle as the following January–November.
  const seasonYear = date.getMonth() === CHRISTMAS_MONTH_INDEX && date.getDate() > CHRISTMAS_END_DAY ? year : year - 1
  return `${seasonYear}:default`
}
