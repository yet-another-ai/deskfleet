const CHRISTMAS_MONTH_INDEX = 11
const CHRISTMAS_START_DAY = 20
const CHRISTMAS_END_DAY = 26

/** Returns true during the local Christmas week (December 20–26). */
export function isChristmasSeason(date: Date = new Date()): boolean {
  return date.getMonth() === CHRISTMAS_MONTH_INDEX
    && date.getDate() >= CHRISTMAS_START_DAY
    && date.getDate() <= CHRISTMAS_END_DAY
}
