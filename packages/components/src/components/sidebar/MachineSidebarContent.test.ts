import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { client } from "@deskfleet/client/platform"
import { catalogFixture } from "../../test/catalog.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import MachineSidebarContent from "./MachineSidebarContent.vue"

let pinia: ReturnType<typeof createPinia> | undefined

afterEach(() => {
  if (pinia) disposePinia(pinia)
  pinia = undefined
  vi.restoreAllMocks()
})

test("marks automatic on-mount machine sidebar refreshes as background requests", async () => {
  pinia = createPinia()
  setActivePinia(pinia)
  const fleet = useFleetStore()
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  const terminals = useTerminalsStore()
  vi.spyOn(client.desktop, "target").mockResolvedValue({ ...fleet.localDesktopTarget, online: true })
  const inventory = Promise.withResolvers<ReturnType<typeof catalogFixture>>()
  vi.spyOn(client.catalog, "list").mockReturnValue(inventory.promise)
  vi.spyOn(agents, "refresh").mockResolvedValue()
  vi.spyOn(providers, "refresh").mockResolvedValue()
  vi.spyOn(terminals, "refresh").mockResolvedValue()

  const wrapper = mount(MachineSidebarContent, {
    global: {
      plugins: [pinia],
      stubs: { MachineSection: true },
    },
  })
  await flushPromises()
  expect(client.desktop.target).toHaveBeenCalledWith({ background: true })
  expect(client.catalog.list).toHaveBeenCalledWith({ background: true })
  expect(fleet.catalog).toBeNull()
  expect(agents.refresh).toHaveBeenCalledWith(undefined, { background: true })
  expect(providers.refresh).toHaveBeenCalledWith({ background: true })
  inventory.resolve(catalogFixture())
  await flushPromises()
  wrapper.unmount()
})
