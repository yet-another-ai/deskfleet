import { createMemoryHistory, createRouter } from "vue-router"
import { expect, test } from "vitest"
import { navigationKey, resolveNavigationMotion, type NavigationMotion } from "./navigation-motion.ts"

const page = { render: () => null }
const router = createRouter({ history: createMemoryHistory(), routes: [
  { path: "/", name: "new-session", component: page },
  { path: "/search", name: "search", component: page },
  { path: "/schedules/:scheduleId?", name: "schedules", component: page },
  { path: "/sessions/:sessionId", name: "session", component: page },
  { path: "/machines/:machineId/control", name: "machine-control", component: page },
  { path: "/settings", name: "settings", component: page },
  { path: "/settings/appearance", name: "settings-appearance", component: page },
  { path: "/settings/developer", name: "settings-developer", component: page },
  { path: "/settings/developer/nat", name: "settings-developer-nat", component: page },
  { path: "/team/settings", name: "team-settings", component: page },
  { path: "/team/settings/general", name: "team-settings-general", component: page },
  { path: "/team/settings/plans", name: "team-settings-plans", component: page },
  { path: "/admin", name: "site-admin", component: page },
  { path: "/admin/settings", name: "site-admin-settings", component: page },
  { path: "/:pathMatch(.*)*", component: page },
] })

test.each<[string, string, NavigationMotion, boolean?]>([
  ["/", "/search", "peer"],
  ["/settings", "/settings/appearance", "enter"],
  ["/settings/appearance", "/settings", "return"],
  ["/settings/appearance", "/settings/developer", "peer"],
  ["/settings/developer", "/settings/developer/nat", "enter"],
  ["/settings/developer/nat", "/settings/developer", "return"],
  ["/admin", "/admin/settings", "enter"],
  ["/admin/settings", "/admin", "return"],
  ["/team/settings", "/team/settings/general", "enter"],
  ["/team/settings/general", "/team/settings", "return"],
  ["/team/settings", "/team/settings/plans", "peer", false],
  ["/team/settings", "/team/settings/plans", "enter", true],
  ["/team/settings/plans", "/team/settings", "return", true],
  ["/schedules", "/schedules/new", "enter"],
  ["/schedules", "/schedules/task-1", "enter"],
  ["/schedules/new", "/schedules", "return"],
  ["/schedules/task-1", "/schedules", "return"],
  ["/schedules/new", "/schedules/task-1", "peer"],
  ["/schedules/task-1", "/schedules/task-2", "peer"],
  ["/sessions/a", "/sessions/b", "peer"],
  ["/machines/a/control", "/machines/b/control", "peer"],
  ["/search?q=first", "/search?q=second&kind=chat", "none"],
  ["/sessions/a?entry=first", "/sessions/a?entry=second", "none"],
  ["/machines/a/control?tab=terminal", "/machines/a/control?tab=desktop", "none"],
  ["/schedules/task-1", "/schedules/task-1#details", "none"],
  ["/unknown/one", "/unknown/two", "peer"],
])("%s → %s uses %s motion (compact: %s)", (from, to, motion, compact = false) => {
  expect(resolveNavigationMotion(router.resolve(to), router.resolve(from), compact)).toBe(motion)
})

test("animation keys sort parameter names and retain array order without including query or hash", () => {
  const first = { ...router.resolve("/sessions/a?entry=first#message"), params: { machineId: "m1", sessionId: "a", directories: ["one", "two"] } }
  const reordered = { ...router.resolve("/sessions/a?entry=second#other"), params: { directories: ["one", "two"], sessionId: "a", machineId: "m1" } }
  expect(navigationKey(first)).toBe(navigationKey(reordered))
  expect(navigationKey({ ...first, params: { ...first.params, directories: ["two", "one"] } })).not.toBe(navigationKey(first))
})
