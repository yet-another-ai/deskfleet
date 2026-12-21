import { afterEach, expect, test } from "vitest"
import { syncSeasonalFavicon } from "./seasonal-favicon.ts"

afterEach(() => {
  document.head.innerHTML = ""
})

test("syncSeasonalFavicon swaps the SVG favicon during Christmas and restores it afterward", () => {
  const link = document.createElement("link")
  link.setAttribute("rel", "icon")
  link.setAttribute("type", "image/svg+xml")
  link.setAttribute("href", "/favicon.svg")
  document.head.append(link)

  syncSeasonalFavicon(new Date(2026, 11, 25))
  expect(link.getAttribute("href")).toContain("deskfleet-christmas.svg")

  syncSeasonalFavicon(new Date(2026, 11, 27))
  expect(link.getAttribute("href")).toBe("/favicon.svg")
})
