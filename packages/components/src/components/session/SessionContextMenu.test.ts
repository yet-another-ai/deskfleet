import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { h } from "vue"
import { createMemoryHistory, createRouter, RouterLink } from "vue-router"
import { getClient } from "@deskfleet/client/platform"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import * as limits from "../../composables/useActiveSessionLimit.ts"
import { i18n } from "../../i18n/index.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { usePinnedSessionsStore } from "../../stores/pinned-sessions.ts"
import SessionContextMenu from "./SessionContextMenu.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia>
const page = () => new DOMWrapper(document.body)
const item = (text: string) => page().findAll('[role="menuitem"]').find(item => item.text() === text)!

beforeEach(() => { pinia = createPinia(); setActivePinia(pinia); i18n.global.locale.value = "en-US" })
afterEach(async () => {
  wrapper?.unmount(); wrapper = undefined
  disposePinia(pinia)
  await flushPromises()
})

async function render(selected = false, disabled = false, archiveState: "active" | "archiving" | "archived" = "active", registered = false) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/sessions/:sessionId", name: "session", component: { template: "<div />" } },
  ] })
  await router.push(`/sessions/${selected ? "30" : "31"}`)
  const agents = useAgentSessionsStore()
  const rename = vi.spyOn(agents, "rename").mockResolvedValue()
  const archive = vi.spyOn(agents, "archive").mockResolvedValue()
  const restore = vi.spyOn(agents, "restore").mockResolvedValue()
  wrapper = mount(SessionContextMenu, {
    attachTo: document.body,
    props: { sessionId: "30", title: "Investigate failing checks", context: "directory", archiveState, disabled },
    slots: { default: () => h(RouterLink, { to: "/sessions/30" }, () => "Investigate failing checks") },
    global: { plugins: [pinia, router, i18n], provide: registered
      ? { [platformClientKey as symbol]: { ...getClient(), target: { id: "registered-machine", teamId: "registered-team", local: true } } } : {} },
  })
  return { router, rename, archive, restore, row: wrapper.get("a") }
}

test.each([false, true])("right-click opens a session menu without navigating (selected: %s)", async selected => {
  const { router, row } = await render(selected)
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 40 })
  row.element.dispatchEvent(event)
  await flushPromises()
  expect(event.defaultPrevented).toBe(true)
  const exposed = wrapper!.vm as unknown as { cursor?: { x: number; y: number }; pointerReference?: { getBoundingClientRect(): DOMRect } }
  expect(exposed.cursor).toEqual({ x: 30, y: 40 })
  expect(exposed.pointerReference?.getBoundingClientRect()).toMatchObject({ left: 30, top: 40, right: 30, bottom: 40 })
  expect(page().get('[role="menu"]').attributes("aria-label")).toBe("Session actions")
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Pin session", "Rename session", "Archive session"])
  expect(router.currentRoute.value.params.sessionId).toBe(selected ? "30" : "31")
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(false)
  expect(exposed.cursor).toBeUndefined()
  expect(exposed.pointerReference).toBeNull()
  await vi.waitFor(() => expect(document.activeElement).toBe(row.element))
})

