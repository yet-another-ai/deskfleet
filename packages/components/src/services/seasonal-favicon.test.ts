import { afterEach, expect, test } from "vitest"
import { syncThemeFavicon } from "./seasonal-favicon.ts"

afterEach(() => {
  document.head.innerHTML = ""
})

test("syncThemeFavicon swaps the SVG favicon for an active theme and restores the default", () => {
  const link = document.createElement("link")
  link.setAttribute("rel", "icon")
  link.setAttribute("type", "image/svg+xml")
  link.setAttribute("href", "/favicon.svg")
  document.head.append(link)

  syncThemeFavicon("/deskfleet-christmas.svg")
  expect(link.getAttribute("href")).toBe("/deskfleet-christmas.svg")

  syncThemeFavicon(undefined)
  expect(link.getAttribute("href")).toBe("/favicon.svg")
})
