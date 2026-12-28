import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import DesktopWindowLayout from "./DesktopWindowLayout.vue"
import type { WindowItem } from "./window-manager-types.ts"

const mounted: Array<{ wrapper: VueWrapper; pinia: ReturnType<typeof createPinia> }> = []

afterEach(async () => {
  for (const { wrapper, pinia } of mounted.splice(0)) {
    wrapper.unmount()
    disposePinia(pinia)
  }
  window.localStorage.clear()
  window.sessionStorage.clear()
  await router.replace("/")
  window.location.hash = ""
  vi.restoreAllMocks()
})

const windows: WindowItem[] = [
  { id: "chat", title: "Chat" },
]

async function mountChromeless(initialPath: string, platform: DeskfleetDesktopApi["platform"] = "linux") {
  window.location.hash = `#${initialPath}`
  await router.replace(initialPath)
  const pinia = createPinia()
  const clientApi: DeskfleetDesktopApi = { ...getClient(), platform }
  const wrapper = mount(DesktopWindowLayout, {
    attachTo: document.body,
    props: {
      windows,
      actions: [],
      defaultActiveId: "chat",
      showAddMenu: false,
    },
    slots: {
      "panel-chat": "<div data-panel-chat>Chat</div>",
    },
    global: {
      plugins: [pinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: clientApi,
      },
    },
  })
  mounted.push({ wrapper, pinia })
  await flushPromises()
  return { wrapper, pinia }
}

test.each(["linux", "darwin"] as const)(
  "chromeless %s window stays clean on its initial scoped route and exposes Back + Home controls when route diverges",
  async platform => {
    const { wrapper, pinia } = await mountChromeless("/sessions/30?window=chromeless&machine=local-daemon", platform)
    const layout = useLayoutStore(pinia)
    expect(layout.shellScope.chromeless).toBe(true)
    expect(layout.sidebarOpen).toBe(false)

    // On the initial scoped route, no history/home escape buttons clutter the chromeless header.
    expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(false)
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(false)

    // Clicking an internal link navigates to a different route inside the chromeless window.
    await router.push("/sessions/42")
    await flushPromises()

    expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(true)
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(true)

    // Home returns the chromeless window to its initial scoped route even after multiple hops or replace().
    await router.replace("/machines/local-daemon/control")
    await flushPromises()
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(true)

    await wrapper.get("[data-chromeless-home]").trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.path).toBe("/sessions/30")
    expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(false)
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(false)
  },
)