test("touch long-press opens the session menu without overriding Reka's touch anchor", async () => {
  vi.useFakeTimers()
  try {
    const { row } = await render()
    row.element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch", clientX: 52, clientY: 84 }))
    await vi.advanceTimersByTimeAsync(750)
    await flushPromises()
    expect(page().find('[role="menu"]').exists()).toBe(true)
    const exposed = wrapper!.vm as unknown as { cursor?: { x: number; y: number }; pointerReference?: unknown }
    expect(exposed.cursor).toBeUndefined()
    expect(exposed.pointerReference).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

test("registered project sessions copy a scoped Worker ID only while active and on the bound machine", async () => {
  useWorkspaceAgentMode().value = true
  const { row } = await render(false, false, "active", true)
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  try {
    await wrapper!.setProps({ projectWorker: true, machineId: "registered-machine" })
    await row.trigger("keydown", { key: "ContextMenu" }); await flushPromises()
    await item("Copy ID").trigger("click"); await flushPromises()
    expect(write).toHaveBeenCalledExactlyOnceWith("@worker[registered-team/registered-machine/30]")
    await row.trigger("keydown", { key: "ContextMenu" }); await flushPromises()
    await wrapper!.setProps({ machineId: "another-machine" })
    expect(page().get('[role="menu"]').find("[data-session-action=copy-id]").exists()).toBe(false)
    await wrapper!.setProps({ machineId: "registered-machine", archiveState: "archiving" })
    expect(page().get('[role="menu"]').find("[data-session-action=copy-id]").exists()).toBe(false)
  } finally { write.mockRestore() }
})

test("offline sessions can be pinned while session mutations remain disabled", async () => {
  const { row, rename, archive } = await render(false, true)
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(item("Pin session").attributes("data-disabled")).toBeUndefined()
  for (const action of [item("Rename session"), item("Archive session")]) {
    expect(action.attributes("data-disabled")).toBeDefined()
    await action.trigger("click")
  }
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  expect(rename).not.toHaveBeenCalled()
  expect(archive).not.toHaveBeenCalled()
  await item("Pin session").trigger("click"); await flushPromises()
  expect(usePinnedSessionsStore().isPinned("local-daemon", "30")).toBe(true)
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
})

test("archive waits for context metadata before offering its confirmation", async () => {
  const { row, archive } = await render()
  await wrapper!.setProps({ context: undefined })
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  const action = item("Archive session")
  expect(action.attributes("data-disabled")).toBeDefined()
  await action.trigger("click"); await flushPromises()
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  expect(archive).not.toHaveBeenCalled()
})

test("pinning and unpinning target the clicked session without navigation or confirmation", async () => {
  const { router, row } = await render()
  const pins = usePinnedSessionsStore()
  const pin = vi.spyOn(pins, "pin")
  const unpin = vi.spyOn(pins, "unpin")
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  await item("Pin session").trigger("click"); await flushPromises()
  expect(pin).toHaveBeenCalledExactlyOnceWith("local-daemon", "30", "Investigate failing checks")
  expect(pins.isPinned("local-daemon", "30")).toBe(true)
  expect(page().find('[role="menu"]').exists()).toBe(false)
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  expect(router.currentRoute.value.params.sessionId).toBe("31")
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toContain("Unpin session")
  await item("Unpin session").trigger("click"); await flushPromises()
  expect(unpin).toHaveBeenCalledExactlyOnceWith("local-daemon", "30")
  expect(pins.isPinned("local-daemon", "30")).toBe(false)
  expect(router.currentRoute.value.params.sessionId).toBe("31")
})

test("marking a read session unread sends the shared rewind without navigating", async () => {
  const { router, row } = await render()
  const agents = useAgentSessionsStore()
  agents.sessions["30"] = { ...agentSnapshot().session, title: "Investigate failing checks", lastCompletedSeq: "6", lastReadSeq: "8" }
  const markUnread = vi.spyOn(agents, "markUnread").mockResolvedValue()
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Pin session", "Mark as unread", "Rename session", "Archive session"])
  await item("Mark as unread").trigger("click"); await flushPromises()
  expect(markUnread).toHaveBeenCalledExactlyOnceWith("30")
  expect(page().find('[role="menu"]').exists()).toBe(false)
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  expect(router.currentRoute.value.params.sessionId).toBe("31")
})

test("an unread or unfinished session omits the mark-unread action", async () => {
  const { row } = await render()
  const agents = useAgentSessionsStore()
  agents.sessions["30"] = { ...agentSnapshot().session, lastCompletedSeq: "6", lastReadSeq: "5" }
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).not.toContain("Mark as unread")
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  agents.sessions["30"] = { ...agentSnapshot().session }
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).not.toContain("Mark as unread")
})

test("archived read sessions can be marked unread and offline sessions keep the action disabled", async () => {
  const { row } = await render(false, true, "archived")
  const agents = useAgentSessionsStore()
  agents.sessions["30"] = { ...agentSnapshot().session, archiveState: "archived", lastCompletedSeq: "4", lastReadSeq: "4" }
  const markUnread = vi.spyOn(agents, "markUnread").mockResolvedValue()
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Mark as unread", "Rename session", "Restore session"])
  const action = item("Mark as unread")
  expect(action.attributes("data-disabled")).toBeDefined()
  await action.trigger("click"); await flushPromises()
  expect(markUnread).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
})

test("a failed unread mark stays in a dialog and retries the same session", async () => {
  const { row } = await render()
  const agents = useAgentSessionsStore()
  agents.sessions["30"] = { ...agentSnapshot().session, lastCompletedSeq: "6", lastReadSeq: "6" }
  const markUnread = vi.spyOn(agents, "markUnread").mockRejectedValueOnce(new Error("Connection lost"))
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  await item("Mark as unread").trigger("click"); await flushPromises()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.get('[role="alert"]').text()).toBe("Connection lost")
  markUnread.mockResolvedValueOnce()
  await dialog.get(".ui-button-primary").trigger("click"); await flushPromises()
  expect(markUnread).toHaveBeenCalledTimes(2)
  expect(markUnread).toHaveBeenNthCalledWith(1, "30")
  expect(markUnread).toHaveBeenNthCalledWith(2, "30")
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  await vi.waitFor(() => expect(document.activeElement).toBe(row.element))
})

