import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { RemoteControlMiniApi, RemoteControlMiniState } from "@deskfleet/client/remote-control"
import { i18n } from "../../i18n/index.ts"
import RemoteControlMiniWindow from "./RemoteControlMiniWindow.vue"

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined })

function setup(state: RemoteControlMiniState, overrides: Partial<RemoteControlMiniApi> = {}) {
  let update!: (state: RemoteControlMiniState) => void
  const unsubscribe = vi.fn()
  const api: RemoteControlMiniApi = {
    state: vi.fn(async () => state),
    onChanged: listener => { update = listener; return unsubscribe },
    ...overrides,
  }
  wrapper = mount(RemoteControlMiniWindow, { props: { api }, global: { plugins: [i18n] } })
  return { view: wrapper, api, update, unsubscribe }
}

test("shows the person controlling this computer with their avatar and email", async () => {
  const state: RemoteControlMiniState = {
    controllers: [{ peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" }],
  }
  const { view } = setup(state)
  await flushPromises()
  expect(view.get('[data-testid="remote-control-mini"]').attributes("role")).toBe("status")
  expect(view.get('[data-testid="remote-control-mini"]').attributes("aria-label")).toBe("Remote control indicator")
  expect(view.text()).toContain("Remote control active")
  expect(view.text()).toContain("Ada Lovelace")
  expect(view.text()).toContain("ada@example.test")
  expect(view.text()).toContain("AL")
  expect(view.get("[data-controller-peer-id]").attributes("title")).toBe("ada@example.test")
})

test("uses a generic person label and action when identity is still unresolved", async () => {
  const { view } = setup({ controllers: [{ peerId: "peer-2", userId: "unknown" }] })
  await flushPromises()
  expect(view.text()).toContain("Someone")
  expect(view.text()).toContain("Controlling this computer")
  expect(view.text()).toContain("?")
})

test("follows controller changes and cleans up its subscription", async () => {
  const { view, update, unsubscribe } = setup({ controllers: [{ peerId: "peer-1", userId: "u1", name: "Ada" }] })
  await flushPromises()
  update({ controllers: [{ peerId: "peer-2", userId: "u2", name: "Grace Hopper" }, { peerId: "peer-3", userId: "u3" }] })
  await flushPromises()
  expect(view.findAll("[data-controller-peer-id]")).toHaveLength(2)
  expect(view.text()).toContain("Grace Hopper")
  expect(view.text()).toContain("Someone")
  const mounted = wrapper!
  wrapper = undefined
  mounted.unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()
})

test("an event received before the initial state resolves is not overwritten by the older read", async () => {
  let resolveState!: (state: RemoteControlMiniState) => void
  const state = new Promise<RemoteControlMiniState>(resolve => { resolveState = resolve })
  const { view, update } = setup({ controllers: [] }, { state: vi.fn(() => state) })
  update({ controllers: [{ peerId: "peer-2", userId: "u2", name: "Grace Hopper" }] })
  resolveState({ controllers: [{ peerId: "peer-1", userId: "u1", name: "Ada" }] })
  await flushPromises()
  expect(view.text()).toContain("Grace Hopper")
  expect(view.text()).not.toContain("Ada")
})

test("reports when the indicator state cannot be loaded", async () => {
  const { view } = setup({ controllers: [] }, { state: vi.fn(async () => { throw new Error("unavailable") }) })
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toBe("Remote control status is unavailable")
})
