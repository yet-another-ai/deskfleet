import { expect, test } from "vitest"
import { isChristmasSeason } from "./seasonal.ts"

test("isChristmasSeason is true from December 20 through December 26 in local time", () => {
  expect(isChristmasSeason(new Date(2026, 11, 19, 23, 59, 59))).toBe(false)
  expect(isChristmasSeason(new Date(2026, 11, 20, 0, 0, 0))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 21, 16, 40, 0))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 25, 12, 0, 0))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 26, 23, 59, 59))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 27, 0, 0, 0))).toBe(false)
  expect(isChristmasSeason(new Date(2026, 6, 25, 12, 0, 0))).toBe(false)
})
