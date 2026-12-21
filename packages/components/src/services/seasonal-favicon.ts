const defaultIconUrl = new URL("../assets/deskfleet.svg", import.meta.url).href

/** Syncs the browser tab SVG favicon to the active theme override (or restores the default favicon). */
export function syncThemeFavicon(faviconUrl?: string): void {
  if (typeof document === "undefined") return
  const svgLink = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]')
  if (!svgLink) return
  if (svgLink.dataset.defaultHref === undefined) {
    svgLink.dataset.defaultHref = svgLink.getAttribute("href") ?? defaultIconUrl
  }
  const target = faviconUrl ?? svgLink.dataset.defaultHref
  if (svgLink.getAttribute("href") !== target) svgLink.setAttribute("href", target)
}
