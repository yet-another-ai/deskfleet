import type { RouteLocationResolvedGeneric } from "vue-router"

export type NavigationMotion = "none" | "peer" | "enter" | "return"
export interface NavigationTransition { key: string; motion: NavigationMotion }
type NavigationLocation = Pick<RouteLocationResolvedGeneric, "name" | "path" | "params">

/** Matches Tailwind/UnoCSS `max-md` (`< 768px`), where Settings switches from split panes to two-level pages. */
export const COMPACT_SETTINGS_QUERY = "(max-width: 767.9px)"

export function isCompactSettingsViewport(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(COMPACT_SETTINGS_QUERY).matches
}

/** Animation identity is independent of Vue's component key and URL view state. */
export function navigationKey(route: NavigationLocation): string {
  return JSON.stringify([
    route.name == null ? route.path : String(route.name),
    Object.keys(route.params).sort().map(name => [name, route.params[name]]),
  ])
}

const isSub = (name: unknown, prefix: string) => typeof name === "string" && name.startsWith(prefix)

/** Direction describes the visible page relationship, regardless of push/replace/history. */
export function resolveNavigationMotion(
  to: NavigationLocation,
  from: NavigationLocation,
  compactSettings = isCompactSettingsViewport(),
): NavigationMotion {
  if (navigationKey(to) === navigationKey(from)) return "none"
  if (from.name === "settings-developer" && to.name === "settings-developer-nat") return "enter"
  if (from.name === "settings-developer-nat" && to.name === "settings-developer") return "return"
  if ((from.name === "settings" && isSub(to.name, "settings-")) || (from.name === "site-admin" && isSub(to.name, "site-admin-"))) return "enter"
  if ((isSub(from.name, "settings-") && to.name === "settings") || (isSub(from.name, "site-admin-") && to.name === "site-admin")) return "return"
  if (from.name === "team-settings" && (to.name === "team-settings-general" || (compactSettings && isSub(to.name, "team-settings-")))) return "enter"
  if (to.name === "team-settings" && (from.name === "team-settings-general" || (compactSettings && isSub(from.name, "team-settings-")))) return "return"
  if (from.name === "schedules" && to.name === "schedules") {
    if (!from.params.scheduleId && to.params.scheduleId) return "enter"
    if (from.params.scheduleId && !to.params.scheduleId) return "return"
  }
  return "peer"
}
