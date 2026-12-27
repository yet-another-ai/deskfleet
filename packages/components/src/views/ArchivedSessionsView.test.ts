import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { defineComponent, h } from "vue"
import { createMemoryHistory, createRouter, RouterView } from "vue-router"
import { accountSessionKey, createAccountSession, type AccountSession } from "../composables/useAccountSession.ts"
import { i18n } from "../i18n/index.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { agentSnapshot } from "../test/agent.ts"
import { catalogFixture, sessionId, workspaceId } from "../test/catalog.ts"
import { billingFixture, fakeCentral, machineFixture } from "../test/central.ts"
import { quotaFixture } from "../test/plan-quotas.ts"
import { deferred } from "../test/desktop-media.ts"
import { relayFailureMessage, type RelayDeniedReason } from "@deskfleet/client/relay"
import ArchivedSessionsView from "./ArchivedSessionsView.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia>
let account: AccountSession | undefined
const page = () => new DOMWrapper(document.body)
type Agents = ReturnType<typeof useAgentSessionsStore>

beforeEach(() => { pinia = createPinia(); setActivePinia(pinia); i18n.global.locale.value = "en-US" })
afterEach(async () => {
  wrapper?.unmount(); wrapper = undefined
  disposePinia(pinia)
  account?.dispose(); account = undefined
  await flushPromises()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function render(options: { empty?: boolean; online?: boolean; refresh?: (agents: Agents) => Promise<void> } = {}) {
  const agents = useAgentSessionsStore()
  const fleet = useFleetStore()
  fleet.localDesktopTarget.online = options.online ?? true
  fleet.localDesktopTarget.name = "Build machine"
  fleet.catalog = catalogFixture()
  if (!options.empty) {
    agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, title: "Ship archive UI", archiveState: "archived", updatedAt: "2026-10-26T12:00:00Z" }
    agents.sessions["31"] = { ...agentSnapshot().session, id: "31", workspaceId, title: "Still active", archiveState: "active", updatedAt: "2026-10-26T13:00:00Z" }
  }
  const restore = vi.spyOn(agents, "restore").mockImplementation(async id => {
    agents.sessions[id] = { ...agents.sessions[id]!, archiveState: "active" }
  })
  const remove = vi.spyOn(agents, "remove").mockImplementation(async id => { delete agents.sessions[id] })
  const refresh = vi.spyOn(agents, "refresh").mockImplementation(async () => { await options.refresh?.(agents) })
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "new-session", component: { template: "<div>New session</div>" } },
    { path: "/sessions/archived", name: "archived-sessions", component: ArchivedSessionsView },
    { path: "/sessions/:sessionId", name: "session", component: { template: "<div>Session conversation</div>" } },
    { path: "/super-agent", name: "super-agent", component: { template: "<div>Super Agent</div>" } },
  ] })
  await router.push("/sessions/archived")
  wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    attachTo: document.body,
    global: { plugins: [pinia, router, i18n], provide: account ? { [accountSessionKey as symbol]: account } : {} },
  })
  await flushPromises()
  return { agents, fleet, restore, remove, refresh, router }
}

