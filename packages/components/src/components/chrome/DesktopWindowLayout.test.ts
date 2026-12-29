import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import DesktopWindowLayout from "./DesktopWindowLayout.vue"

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

test.each(["linux", "darwin"] as const)(
  "chromeless %s window stays clean on its initial scoped route and exposes Back + Home controls when route diverges",
  async platform => {
    const initialPath = "/sessions/30?window=chromeless&machine=local-daemon"
    window.location.hash = `#${initialPath}`
    await router.replace(initialPath)
    const pinia = createPinia()
    const clientApi: DeskfleetDesktopApi = { ...getClient(), platform }
    const wrapper = mount(DesktopWindowLayout, {
      attachTo: document.body,
      props: {
        windows: [{ id: "chat", title: "Chat" }],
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

    // On the initial scoped route, macOS reserves traffic-light space while no history/home buttons appear.
    expect(wrapper.find("[data-window-toolbar-group].pl-20").exists()).toBe(platform === "darwin")
    expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(false)
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(false)

    // Navigating to another session inside the chromeless window reveals Back + Home controls.
    await router.push("/sessions/42")
    await flushPromises()
    expect(wrapper.find("[data-window-toolbar-group].pl-20").exists()).toBe(platform === "darwin")
    expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(true)
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(true)

    // Home returns to the full initial scoped location even after replace().
    await router.replace("/sessions/99")
    await flushPromises()
    await wrapper.get("[data-chromeless-home]").trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.fullPath).toBe(initialPath)
    expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(false)
    expect(wrapper.find("[data-chromeless-home]").exists()).toBe(false)
  },
)

test("desktop Dockview toolbar keeps Back and Forward after the sidebar collapses", async () => {
  const pinia = createPinia()
  const wrapper = mount(DesktopWindowLayout, {
    attachTo: document.body,
    props: {
      windows: [{ id: "chat", title: "Chat" }],
      actions: [],
      defaultActiveId: "chat",
      showAddMenu: false,
    },
    slots: { "panel-chat": "<div data-panel-chat>Chat</div>" },
    global: { plugins: [pinia, router, i18n] },
  })
  mounted.push({ wrapper, pinia })
  await flushPromises()
  expect(wrapper.find('button[aria-label="Back"]').exists()).toBe(true)
  expect(wrapper.find('button[aria-label="Forward"]').exists()).toBe(true)
  expect(wrapper.find('[aria-label="Hide sidebar"]').exists()).toBe(true)
})

