import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { router } from "../router/index.ts"
import { useLayoutStore } from "./layout.ts"

const piniaInstances: Array<ReturnType<typeof createPinia>> = []

afterEach(async () => {
  for (const pinia of piniaInstances.splice(0)) disposePinia(pinia)
  window.localStorage.clear()
  window.sessionStorage.clear()
  await router.replace("/")
  window.location.hash = ""
  vi.restoreAllMocks()
})

function mockViewportWidth(width: number) {
  const matchesWidth = (query: string) => {
    const max = query.match(/max-width:\s*([\d.]+)px/u)
    if (max) return width <= Number(max[1])
    const min = query.match(/min-width:\s*([\d.]+)px/u)
    if (min) return width >= Number(min[1])
    return false
  }
  const queries: Array<EventTarget & { matches: boolean; media: string }> = []
  vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const media = Object.assign(new EventTarget(), { matches: matchesWidth(query), media: query })
    queries.push(media)
    return media as MediaQueryList
  })
  return (next: number) => {
    width = next
    for (const media of queries) {
      media.matches = matchesWidth(media.media)
      media.dispatchEvent(Object.assign(new Event("change"), { matches: media.matches }))
    }
  }
}

test("autoOpenSplit stays false in 768px-1023px desktop viewports and turns true at 1024px+", () => {
  const setWidth = mockViewportWidth(768)
  const pinia = createPinia()
  piniaInstances.push(pinia)
  const layout = useLayoutStore(pinia)

  expect(layout.compact).toBe(false)
  expect(layout.autoOpenSplit).toBe(false)

  setWidth(1023)
  expect(layout.compact).toBe(false)
  expect(layout.autoOpenSplit).toBe(false)

  setWidth(1024)
  expect(layout.compact).toBe(false)
  expect(layout.autoOpenSplit).toBe(true)

  setWidth(640)
  expect(layout.compact).toBe(true)
  expect(layout.autoOpenSplit).toBe(false)
})

test("tracks chromeless route divergence and restores the initial scoped route", async () => {
  const initialPath = "/sessions/30?window=chromeless&machine=local-daemon"
  window.location.hash = `#${initialPath}`
  await router.replace(initialPath)
  const pinia = createPinia()
  piniaInstances.push(pinia)
  const layout = useLayoutStore(pinia)

  expect(layout.shellScope.chromeless).toBe(true)
  expect(layout.chromelessRouteDiverged).toBe(false)

  await router.push("/worktrees/wt-1")
  expect(layout.chromelessRouteDiverged).toBe(true)

  await router.replace("/settings/github")
  expect(layout.chromelessRouteDiverged).toBe(true)

  layout.returnToScopedRoute()
  await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(initialPath))
  expect(layout.chromelessRouteDiverged).toBe(false)
})

test("non-chromeless windows never report chromeless route divergence", async () => {
  await router.replace("/sessions/30")
  const pinia = createPinia()
  piniaInstances.push(pinia)
  const layout = useLayoutStore(pinia)

  expect(layout.shellScope.chromeless).toBe(false)
  expect(layout.chromelessRouteDiverged).toBe(false)
  await router.push("/settings/agents")
  expect(layout.chromelessRouteDiverged).toBe(false)
})