test("direct navigation lists only archived Sessions, newest first, in the main page", async () => {
  const { agents, refresh, router } = await render()
  agents.sessions["32"] = { ...agentSnapshot().session, id: "32", workspaceId: undefined, title: "Home investigation", archiveState: "archived", updatedAt: "2026-10-27T12:00:00Z" }
  await flushPromises()
  expect(router.currentRoute.value.name).toBe("archived-sessions")
  expect(refresh).toHaveBeenCalledOnce()
  expect(wrapper!.get("h1").text()).toBe("Archived sessions")
  expect(wrapper!.get('nav[aria-label="Machine"] [aria-current="page"]').text()).toBe("Build machine")
  expect(wrapper!.findAll("[data-archived-session]").map(row => row.attributes("data-archived-session"))).toEqual(["32", sessionId])
  expect(wrapper!.text()).toContain("Ship archive UI")
  expect(wrapper!.text()).toContain("storefront")
  expect(wrapper!.text()).toContain("Build machine")
  expect(wrapper!.text()).not.toContain("Still active")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("opening an archived conversation and going Back returns to the archive page without restoring", async () => {
  const { router, restore, refresh } = await render()
  await wrapper!.get('a[aria-label="Open Ship archive UI"]').trigger("click"); await flushPromises()
  expect(router.currentRoute.value).toMatchObject({ name: "session", params: { sessionId } })
  expect(restore).not.toHaveBeenCalled()
  router.back(); await flushPromises()
  expect(router.currentRoute.value.name).toBe("archived-sessions")
  expect(wrapper!.get("h1").text()).toBe("Archived sessions")
  expect(refresh).toHaveBeenCalledTimes(2)
})

test("initial loading precedes the empty archive state", async () => {
  const response = deferred<void>()
  await render({ empty: true, refresh: () => response.promise })
  expect(wrapper!.get('[role="status"]').text()).toBe("Loading archived sessions…")
  expect(wrapper!.text()).not.toContain("No archived sessions")
  expect(wrapper!.get('[aria-label="Refresh"]').attributes("disabled")).toBeDefined()
  response.resolve(); await flushPromises()
  expect(wrapper!.find('[role="status"]').exists()).toBe(false)
  expect(wrapper!.text()).toContain("No archived sessions")
  expect(wrapper!.get('[aria-label="Refresh"]').attributes("disabled")).toBeUndefined()
})

test("a failed refresh retains archived rows and Retry clears the error after a successful read", async () => {
  let fail = true
  const { refresh } = await render({ refresh: async agents => { if (fail) agents.error = "History unavailable" } })
  expect(wrapper!.get('[role="alert"] pre').text()).toBe("History unavailable")
  expect(wrapper!.text()).toContain("Ship archive UI")
  fail = false
  await wrapper!.findAll("button").find(button => button.text() === "Retry")!.trigger("click"); await flushPromises()
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(wrapper!.find('[role="alert"]').exists()).toBe(false)
  await wrapper!.get('[aria-label="Refresh"]').trigger("click"); await flushPromises()
  expect(refresh).toHaveBeenCalledTimes(3)
})

test.each(["free_plan", "turn_quota_exhausted", "metering_unavailable"] as RelayDeniedReason[])("an archived refresh snapshots %s guidance and clears its metadata on retry", async reason => {
  account = createAccountSession(fakeCentral().central)
  await flushPromises()
  const openSettings = vi.spyOn(account, "openSettings").mockImplementation(() => {})
  let fail = true
  const detail = relayFailureMessage(reason)!
  const { agents } = await render({ refresh: async agents => {
    expect(agents.error).toBeNull()
    expect(agents.relayDeniedReason).toBeUndefined()
    if (fail) { agents.error = detail; agents.relayDeniedReason = reason }
  } })
  const notice = wrapper!.get("[data-error-notice]")
  expect(notice.text()).toContain(i18n.global.t(`errors.${reason}.description`))
  expect(notice.get("pre").text()).toBe(detail)
  const billing = notice.findAll("button").find(button => button.text() === "View billing")
  expect(!!billing).toBe(reason !== "metering_unavailable")
  if (billing) {
    await billing.trigger("click")
    expect(openSettings).toHaveBeenCalledExactlyOnceWith("plans")
  }

  // A later connection update must not relabel the captured refresh failure.
  agents.error = "A different connection failed"
  agents.relayDeniedReason = reason === "metering_unavailable" ? "free_plan" : "metering_unavailable"
  await flushPromises()
  expect(notice.text()).toContain(i18n.global.t(`errors.${reason}.description`))
  expect(notice.get("pre").text()).toBe(detail)
  fail = false
  await notice.findAll("button").find(button => button.text() === "Retry")!.trigger("click")
  await flushPromises()
  expect(wrapper!.find("[data-error-notice]").exists()).toBe(false)
  expect(agents.error).toBeNull()
  expect(agents.relayDeniedReason).toBeUndefined()
})

test("an ordinary archived refresh failure replaces a TURN failure without stale billing guidance", async () => {
  account = createAccountSession(fakeCentral().central)
  await flushPromises()
  let attempt = 0
  await render({ refresh: async agents => {
    agents.error = ++attempt === 1 ? relayFailureMessage("turn_quota_exhausted")! : "History unavailable"
    if (attempt === 1) agents.relayDeniedReason = "turn_quota_exhausted"
  } })
  await wrapper!.findAll("button").find(button => button.text() === "Retry")!.trigger("click")
  await flushPromises()
  const notice = wrapper!.get("[data-error-notice]")
  expect(notice.get("pre").text()).toBe("History unavailable")
  expect(notice.text()).toContain(i18n.global.t("errors.generic.title"))
  expect(notice.findAll("button").some(button => button.text() === "View billing")).toBe(false)
})

test("restoring a Session requires confirmation and then opens its conversation", async () => {
  const { router, restore } = await render()
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  expect(restore).not.toHaveBeenCalled()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.text()).toContain("Restore this session?")
  expect(dialog.text()).toContain("recreated from its last committed state")
  expect(dialog.text()).toContain("deleted local files cannot be recovered")
  expect(dialog.text()).toContain("Execution stays stopped")
  await dialog.get("[data-confirm-restore]").trigger("click"); await flushPromises()
  expect(restore).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(router.currentRoute.value).toMatchObject({ name: "session", params: { sessionId } })
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("restore failure stays on the affected row until retry, which still requires confirmation", async () => {
  const { agents, router, restore } = await render()
  restore.mockRejectedValueOnce(new Error("Machine disconnected"))
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  await page().get("[data-confirm-restore]").trigger("click"); await flushPromises()
  expect(page().get('[data-archived-session] [role="alert"]').text()).toContain("Machine disconnected")
  expect(router.currentRoute.value.name).toBe("archived-sessions")
  expect(agents.sessions[sessionId]!.archiveState).toBe("archived")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  expect(page().find('[role="alert"]').exists()).toBe(false)
  await page().get("[data-confirm-restore]").trigger("click"); await flushPromises()
  expect(restore).toHaveBeenCalledTimes(2)
  expect(router.currentRoute.value.params.sessionId).toBe(sessionId)
})

test("a pointer must hold the danger confirmation button to delete an archived Session", async () => {
  vi.useFakeTimers()
  const { agents, remove } = await render()
  await wrapper!.get(`[data-delete-session="${sessionId}"]`).trigger("click"); await flushPromises()
  const confirmButton = page().get("[data-confirm-delete]")
  await confirmButton.trigger("pointerdown", { button: 0 })
  vi.advanceTimersByTime(600)
  await confirmButton.trigger("pointerup")
  await confirmButton.trigger("click", { detail: 1 })
  expect(remove).not.toHaveBeenCalled()
  await confirmButton.trigger("pointerdown", { button: 0, pointerType: "touch" })
  await confirmButton.trigger("pointercancel")
  vi.advanceTimersByTime(1200)
  await confirmButton.trigger("click", { detail: 0, pointerType: "touch" })
  expect(remove).not.toHaveBeenCalled()
  await confirmButton.trigger("pointerdown", { button: 0 })
  vi.advanceTimersByTime(1200)
  await flushPromises()
  expect(remove).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(agents.sessions[sessionId]).toBeUndefined()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("archive deletion focuses Cancel and accepts a separate native button activation", async () => {
  const { remove } = await render()
  const opener = wrapper!.get<HTMLButtonElement>(`[data-delete-session="${sessionId}"]`)
  opener.element.focus()
  opener.element.click()
  await flushPromises()
  const cancel = page().get('[role="dialog"] button')
  expect(cancel.text()).toBe("Cancel")
  expect(document.activeElement).toBe(cancel.element)
  await cancel.trigger("click")
  await vi.waitFor(() => expect(page().find('[role="dialog"]').exists()).toBe(false))
  expect(remove).not.toHaveBeenCalled()
  opener.element.click()
  await flushPromises()
  const confirm = page().get<HTMLButtonElement>("[data-confirm-delete]")
  confirm.element.focus()
  const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, cancelable: true })
  expect(confirm.element.dispatchEvent(repeat)).toBe(false)
  expect(remove).not.toHaveBeenCalled()
  confirm.element.click()
  await flushPromises()
  expect(remove).toHaveBeenCalledExactlyOnceWith(sessionId)
})

test("offline archived history can be opened without pin actions while restore and rename remain disabled", async () => {
  const { router, restore } = await render({ online: false })
  expect(wrapper!.get(`[data-restore-session="${sessionId}"]`).attributes("aria-disabled")).toBe("true")
  expect(wrapper!.get(`[data-delete-session="${sessionId}"]`).attributes("aria-disabled")).toBe("true")
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(wrapper!.get("[data-archived-session]").text()).toContain("Offline")
  const link = wrapper!.get('a[aria-label="Open Ship archive UI"]')
  await link.trigger("contextmenu", { button: 2 }); await flushPromises()
  const items = page().findAll('[role="menuitem"]')
  expect(items.map(item => item.text())).toEqual(["Open in new window", "Rename session", "Restore session"])
  expect(items.find(item => item.text() === "Rename session")!.attributes("data-disabled")).toBeDefined()
  expect(items.find(item => item.text() === "Restore session")!.attributes("data-disabled")).toBeDefined()
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  await link.trigger("click"); await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe(sessionId)
  expect(restore).not.toHaveBeenCalled()
})

test("a Machine going offline after opening the confirmation prevents restoration", async () => {
  const { fleet, restore } = await render()
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  fleet.localDesktopTarget.online = false
  await flushPromises()
  expect(page().get("[data-confirm-restore]").attributes("disabled")).toBeDefined()
  await page().get("[data-confirm-restore]").trigger("click")
  expect(restore).not.toHaveBeenCalled()
})

test("an in-flight restore cannot submit twice or pull the user back after leaving the page", async () => {
  const { router, restore } = await render()
  const response = deferred<void>()
  restore.mockImplementation(() => response.promise)
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  const confirm = page().get("[data-confirm-restore]")
  await confirm.trigger("click")
  await confirm.trigger("click")
  expect(restore).toHaveBeenCalledOnce()
  expect(wrapper!.get('nav[aria-label="Machine"] button').attributes("disabled")).toBeUndefined()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(wrapper!.get("[data-archived-session]").attributes("aria-busy")).toBe("true")
  await router.push("/"); await flushPromises()
  response.resolve(); await flushPromises()
  expect(router.currentRoute.value.name).toBe("new-session")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("a pending deletion leaves other rows usable and cannot dismiss their confirmation", async () => {
  const { agents, remove } = await render()
  agents.sessions["32"] = { ...agents.sessions[sessionId]!, id: "32", title: "Another session" }
  const response = deferred<void>()
  remove.mockImplementationOnce(() => response.promise)
  await wrapper!.get(`[data-delete-session="${sessionId}"]`).trigger("click"); await flushPromises()
  page().get<HTMLButtonElement>("[data-confirm-delete]").element.click()
  await flushPromises()
  expect(remove).toHaveBeenCalledExactlyOnceWith(sessionId)
  expect(wrapper!.get(`[data-delete-session="${sessionId}"]`).attributes("aria-disabled")).toBe("true")
  await wrapper!.get('[data-restore-session="32"]').trigger("click"); await flushPromises()
  response.resolve(); await flushPromises()
  expect(page().find("[data-confirm-restore]").exists()).toBe(true)
})

test.each([1000, 10000])("only resolves and mounts an initial window of %i archived summaries", async count => {
  const { agents, fleet } = await render({ empty: true })
  const find = vi.spyOn(fleet, "findSession")
  const summary = { ...agentSnapshot().session, workspaceId, archiveState: "archived" as const }
  agents.sessions = Object.fromEntries(Array.from({ length: count }, (_, index) => {
    const id = String(index + 1)
    return [id, { ...summary, id, updatedAt: id.padStart(5, "0") }]
  }))
  await flushPromises()
  const rows = wrapper!.findAll("[data-archived-session]")
  expect(rows[0]!.attributes("data-archived-session")).toBe(String(count))
  expect(rows[0]!.attributes("aria-setsize")).toBe(String(count))
  expect(rows.length).toBeLessThanOrEqual(64)
  expect(find.mock.calls.length).toBeLessThan(count)
})

test("archive Machine tabs show the selected machine and allow selecting an offline machine", async () => {
  const fake = fakeCentral({ machines: [machineFixture("local-daemon", "team-1", "Build machine"), machineFixture("other", "team-1", "Other machine", false)] })
  account = createAccountSession(fake.central)
  await flushPromises()
  const selectMachine = vi.spyOn(account, "selectMachine")
  await render()
  const tabs = wrapper!.get('nav[aria-label="Machine"]').findAll("button")
  expect(tabs.map(tab => tab.text())).toEqual(["Build machine", "Other machine Offline"])
  expect(tabs[0]!.attributes("aria-current")).toBe("page")
  expect(tabs[1]!.attributes("aria-current")).toBeUndefined()
  expect(tabs[1]!.attributes("disabled")).toBeUndefined()
  await tabs[1]!.trigger("click")
  expect(selectMachine).toHaveBeenCalledExactlyOnceWith("other")
})

test("clicking Restore at the active limit immediately opens the upgrade dialog", async () => {
  const fake = fakeCentral()
  fake.central.billing.mockResolvedValue({
    ...billingFixture({ relayedBytes: "0", activeSessionCount: 3, memberCount: 1 }),
    plan: "free",
    limits: quotaFixture.free,
  })
  account = createAccountSession(fake.central)
  await flushPromises()
  const openSettings = vi.spyOn(account, "openSettings").mockImplementation(() => {})
  const { restore } = await render()
  await flushPromises()
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  expect(restore).not.toHaveBeenCalled()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.find("[data-confirm-restore]").exists()).toBe(false)
  expect(dialog.find("[data-error-notice]").exists()).toBe(false)
  expect(dialog.text()).toContain(i18n.global.t("errors.active_session_limit.title"))
  await dialog.get("[data-upgrade-plan]").trigger("click"); await flushPromises()
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("plans")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("restoring an archived Session at the active limit offers archive and upgrade guidance", async () => {
  account = createAccountSession(fakeCentral().central)
  await flushPromises()
  const openSettings = vi.spyOn(account, "openSettings").mockImplementation(() => {})
  const { restore } = await render()
  restore.mockRejectedValueOnce(Object.assign(new Error("Team active Session allowance reached"), { code: "active_session_limit" }))
  await wrapper!.get(`[data-restore-session="${sessionId}"]`).trigger("click"); await flushPromises()
  await page().get("[data-confirm-restore]").trigger("click"); await flushPromises()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.find("[data-error-notice]").exists()).toBe(false)
  expect(dialog.find("[data-confirm-restore]").exists()).toBe(false)
  expect(dialog.text()).toContain(i18n.global.t("errors.active_session_limit.title"))
  expect(dialog.text()).toContain(i18n.global.t("errors.active_session_limit.description"))
  await dialog.get("[data-upgrade-plan]").trigger("click"); await flushPromises()
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("plans")
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("lists archived Cloud Super Agent conversations and restores them onto Super Agent", async () => {
  const fake = fakeCentral()
  fake.central.superAgentAvailability.mockResolvedValue({ enabled: true })
  fake.central.superAgentSessions.mockResolvedValue([
    { sessionId: "cloud-old", title: "Release plan", lastActiveAt: Date.parse("2026-10-28T12:00:00Z"), archived: true },
    { sessionId: "cloud-live", title: "Active plan", lastActiveAt: Date.parse("2026-10-29T12:00:00Z") },
    { sessionId: "byoa-old", title: "BYOA archive", lastActiveAt: Date.parse("2026-10-27T12:00:00Z"), archived: true, engine: "byoa", machineId: "local-daemon" },
  ])
  account = createAccountSession(fake.central)
  await flushPromises()
  const { router, restore } = await render({ empty: true })
  await flushPromises()
  expect(fake.central.superAgentSessions).toHaveBeenCalledWith("team-1")
  expect(wrapper!.findAll("[data-archived-kind='super-agent']").map(row => row.attributes("data-archived-session")))
    .toEqual(["hosted:cloud-old"])
  expect(wrapper!.text()).toContain("Release plan")
  expect(wrapper!.text()).toContain("Cloud")
  expect(wrapper!.text()).not.toContain("Active plan")
  expect(wrapper!.text()).not.toContain("BYOA archive")

  await wrapper!.get('a[aria-label="Open Release plan"]').trigger("click"); await flushPromises()
  expect(router.currentRoute.value).toMatchObject({ name: "super-agent", query: { session: "hosted:cloud-old" } })
  expect(fake.central.restoreSuperAgentSession).not.toHaveBeenCalled()
  expect(restore).not.toHaveBeenCalled()

  await router.push("/sessions/archived"); await flushPromises()
  await wrapper!.get('[data-restore-session="hosted:cloud-old"]').trigger("click"); await flushPromises()
  await page().get("[data-confirm-restore]").trigger("click"); await flushPromises()
  expect(fake.central.restoreSuperAgentSession).toHaveBeenCalledExactlyOnceWith("team-1", "cloud-old")
  expect(router.currentRoute.value).toMatchObject({ name: "super-agent", query: { session: "hosted:cloud-old" } })
})

test("deletes an archived Cloud Super Agent conversation from Archived sessions", async () => {
  vi.useFakeTimers()
  const fake = fakeCentral()
  fake.central.superAgentAvailability.mockResolvedValue({ enabled: true })
  fake.central.superAgentSessions.mockResolvedValue([
    { sessionId: "cloud-old", title: "Old plan", lastActiveAt: 40, archived: true },
  ])
  account = createAccountSession(fake.central)
  await flushPromises()
  await render({ empty: true })
  await flushPromises()
  await wrapper!.get('[data-delete-session="hosted:cloud-old"]').trigger("click"); await flushPromises()
  const confirm = page().get("[data-confirm-delete]")
  await confirm.trigger("pointerdown", { button: 0 })
  vi.advanceTimersByTime(1200)
  await flushPromises()
  expect(fake.central.deleteSuperAgentSession).toHaveBeenCalledExactlyOnceWith("team-1", "cloud-old")
  expect(wrapper!.find("[data-archived-kind='super-agent']").exists()).toBe(false)
})

test("accountless Archived sessions does not query Cloud Super Agent history", async () => {
  const fake = fakeCentral()
  await render()
  expect(fake.central.superAgentSessions).not.toHaveBeenCalled()
})

test("Cloud Super Agent restore stays available while the selected machine is offline", async () => {
  const fake = fakeCentral()
  fake.central.superAgentAvailability.mockResolvedValue({ enabled: true })
  fake.central.superAgentSessions.mockResolvedValue([
    { sessionId: "cloud-old", title: "Offline restore", lastActiveAt: 40, archived: true },
  ])
  account = createAccountSession(fake.central)
  await flushPromises()
  await render({ empty: true, online: false })
  await flushPromises()
  expect(wrapper!.get('[data-restore-session="hosted:cloud-old"]').attributes("aria-disabled")).toBeUndefined()
  await wrapper!.get('[data-restore-session="hosted:cloud-old"]').trigger("click"); await flushPromises()
  expect(page().get("[data-confirm-restore]").attributes("disabled")).toBeUndefined()
})
