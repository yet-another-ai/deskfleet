import { expect, test } from "vitest"
import { isChristmasSeason, resolveActiveThemeEntry, seasonalIconPromptToken } from "./seasonal.ts"

test("isChristmasSeason is true from December 20 through December 26 in local time", () => {
  expect(isChristmasSeason(new Date(2026, 11, 19, 23, 59, 59))).toBe(false)
  expect(isChristmasSeason(new Date(2026, 11, 20, 0, 0, 0))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 25, 12, 0, 0))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 26, 23, 59, 59))).toBe(true)
  expect(isChristmasSeason(new Date(2026, 11, 27, 0, 0, 0))).toBe(false)
})

test("resolveActiveThemeEntry honors auto, default, and explicit plugin theme IDs", () => {
  const entries = [
    { id: "christmas", isSeasonalActive: isChristmasSeason, priority: 10 },
    { id: "custom-neon", priority: 1 },
  ]
  const dec25 = new Date(2026, 11, 25, 12, 0, 0)
  const dec27 = new Date(2026, 11, 27, 12, 0, 0)

  expect(resolveActiveThemeEntry(entries, "auto", dec25)?.id).toBe("christmas")
  expect(resolveActiveThemeEntry(entries, "auto", dec27)).toBeUndefined()
  expect(resolveActiveThemeEntry(entries, "default", dec25)).toBeUndefined()
  expect(resolveActiveThemeEntry(entries, "christmas", dec27)?.id).toBe("christmas")
  expect(resolveActiveThemeEntry(entries, "custom-neon", dec25)?.id).toBe("custom-neon")
  expect(resolveActiveThemeEntry(entries, "missing-plugin", dec25)).toBeUndefined()
})

test("seasonalIconPromptToken groups late-December and January reverts under the same season", () => {
  expect(seasonalIconPromptToken("christmas", new Date(2026, 11, 21))).toBe("2026:christmas")
  expect(seasonalIconPromptToken("default", new Date(2026, 11, 27))).toBe("2026:default")
  expect(seasonalIconPromptToken("default", new Date(2027, 0, 3))).toBe("2026:default")
  expect(seasonalIconPromptToken("christmas", new Date(2027, 11, 21))).toBe("2027:christmas")
})
