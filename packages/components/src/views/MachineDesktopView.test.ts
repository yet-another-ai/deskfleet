import { client as platformClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { defineComponent, reactive } from "vue"
import { createMemoryHistory, createRouter, type LocationQueryRaw } from "vue-router"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../i18n/index.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { createTestUiShell } from "../test/ui-shell.ts"
import MachineDesktopView from "./MachineDesktopView.vue"

const DesktopStub = defineComponent({
  name: "DesktopView",
  props: ["machineId", "initialDisplayId", "autoConnect"],
  template: '<div data-desktop-stub :data-machine-id="machineId" :data-display-id="initialDisplayId ?? \'\'" :data-auto-connect="String(autoConnect)" />',
})

const originalTarget = platformClient.target
const cleanup: (() => void | Promise<void>)[] = []

afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
  platformClient.target = originalTarget
  vi.restoreAllMocks()
})

async function setup(options: { local?: boolean; query?: LocationQueryRaw } = {}) {
  const testShell = await createTestUiShell({ api: platformClient })
  platformClient.target = reactive({ id: "local-daemon", local: options.local === true })
  const pinia = createPinia()
  setActivePinia(pinia)
  const fleet = useFleetStore(pinia)
  fleet.localDesktopTarget = { id: "local-daemon", name: "Runner", online: true, desktop: true }
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/machines/:machineId/desktop", name: "machine-desktop", component: MachineDesktopView, props: true },
      { path: "/machines/:machineId/control", name: "machine-control", component: { template: '<div data-machine-control />' } },
    ],
  })
  await router.push({ name: "machine-desktop", params: { machineId: "local-daemon" }, query: options.query })
  await router.isReady()
  const wrapper: VueWrapper = mount({ template: "<RouterView />" }, {
    global: {
      plugins: [pinia, router, i18n],
      provide: testShell.provide,
      stubs: { DesktopView: DesktopStub, WindowToolbar: true },
    },
  })
  cleanup.push(async () => {
    wrapper.unmount()
    disposePinia(pinia)
    await testShell.dispose()
  })
  await flushPromises()
  return { wrapper, router }
}

test("renders full-window DesktopView with display, connect query parameters, and a back action for a remote machine", async () => {
  const { wrapper, router } = await setup({ query: { display: "2", connect: "1" } })
  expect(wrapper.get("[data-machine-desktop-header]").text()).toContain("Runner")
  expect(wrapper.getComponent(DesktopStub).props()).toEqual({
    machineId: "local-daemon",
    initialDisplayId: 2,
    autoConnect: true,
  })
  await wrapper.get('button[aria-label="Back"]').trigger("click")
  await flushPromises()
  expect(router.currentRoute.value).toMatchObject({ name: "machine-control", params: { machineId: "local-daemon" } })
})

test("redirects a local machine desktop route to machine-control without mounting DesktopView", async () => {
  const { wrapper, router } = await setup({ local: true, query: { display: "2", connect: "1" } })
  expect(router.currentRoute.value).toMatchObject({ name: "machine-control", params: { machineId: "local-daemon" } })
  expect(wrapper.findComponent(DesktopStub).exists()).toBe(false)
})
