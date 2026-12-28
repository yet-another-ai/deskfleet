import { getClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { DockviewVue, type DockviewReadyEvent } from "dockview-vue"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../composables/usePlatformClient.ts"
import { i18n } from "../i18n/index.ts"
import { router } from "../router/index.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useTerminalsStore } from "../stores/terminals.ts"
import { catalogFixture, sessionId } from "../test/catalog.ts"
import { createTestUiShell, type TestUiShellContext } from "../test/ui-shell.ts"
import SessionWorkspaceView from "./SessionWorkspaceView.vue"

const mounted: Array<{ wrapper: VueWrapper; pinia: ReturnType<typeof createPinia>; shell?: TestUiShellContext }> = []

afterEach(async () => {
  for (const { wrapper, pinia, shell } of mounted.splice(0)) {
    wrapper.unmount()
    disposePinia(pinia)
    await shell?.dispose()
  }
  window.localStorage.clear()
  await router.replace("/")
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
  vi.spyOn(window, "matchMedia").mockImplementation(query =>
    Object.assign(new EventTarget(), { matches: matchesWidth(query), media: query }) as MediaQueryList,
  )
}

async function mountWorkspace(width: number) {
  mockViewportWidth(width)
  const pinia = createPinia()
  useFleetStore(pinia).catalog = catalogFixture()
  useTerminalsStore(pinia).loaded = true
  await router.replace(`/sessions/${sessionId}`)
  const clientApi: DeskfleetDesktopApi = { ...getClient(), platform: "linux" }
  const shell = await createTestUiShell({ api: clientApi })
  const wrapper = mount(SessionWorkspaceView, {
    props: { sessionId },
    attachTo: document.body,
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: clientApi, ...shell.provide },
      stubs: {
        SessionView: true,
        ChangesPanel: true,
        SourceControlPanel: true,
        GithubPanel: true,
        SessionDesktopPanel: true,
        WindowToolbar: true,
      },
    },
  })
  mounted.push({ wrapper, pinia, shell })
  await flushPromises()
  const { api } = wrapper.getComponent(DockviewVue).emitted("ready")![0]![0] as DockviewReadyEvent
  return { wrapper, api, pinia }
}

test.each([768, 960, 1023])(
  "does not auto-open the companion changes split pane at %dpx so chat is not squeezed, while still allowing manual open",
  async width => {
    const { wrapper, api, pinia } = await mountWorkspace(width)
    const layout = useLayoutStore(pinia)
    expect(layout.compact).toBe(false)
    expect(api.getPanel("chat")?.api.group.api.isVisible).toBe(true)
    expect(api.getPanel("changes")?.api.group.api.isVisible ?? false).toBe(false)

    // User can still explicitly open Changes from the + menu.
    const chatGroup = wrapper.get('[data-window-tab-id="chat"]').element.closest(".dv-groupview")!
    ;(chatGroup.querySelector('[aria-label="Add window"]') as HTMLButtonElement).click()
    await flushPromises()
    const changesItem = new DOMWrapper(document.body).get('[data-window-type="changes"]')
    expect(changesItem.attributes("data-disabled")).toBeUndefined()
    await changesItem.trigger("click")
    await flushPromises()
    expect(api.getPanel("changes")?.api.group.api.isVisible).toBe(true)
    expect(api.getPanel("changes")?.api.isVisible).toBe(true)
  },
)

test.each([1024, 1280])(
  "auto-opens the companion changes split pane on wider desktop viewports (%dpx)",
  async width => {
    const { api, pinia } = await mountWorkspace(width)
    const layout = useLayoutStore(pinia)
    expect(layout.compact).toBe(false)
    expect(api.getPanel("chat")?.api.group.api.isVisible).toBe(true)
    expect(api.getPanel("changes")?.api.group.api.isVisible).toBe(true)
    expect(api.getPanel("changes")?.api.isVisible).toBe(true)
  },
)
