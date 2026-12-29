import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import { getClient } from "@deskfleet/client/platform"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { agentEvent, agentInput, agentSnapshot } from "../../test/agent.ts"
import SidebarSessionRow from "./SidebarSessionRow.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia>
const page = () => new DOMWrapper(document.body)

function sampleConversation() {
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2"
  snapshot.inputs = [agentInput({ id: "in-1", acceptedSeq: "1", content: [{ type: "text", text: "Can you check why CI failed?" }] })]
  const events = [
    agentEvent(1, "input", snapshot.inputs[0]!),
    agentEvent(2, "acp", { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found a missing lockfile entry. Re-running tests now." } } }),
  ]
  return { snapshot, events, hasEarlier: true }
}

function pointer(type: string, x: number, y: number) {
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", button: 0, clientX: x, clientY: y })
  return Object.defineProperties(ev, { x: { value: x }, y: { value: y } })
}

beforeEach(() => { pinia = createPinia(); setActivePinia(pinia); i18n.global.locale.value = "en-US" })
afterEach(async () => { wrapper?.unmount(); wrapper = undefined; disposePinia(pinia); vi.useRealTimers(); await flushPromises() })

async function renderRow() {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", name: "session", component: { template: "<div />" } }] })
  await router.push("/sessions/10")
  const haptic = vi.fn()
  const agents = useAgentSessionsStore()
  const readConversationPreview = vi.spyOn(agents, "readConversationPreview").mockResolvedValue(sampleConversation())
  const openSpy = vi.spyOn(agents, "open").mockResolvedValue()
  const markReadSpy = vi.spyOn(agents, "markRead").mockResolvedValue()
  wrapper = mount(SidebarSessionRow, {
    attachTo: document.body,
    props: {
      machineId: "local-daemon", machineName: "MacBook Pro", online: true,
      session: { id: "30", title: "Fix tests", context: "worktree", archiveState: "active", createdAt: "now" },
      to: { name: "session", params: { sessionId: "30" } },
    },
    global: { plugins: [pinia, router, i18n], provide: { [platformClientKey as symbol]: { ...getClient(), haptic } } },
  })
  return { router, haptic, readConversationPreview, openSpy, markReadSpy, link: wrapper.get("a") }
}

test("long-press opens scrollable peek preview without navigating or marking read, and Open routes to the session", async () => {
  vi.useFakeTimers()
  const { router, haptic, readConversationPreview, openSpy, markReadSpy, link } = await renderRow()

  expect(link.attributes("draggable")).toBe("false")
  link.element.dispatchEvent(pointer("pointerdown", 40, 40))
  await vi.advanceTimersByTimeAsync(500)
  await flushPromises()

  expect(haptic).toHaveBeenCalledWith("activate")
  expect(readConversationPreview).toHaveBeenCalledExactlyOnceWith("30")
  expect(openSpy).not.toHaveBeenCalled()
  expect(markReadSpy).not.toHaveBeenCalled()
  expect(router.currentRoute.value.params.sessionId).toBe("10")

  const dialog = page().get("[data-session-peek-dialog]")
  expect(dialog.attributes("closedby")).toBe("closerequest")
  expect(dialog.find("[data-peek-scroll]").exists()).toBe(true)
  expect(dialog.find("[data-peek-open]").exists()).toBe(false)
  expect(dialog.find("[data-peek-close]").exists()).toBe(false)
  expect(dialog.find("footer").exists()).toBe(false)
  expect(dialog.text()).toContain("Can you check why CI failed?")
  expect(dialog.text()).toContain("Found a missing lockfile entry.")

  link.element.dispatchEvent(pointer("pointerup", 40, 40))
  link.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
  await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe("10")

  await dialog.get('[data-peek-action="open"]').trigger("click")
  await flushPromises()
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
  expect(router.currentRoute.value.params.sessionId).toBe("30")
})

test("dragging past threshold cancels peek preview so sidebar scrolling works", async () => {
  vi.useFakeTimers()
  const { readConversationPreview, link } = await renderRow()
  link.element.dispatchEvent(pointer("pointerdown", 40, 40))
  link.element.dispatchEvent(pointer("pointermove", 40, 70))
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
  expect(readConversationPreview).not.toHaveBeenCalled()
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
})

test("Escape dismisses peek preview without changing the route", async () => {
  vi.useFakeTimers()
  const { router, link } = await renderRow()
  link.element.dispatchEvent(pointer("pointerdown", 40, 40))
  await vi.advanceTimersByTimeAsync(500)
  await flushPromises()
  await page().get("[data-session-peek-dialog]").trigger("keydown", { key: "Escape" })
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
  expect(router.currentRoute.value.params.sessionId).toBe("10")
})

test("desktop mouse hold does not open peek preview", async () => {
  vi.useFakeTimers()
  const { readConversationPreview, link } = await renderRow()
  const down = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 0, clientX: 40, clientY: 40 })
  link.element.dispatchEvent(Object.defineProperties(down, { x: { value: 40 }, y: { value: 40 } }))
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
  expect(readConversationPreview).not.toHaveBeenCalled()
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
})

test("dragstart cancels a pending peek long-press", async () => {
  vi.useFakeTimers()
  const { readConversationPreview, link } = await renderRow()
  link.element.dispatchEvent(pointer("pointerdown", 40, 40))
  link.element.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }))
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()
  expect(readConversationPreview).not.toHaveBeenCalled()
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
})

test("quick click navigates directly and desktop right-click still opens the context menu", async () => {
  const { router, readConversationPreview, link } = await renderRow()
  link.element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 40 }))
  await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(true)
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
  expect(readConversationPreview).not.toHaveBeenCalled()
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" })
  await flushPromises()
  await link.trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe("30")
})

test("releasing the opening long-press keeps peek open on light-dismiss cancel and swallows accidental action click", async () => {
  vi.useFakeTimers()
  const { router, link } = await renderRow()

  link.element.dispatchEvent(pointer("pointerdown", 10, 720))
  await vi.advanceTimersByTimeAsync(500)
  await flushPromises()

  const dialog = page().get("[data-session-peek-dialog]")
  // Opening uses closedby="closerequest" so the finger release cannot light-dismiss the card.
  expect(dialog.attributes("closedby")).toBe("closerequest")
  dialog.element.dispatchEvent(pointer("pointerup", 10, 720))
  await flushPromises()
  expect(dialog.attributes("closedby")).toBe("any")
  dialog.element.dispatchEvent(new Event("cancel", { cancelable: true }))
  dialog.get('[data-peek-action="open"]').element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }))
  await vi.advanceTimersByTimeAsync(600)
  await flushPromises()

  expect(page().find("[data-session-peek-dialog]").exists()).toBe(true)
  expect(router.currentRoute.value.params.sessionId).toBe("10")

  // A fresh tap on the backdrop dismisses cleanly.
  dialog.element.dispatchEvent(pointer("pointerdown", 10, 720))
  dialog.element.dispatchEvent(pointer("pointerup", 10, 720))
  dialog.element.dispatchEvent(new Event("cancel", { cancelable: true }))
  await vi.advanceTimersByTimeAsync(1000)
  await flushPromises()
  expect(page().find("[data-session-peek-dialog]").exists()).toBe(false)
})
