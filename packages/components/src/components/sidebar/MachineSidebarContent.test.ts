import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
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
  vi.spyOn(fleet, "refreshLocal").mockImplementation(async () => {
    fleet.localDesktopTarget = { ...fleet.localDesktopTarget, online: true }
  })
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
  expect(fleet.refreshLocal).toHaveBeenCalledWith({ background: true })
  expect(agents.refresh).toHaveBeenCalledWith(undefined, { background: true })
  expect(providers.refresh).toHaveBeenCalledWith({ background: true })
  wrapper.unmount()
})