test.each([false, true])("archiving removes the pin action from an open menu (pinned: %s)", async pinned => {
  const { row } = await render()
  if (pinned) usePinnedSessionsStore().pin("local-daemon", "30", "Investigate failing checks")
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toContain(pinned ? "Unpin session" : "Pin session")

  await wrapper!.setProps({ archiveState: "archived" }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Rename session", "Restore session"])
})

test.each([{ key: "F10", shiftKey: true }, { key: "ContextMenu" }])("keyboard context menu supports $key and Escape returns focus", async keys => {
  const { row } = await render()
  row.element.focus()
  await row.trigger("keydown", keys); await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(true)
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(false)
  await vi.waitFor(() => expect(document.activeElement).toBe(row.element))
})

test("rename operates on the clicked session, retains failures, and restores row focus after retry", async () => {
  const { router, row, rename } = await render()
  rename.mockRejectedValueOnce(new Error("Connection lost"))
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  await item("Rename session").trigger("click"); await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(false)
  const dialog = page().get('[role="dialog"]')
  await vi.waitFor(() => expect(document.activeElement).toBe(dialog.get("input").element))
  expect(dialog.get("input").element.value).toBe("Investigate failing checks")
  await dialog.get("input").setValue("  Payment investigation  ")
  await dialog.get("form").trigger("submit"); await flushPromises()
  expect(rename).toHaveBeenCalledExactlyOnceWith("30", "Payment investigation")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(page().get('[role="alert"]').text()).toContain("Connection lost")
  await page().get('[role="alert"] button').trigger("click"); await flushPromises()
  const retry = page().get('[role="dialog"]')
  expect(retry.get("input").element.value).toBe("  Payment investigation  ")
  expect(router.currentRoute.value.params.sessionId).toBe("31")
  await retry.get("form").trigger("submit"); await flushPromises()
  expect(rename).toHaveBeenCalledTimes(2)
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  await vi.waitFor(() => expect(document.activeElement).toBe(row.element))
})

test("a late rename failure preserves the newer draft while only one request is allowed", async () => {
  const { row, rename } = await render()
  const first = Promise.withResolvers<void>()
  rename.mockReturnValueOnce(first.promise)
  async function edit(value: string) {
    await row.trigger("contextmenu", { button: 2 }); await flushPromises()
    await item("Rename session").trigger("click"); await flushPromises()
    await page().get("input").setValue(value)
    await page().get("form").trigger("submit"); await flushPromises()
  }
  await edit("First")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  await edit("Second")
  expect(rename).toHaveBeenCalledExactlyOnceWith("30", "First")
  first.reject(new Error("Connection lost"))
  await flushPromises()
  expect(page().get("input").element.value).toBe("Second")
  await page().get("form").trigger("submit"); await flushPromises()
  expect(rename).toHaveBeenLastCalledWith("30", "Second")
})

test.each(["another row", "same row", "reused row"])("restore quota completion after a new choice (%s)", async choice => {
  const quota = Promise.withResolvers<boolean>()
  const limit = vi.spyOn(limits, "useActiveSessionLimit").mockReturnValueOnce({ isReached: () => quota.promise })
  const { router, row, restore } = await render(false, false, "archived")
  limit.mockRestore()
  const other = mount(SessionContextMenu, {
    attachTo: document.body,
    props: { sessionId: "32", title: "Other session", context: "directory", archiveState: "active" },
    slots: { default: () => h("button", "Other session") },
    global: { plugins: [pinia, router, i18n] },
  })
  try {
    await row.trigger("contextmenu", { button: 2 }); await flushPromises()
    await item("Restore session").trigger("click"); await flushPromises()
    expect(page().find('[role="dialog"]').exists()).toBe(false)
    if (choice === "reused row") {
      await wrapper!.setProps({ sessionId: "33" })
      await wrapper!.setProps({ sessionId: "30" })
    } else {
      const target = choice === "another row" ? other.get("button") : row
      await target.trigger("contextmenu", { button: 2 }); await flushPromises()
      await item("Rename session").trigger("click"); await flushPromises()
      await page().get('[role="dialog"] input').trigger("keydown", { key: "Escape" }); await flushPromises()
      await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
    }
    quota.resolve(false)
    await flushPromises()
    if (choice === "another row") {
      expect(page().get('[role="dialog"]').text()).toContain("Restore this session?")
      await page().get('[role="dialog"] .ui-button-primary').trigger("click"); await flushPromises()
      expect(restore).toHaveBeenCalledExactlyOnceWith("30")
    } else {
      expect(page().find('[role="dialog"]').exists()).toBe(false)
      expect(restore).not.toHaveBeenCalled()
    }
  } finally { other.unmount() }
})

test("an archive failure on the row retries through confirmation", async () => {
  const { row, archive } = await render()
  archive.mockRejectedValueOnce(new Error("Machine unavailable"))
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  await item("Archive session").trigger("click"); await flushPromises()
  await page().get('[role="dialog"] .ui-button-primary').trigger("click"); await flushPromises()
  expect(page().get('[role="alert"]').text()).toContain("Machine unavailable")
  await page().get('[role="alert"] button').trigger("click"); await flushPromises()
  expect(archive).toHaveBeenCalledOnce()
  await page().get('[role="dialog"] .ui-button-primary').trigger("click"); await flushPromises()
  expect(archive).toHaveBeenCalledTimes(2)
  expect(page().find('[role="alert"]').exists()).toBe(false)
})

test.each([
  { archiveState: "active", context: "directory", message: "working directory, and files will be retained", button: ".ui-button-primary" },
  { archiveState: "active", context: "worktree", message: "including its local changes protection", button: ".ui-button-danger" },
  { archiveState: "archived", context: "directory", message: "Execution stays stopped", button: ".ui-button-primary" },
  { archiveState: "archived", context: "worktree", message: "recreated from its last committed state", button: ".ui-button-primary" },
] as const)("$archiveState $context session confirms its archive action without navigating", async ({ archiveState, context, message, button }) => {
  const { router, row, archive, restore } = await render(false, false, archiveState)
  await wrapper!.setProps({ context })
  const action = archiveState === "archived" ? "Restore session" : "Archive session"
  await row.trigger("contextmenu", { button: 2 }); await flushPromises()
  if (archiveState === "archived") expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Rename session", "Restore session"])
  await item(action).trigger("click"); await flushPromises()
  expect(archive).not.toHaveBeenCalled()
  expect(restore).not.toHaveBeenCalled()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.text()).toContain(archiveState === "archived" ? "Restore this session?" : "Archive this session?")
  expect(dialog.text()).toContain(message)
  await dialog.get(button).trigger("click"); await flushPromises()
  expect(archiveState === "archived" ? restore : archive).toHaveBeenCalledExactlyOnceWith("30")
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  expect(router.currentRoute.value.params.sessionId).toBe("31")
  await vi.waitFor(() => expect(document.activeElement).toBe(row.element))
})

afterEach(() => { useWorkspaceAgentMode().value = false })
