import { isChristmasSeason } from "./seasonal.ts"

const christmasIconUrl = new URL("../assets/deskfleet-christmas.svg", import.meta.url).href
const defaultIconUrl = new URL("../assets/deskfleet.svg", import.meta.url).href

/** Keeps the browser tab favicon aligned with the active seasonal icon. */
export function syncSeasonalFavicon(date: Date = new Date()): void {
  if (typeof document === "undefined") return
  const festive = isChristmasSeason(date)
  const svgLink = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')
  if (!svgLink) return
  if (svgLink.dataset.defaultHref === undefined) {
    svgLink.dataset.defaultHref = svgLink.getAttribute("href") ?? defaultIconUrl
  }
  const target = festive ? christmasIconUrl : svgLink.dataset.defaultHref
  if (svgLink.getAttribute("href") !== target) svgLink.setAttribute("href", target)
}
