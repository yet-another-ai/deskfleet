import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { ref } from "vue"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { ActiveNativeDesktop, NativeDesktopApi } from "@deskfleet/client/native-desktop"
import { getClient } from "@deskfleet/client/platform"
import { accountSessionKey, type AccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import ActiveRemoteDesktops from "./ActiveRemoteDesktops.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
const initialInnerWidth = window.innerWidth

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) {
    disposePinia(pinia)
    pinia = undefined
  }
  window.innerWidth = initialInnerWidth
  window.dispatchEvent(new Event("resize"))
  i18n.global.locale.value = "en-US"
  vi.restoreAllMocks()
})

test("filters active sessions by team, disambiguates multi-display labels, and closes compact sidebar only on present", async () => {
  window.innerWidth = 390
  window.dispatchEvent(new Event("resize"))

  let current: ActiveNativeDesktop[] = [
    {
      sessionId: "desktop-1",
      target: { teamId: "team-1", machineId: "m1" },
      displayId: 1,
      title: "Mac Studio",
      display: "Studio Display",
      status: "connected",
      presentation: "drawer",
    },
    {
      sessionId: "desktop-2",
      target: { teamId: "team-1", machineId: "m2" },
      displayId: 1,
      title: "",
      status: "connecting",
      presentation: "hidden",
    },
    {
      sessionId: "desktop-other-team",
      target: { teamId: "team-2", machineId: "m9" },
      displayId: 1,
      title: "Other Team Host",
      status: "connected",
      presentation: "hidden",
    },
  ]
  const listeners = new Set<(sessions: ActiveNativeDesktop[]) => void>()
  const present = vi.fn(async (_sessionId: string) => {})
  const disconnect = vi.fn(async (_sessionId: string) => {})
  const nativeDesktop: NativeDesktopApi = {
    open: vi.fn(async () => {}),
    getActive: () => current,
    onActiveChanged: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    present,
    disconnect,
  }

  pinia = createPinia()
  setActivePinia(pinia)
  const client: DeskfleetDesktopApi = { ...getClient(), platform: "web", mobile: true, nativeDesktop }
  const account = {
    teamId: ref("team-1"),
    machines: ref([{ id: "m2", name: "Linux Box" }]),
  } as unknown as AccountSession

  wrapper = mount(ActiveRemoteDesktops, {
    global: {
      plugins: [pinia, i18n],
      provide: {
        [platformClientKey as symbol]: client,
        [accountSessionKey as symbol]: account,
      },
    },
  })
  await flushPromises()

  const rows = wrapper.findAll("[data-active-remote-desktops] li")
  expect(rows).toHaveLength(2)
  expect(rows[0]!.get("[data-active-desktop-present]").text()).toContain("Mac Studio · Studio Display")
  expect(rows[1]!.get("[data-active-desktop-present]").text()).toBe("Linux BoxConnecting…")

  const layout = useLayoutStore()
  expect(layout.compact).toBe(true)
  layout.sidebarOpen = true

  await rows[0]!.get("[data-active-desktop-disconnect]").trigger("click")
  expect(disconnect).toHaveBeenCalledExactlyOnceWith("desktop-1")
  expect(layout.sidebarOpen).toBe(true)

  await rows[1]!.get("[data-active-desktop-present]").trigger("click")
  expect(present).toHaveBeenCalledExactlyOnceWith("desktop-2")
  expect(layout.sidebarOpen).toBe(false)

  current = []
  for (const listener of listeners) listener(current)
  await flushPromises()
  expect(wrapper.find("[data-active-remote-desktops]").exists()).toBe(false)
})
