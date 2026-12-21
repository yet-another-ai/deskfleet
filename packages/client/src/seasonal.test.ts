import { expect, test } from "vitest"
import { desiredSeasonalAppIcon, isChristmasSeason, seasonalIconPromptToken } from "./seasonal.ts"

test("seasonal date helpers activate Christmas from December 20 through December 26", () => {
  expect(isChristmasSeason(new Date(2026, 11, 19, 23, 59, 59))).toBe(false)
  expect(desiredSeasonalAppIcon(new Date(2026, 11, 19, 23, 59, 59))).toBe("default")

  expect(isChristmasSeason(new Date(2026, 11, 20, 0, 0, 0))).toBe(true)
  expect(desiredSeasonalAppIcon(new Date(2026, 11, 25, 12, 0, 0))).toBe("christmas")
  expect(isChristmasSeason(new Date(2026, 11, 26, 23, 59, 59))).toBe(true)

  expect(isChristmasSeason(new Date(2026, 11, 27, 0, 0, 0))).toBe(false)
  expect(desiredSeasonalAppIcon(new Date(2026, 11, 27, 0, 0, 0))).toBe("default")
})

test("seasonalIconPromptToken groups late-December and January reverts under the same season", () => {
  expect(seasonalIconPromptToken("christmas", new Date(2026, 11, 21))).toBe("2026:christmas")
  expect(seasonalIconPromptToken("default", new Date(2026, 11, 27))).toBe("2026:default")
  expect(seasonalIconPromptToken("default", new Date(2027, 0, 3))).toBe("2026:default")
  expect(seasonalIconPromptToken("christmas", new Date(2027, 11, 21))).toBe("2027:christmas")
})
