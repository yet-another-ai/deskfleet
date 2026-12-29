import { centralRequestFailure, HttpError } from "@deskfleet/client/request-diagnostics"
import { dispatchAppForeground } from "@deskfleet/client/app-foreground"
import { client as platformClient } from "@deskfleet/client/platform"
import { DOMWrapper, flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import { accountSessionKey, createAccountSession, type AccountSession } from "../../composables/useAccountSession.ts"
import { i18n } from "../../i18n/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import SuperAgentByoaPane from "./SuperAgentByoaPane.vue"

let pinia: ReturnType<typeof createPinia>
let account: AccountSession | undefined
const cleanups: (() => void)[] = []

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  i18n.global.locale.value = "en-US"
})

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  disposePinia(pinia)
  account?.dispose()
  account = undefined
  await flushPromises()
  vi.restoreAllMocks()
})

async function setup(options: { yolo?: boolean; online?: boolean } = {}) {
  const { central } = fakeCentral({ teams: [{ id: "alpha", name: "Product", role: "admin" }] })
  account = createAccountSession(central)
  await flushPromises()

  const fleet = useFleetStore()
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  vi.spyOn(platformClient.desktop, "target").mockResolvedValue({ ...fleet.localDesktopTarget, online: !!options.online })
  vi.spyOn(agents, "refresh").mockResolvedValue()
  vi.spyOn(providers, "refresh").mockResolvedValue()
  vi.spyOn(agents, "open").mockResolvedValue()

  const onSessionChange = vi.fn()
  const onOpenConfig = vi.fn()
  const onSwitchToCloud = vi.fn()
  const machine = machineFixture("m1", "alpha", "Mac Studio", true)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { template: "<div />" } }] })
  await router.push("/")

  const wrapper = mount(SuperAgentByoaPane, {
    attachTo: document.body,
    props: {
      teamId: "alpha",
      machine,
      target: {
        machineId: "m1",
        machineName: "Mac Studio",
        machineOnline: true,
        providerId: "claude-code",
        providerName: "Claude Code",
        yolo: options.yolo ?? false,
      },
      canConfigure: true,
      hostedConfigured: true,
      onSessionChange,
      onOpenConfig,
      onSwitchToCloud,
    },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [accountSessionKey as symbol]: account },
    },
  })
  cleanups.push(() => wrapper.unmount())
  await flushPromises()
  return { central, agents, wrapper, onSessionChange }
}

test("foregrounding a disconnected BYOA conversation reopens the selected Session", async () => {
  const { agents, wrapper } = await setup()
  await wrapper.setProps({ sessionId: "byoa-session" })
  agents.state = "error"
  await flushPromises()
  vi.mocked(agents.open).mockClear()

  dispatchAppForeground()
  await flushPromises()
  expect(agents.open).toHaveBeenCalledExactlyOnceWith("byoa-session")
})

test.each(["connecting", "connected"] as const)("an offline BYOA Session subscribes when its machine returns with a %s Agent transport", async state => {
  const { agents, wrapper } = await setup()
  const machine = wrapper.props("machine")
  await wrapper.setProps({ sessionId: "byoa-session", machine: { ...machine, online: false } })
  vi.mocked(agents.open).mockClear()
  dispatchAppForeground()
  await flushPromises()
  expect(agents.open).not.toHaveBeenCalled()

  agents.state = state
  await wrapper.setProps({ machine })
  agents.state = "connected"
  await flushPromises()
  expect(agents.open).toHaveBeenCalledExactlyOnceWith("byoa-session")
})

test("BYOA metadata keeps one trailing update without blocking a new message or reclaiming an old selection", async () => {
  const { central, agents, wrapper, onSessionChange } = await setup({ online: true })
  const snapshot = agentSnapshot()
  const sessionId = snapshot.session.id
  agents.views[sessionId] = { snapshot, events: [], historySeq: "0", snapshotSeq: "0", loading: false, error: null }
  agents.state = "connected"
  const submit = vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "new", commandId: "cmd", sessionId })
  const update = Promise.withResolvers<void>()
  const trailing = Promise.withResolvers<void>()
  const result = { sessionId, machineId: "m1", title: "Test", lastActiveAt: 1, engine: "byoa" as const }
  central.registerSuperAgentMachineSession.mockImplementationOnce(async () => { await update.promise; return result })
    .mockImplementationOnce(async () => { await trailing.promise; return result })
  await wrapper.setProps({ sessionId })
  for (const message of ["first", "second", "third"]) {
    await wrapper.get("textarea").setValue(message)
    await wrapper.get(".composer-send").trigger("click")
    await flushPromises()
  }
  expect(submit).toHaveBeenCalledTimes(3)
  expect(central.registerSuperAgentMachineSession).toHaveBeenCalledOnce()
  update.resolve()
  await flushPromises()
  expect(central.registerSuperAgentMachineSession).toHaveBeenCalledTimes(2)
  await wrapper.setProps({ sessionId: "another" })
  trailing.resolve()
  await flushPromises()
  expect(onSessionChange).not.toHaveBeenCalled()
})

test("a connected BYOA Session accepts backlog input while history loads without resending an unresolved draft", async () => {
  const { agents, wrapper } = await setup({ online: true })
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, provider: "claude-code", superAgent: true, lastEventSeq: "3" }
  const sessionId = snapshot.session.id
  agents.views[sessionId] = { snapshot, events: [], historySeq: "0", snapshotSeq: "3", loading: true, syncing: true, error: null }
  const submit = vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "new", commandId: "cmd", sessionId })
  agents.state = "connected"
  await wrapper.setProps({ sessionId })
  const draft = "Review the release"
  await wrapper.get("textarea").setValue(draft)
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(submit).toHaveBeenCalledExactlyOnceWith(sessionId, draft, "backlog", undefined, draft, { mentions: [], attachmentIds: [] })

  agents.views[sessionId]!.loading = false
  agents.views[sessionId]!.syncing = false
  const pending = "Check the release notes"
  await wrapper.get("textarea").setValue(pending)
  agents.state = "error"
  await flushPromises()
  expect(wrapper.get<HTMLButtonElement>(".composer-send").element.disabled).toBe(true)
  await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
  agents.operations.pending = {
    operationId: "pending", sessionId, method: "_deskfleet/input/submit", text: pending, error: "Lost reply",
    params: { operationId: "pending", sessionId, delivery: "backlog", content: [{ type: "text", text: pending }] },
  }
  agents.state = "connected"
  await flushPromises()
  expect(wrapper.get<HTMLButtonElement>(".composer-send").element.disabled).toBe(true)
  await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(submit).toHaveBeenCalledOnce()
  const check = vi.spyOn(agents, "checkOperation").mockResolvedValue(undefined)
  await wrapper.get('[role="alert"] button').trigger("click")
  await flushPromises()
  expect(check).toHaveBeenCalledExactlyOnceWith("pending")
  await wrapper.get("textarea").setValue("Run the tests")
  expect(wrapper.get<HTMLButtonElement>(".composer-send").element.disabled).toBe(false)
})

test("isolates BYOA YOLO from ordinary draftYolo and respects Team BYOA YOLO configuration", async () => {
  const { central, agents, wrapper, onSessionChange } = await setup({ yolo: false })
  agents.draftYolo = true
  const created = agentSnapshot()
  created.session = { ...created.session, id: "byoa-session-1", lifecycle: "provisioning", superAgent: true }
  const createSpy = vi.spyOn(agents, "create").mockResolvedValue(created)
  const submitSpy = vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "op-1", commandId: "cmd-1", sessionId: "byoa-session-1", inputId: "in-1" })

  // Ordinary session draftYolo does not bleed into BYOA composer.
  expect(wrapper.get("[data-composer-yolo]").attributes("aria-pressed")).toBe("false")
  await wrapper.get("textarea").setValue("Coordinate our release")
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()

  expect(createSpy).toHaveBeenCalledOnce()
  expect(createSpy).toHaveBeenCalledWith(
    undefined,
    "Coordinate our release",
    "directory",
    "claude-code",
    undefined,
    undefined,
    false,
    { deferStartup: true, superAgent: true },
  )
  expect(central.registerSuperAgentMachineSession).toHaveBeenCalledOnce()
  expect(submitSpy).toHaveBeenCalledWith("byoa-session-1", "Coordinate our release", "backlog", undefined, "Coordinate our release", { mentions: [], attachmentIds: [] })
  expect(onSessionChange).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "byoa-session-1", engine: "byoa" }), true)
})

test("creates a BYOA Super Agent with YOLO enabled when configured on the Team or toggled in the composer", async () => {
  const { agents, wrapper } = await setup({ yolo: true })
  const created = agentSnapshot()
  created.session = { ...created.session, id: "byoa-yolo-1", lifecycle: "provisioning", superAgent: true, yolo: true }
  const createSpy = vi.spyOn(agents, "create").mockResolvedValue(created)
  vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "op-y1", commandId: "cmd-y1", sessionId: "byoa-yolo-1", inputId: "in-y1" })

  expect(wrapper.get("[data-composer-yolo]").attributes("aria-pressed")).toBe("true")
  await wrapper.get("textarea").setValue("Run release checks")
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()

  expect(createSpy).toHaveBeenCalledWith(
    undefined,
    "Run release checks",
    "directory",
    "claude-code",
    undefined,
    undefined,
    true,
    { deferStartup: true, superAgent: true },
  )

  // Can also toggle YOLO explicitly via the composer when Team default is off.
  const second = await setup({ yolo: false })
  const created2 = agentSnapshot()
  created2.session = { ...created2.session, id: "byoa-yolo-2", lifecycle: "provisioning", superAgent: true, yolo: true }
  const createSpy2 = vi.spyOn(second.agents, "create").mockResolvedValue(created2)
  vi.spyOn(second.agents, "submit").mockResolvedValue({ operationId: "op-y2", commandId: "cmd-y2", sessionId: "byoa-yolo-2", inputId: "in-y2" })
  await second.wrapper.get("[data-composer-yolo]").trigger("click")
  await flushPromises()
  await new DOMWrapper(document.body).get('[role="dialog"] button[data-confirm], [role="dialog"] .ui-button-primary, [role="dialog"] button:last-of-type').trigger("click")
  await flushPromises()
  expect(second.wrapper.get("[data-composer-yolo]").attributes("aria-pressed")).toBe("true")
  await second.wrapper.get("textarea").setValue("Run checks with YOLO")
  await second.wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(createSpy2).toHaveBeenCalledWith(
    undefined,
    "Run checks with YOLO",
    "directory",
    "claude-code",
    undefined,
    undefined,
    true,
    { deferStartup: true, superAgent: true },
  )
})

test("reuses the created session on registration failure and transitions with draft preserved when initial submit fails", async () => {
  const { central, agents, wrapper, onSessionChange } = await setup()
  agents.state = "connected"
  const created = agentSnapshot()
  created.session = { ...created.session, id: "byoa-session-2", lifecycle: "provisioning", superAgent: true }
  const createSpy = vi.spyOn(agents, "create").mockImplementation(async () => {
    agents.sessions[created.session.id] = created.session
    agents.views[created.session.id] = {
      snapshot: created,
      events: [],
      historySeq: "0",
      snapshotSeq: "0",
      loading: false,
      syncing: false,
      error: null,
      relayDeniedReason: undefined,
    }
    return created
  })
  central.registerSuperAgentMachineSession
    .mockRejectedValueOnce(new Error("Central temporarily unreachable"))
    .mockResolvedValue({
      sessionId: "byoa-session-2",
      title: "Audit machines",
      lastActiveAt: Date.now(),
      engine: "byoa",
      machineId: "m1",
      machineName: "Mac Studio",
      providerId: "claude-code",
      providerName: "Claude Code",
    })
  const submitSpy = vi.spyOn(agents, "submit")
    .mockRejectedValueOnce(new Error("Daemon temporarily unreachable"))
    .mockResolvedValue({ operationId: "op-2", commandId: "cmd-2", sessionId: "byoa-session-2", inputId: "in-2" })

  onSessionChange.mockImplementation((session, selectIt) => {
    if (selectIt) void wrapper.setProps({ sessionId: session.sessionId, sessionMeta: session })
  })

  await wrapper.get("textarea").setValue("Audit machines")

  // Attempt 1: create succeeds, central registration fails -> stays on New with pendingCreation.
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(createSpy).toHaveBeenCalledTimes(1)
  expect(central.registerSuperAgentMachineSession).toHaveBeenCalledTimes(1)
  expect(submitSpy).not.toHaveBeenCalled()
  expect(onSessionChange).not.toHaveBeenCalled()
  expect(wrapper.get('[role="alert"]').text()).toContain("Central temporarily unreachable")

  // Attempt 2: reuses created session, registration succeeds -> switches to session with draft & error intact even when initial submit fails.
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(createSpy).toHaveBeenCalledTimes(1)
  expect(central.registerSuperAgentMachineSession).toHaveBeenCalledTimes(2)
  expect(submitSpy).toHaveBeenCalledTimes(1)
  expect(onSessionChange).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "byoa-session-2" }), true)
  expect(wrapper.props("sessionId")).toBe("byoa-session-2")
  expect(wrapper.get("textarea").attributes("disabled")).toBeUndefined()
  expect(wrapper.get<HTMLTextAreaElement>("textarea").element.value).toBe("Audit machines")
  expect(wrapper.get('[role="alert"]').text()).toContain("Daemon temporarily unreachable")

  // Attempt 3: sends directly into the selected provisioning session without creating a duplicate.
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(createSpy).toHaveBeenCalledTimes(1)
  expect(submitSpy).toHaveBeenCalledTimes(2)
})

test("clears a failed pending creation when navigating to another BYOA conversation", async () => {
  const { central, agents, wrapper } = await setup()
  const first = agentSnapshot()
  first.session = { ...first.session, id: "byoa-half-1", lifecycle: "provisioning", superAgent: true }
  const second = agentSnapshot()
  second.session = { ...second.session, id: "byoa-fresh-2", lifecycle: "provisioning", superAgent: true }
  const createSpy = vi.spyOn(agents, "create")
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second)
  central.registerSuperAgentMachineSession
    .mockRejectedValueOnce(new Error("Transient error"))
    .mockResolvedValue({
      sessionId: "byoa-fresh-2",
      title: "Fresh conversation",
      lastActiveAt: Date.now(),
      engine: "byoa",
      machineId: "m1",
      machineName: "Mac Studio",
      providerId: "claude-code",
      providerName: "Claude Code",
    })
  const submitSpy = vi.spyOn(agents, "submit").mockResolvedValue({ operationId: "op-3", commandId: "cmd-3", sessionId: "byoa-fresh-2", inputId: "in-3" })

  await wrapper.get("textarea").setValue("First attempt")
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(createSpy).toHaveBeenCalledTimes(1)

  // Navigate to a different existing BYOA conversation, then back to New.
  await wrapper.setProps({ sessionId: "existing-other-session" })
  await flushPromises()
  await wrapper.setProps({ sessionId: undefined })
  await flushPromises()

  await wrapper.get("textarea").setValue("Fresh conversation")
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()

  expect(createSpy).toHaveBeenCalledTimes(2)
  expect(submitSpy).toHaveBeenCalledWith("byoa-fresh-2", "Fresh conversation", "backlog", undefined, "Fresh conversation", { mentions: [], attachmentIds: [] })
})

test("updates the Super Agent list when another view restores the local session", async () => {
  const { agents, wrapper, onSessionChange } = await setup()
  const snapshot = agentSnapshot()
  snapshot.session.archiveState = "archived"
  const id = snapshot.session.id
  agents.views[id] = { snapshot, loading: false, error: null, events: [], historySeq: "0", snapshotSeq: "0" }
  const item = { engine: "byoa" as const, sessionId: id, machineId: "m1", title: "Launch", lastActiveAt: 0, archived: true }
  await wrapper.setProps({ sessionId: id, sessionMeta: item })
  expect(wrapper.find("textarea").exists()).toBe(false)
  agents.views[id]!.snapshot!.session.archiveState = "active"
  await flushPromises()
  expect(onSessionChange).toHaveBeenCalledExactlyOnceWith({ ...item, archived: false }, false)
  expect(wrapper.find("textarea").exists()).toBe(true)
})

test("a reopened machine coordinator restores its accepted result with no local assistant message", async () => {
  const { central, wrapper } = await setup()
  const result = { objectiveId: "release", revision: 3, acceptedAt: 20, conclusion: "Both verification machines passed.", evidence: [
    { assignment: "review", role: "verify" as const, machineId: "m2", sessionId: "target", turnId: "9", reportId: "receipt",
      artifact: "rev-8", references: ["ci/run-442"] },
  ] }
  central.superAgentConclusions.mockResolvedValue([result])
  await wrapper.setProps({ sessionId: "byoa-session" })
  await flushPromises()
  expect(central.superAgentConclusions).toHaveBeenLastCalledWith("alpha", "byoa-session", "m1")
  expect(wrapper.findAll("[data-accepted-objective]")).toHaveLength(1)
  expect(wrapper.get("[data-accepted-objective]").text()).toContain(result.conclusion)
  expect(wrapper.get("[data-accepted-objective] details").text()).toContain("ci/run-442")
  central.superAgentConclusions.mockResolvedValue([{ ...result, evidence: [] }])
  dispatchAppForeground()
  await flushPromises()
  expect(wrapper.get("[data-accepted-objective]").text()).toContain(result.conclusion)
  expect(wrapper.find("[data-accepted-objective] details").exists()).toBe(false)
  await wrapper.setProps({ sessionId: undefined })
  await flushPromises()
  expect(wrapper.find("[data-accepted-objective]").exists()).toBe(false)
})

test("a temporary read failure preserves accepted text until access is revoked and hides evidence until rechecked", async () => {
  const { central, wrapper } = await setup()
  const result = { objectiveId: "release", revision: 1, acceptedAt: 20, conclusion: "Checks passed.", evidence: [
    { assignment: "review", role: "verify" as const, machineId: "m2", sessionId: "target", turnId: "9", reportId: "receipt",
      artifact: "rev-8", references: ["ci/run-442"] },
  ] }
  central.superAgentConclusions.mockResolvedValue([result])
  await wrapper.setProps({ sessionId: "byoa-session" })
  await flushPromises()
  const row = () => wrapper.find("[data-accepted-objective]")
  const refresh = async () => { dispatchAppForeground(); await flushPromises() }
  for (const failure of [
    centralRequestFailure(new TypeError("Failed to fetch"), { method: "GET", path: "/api/test", elapsedMs: 100, kind: "network" }),
    new HttpError(503, "Unavailable"),
  ]) {
    expect(row().text()).toContain("ci/run-442")
    central.superAgentConclusions.mockRejectedValueOnce(failure)
    await refresh()
    expect(row().text()).toContain(result.conclusion)
    expect(row().find("details").exists()).toBe(false)
    await refresh()
  }
  for (const status of [401, 403, 404]) {
    central.superAgentConclusions.mockRejectedValueOnce(new HttpError(status, "No access"))
    await refresh()
    expect(row().exists()).toBe(false)
    await refresh()
    expect(row().exists()).toBe(true)
  }
})

test("a late conclusion response cannot cross a BYOA conversation switch", async () => {
  const { central, wrapper } = await setup()
  let resolve!: (v: Awaited<ReturnType<typeof central.superAgentConclusions>>) => void
  central.superAgentConclusions.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  await wrapper.setProps({ sessionId: "first" })
  await flushPromises()
  await wrapper.setProps({ sessionId: "second" })
  await flushPromises()
  resolve([{ objectiveId: "first-task", acceptedAt: 10, revision: 1, conclusion: "Only the first conversation owns this.", evidence: [] }])
  await flushPromises()
  expect(central.superAgentConclusions).toHaveBeenLastCalledWith("alpha", "second", "m1")
  expect(wrapper.find("[data-accepted-objective]").exists()).toBe(false)
})

test("marks automatic on-mount machine refreshes as background requests", async () => {
  await setup({ online: true })
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  expect(platformClient.desktop.target).toHaveBeenCalledWith({ background: true })
  expect(agents.refresh).toHaveBeenCalledWith(undefined, { background: true })
  expect(providers.refresh).toHaveBeenCalledWith({ background: true })
})

test("keeps BYOA connection errors collapsed behind the machine status icon until clicked", async () => {
  const { agents, wrapper } = await setup({ online: true })
  await wrapper.setProps({ sessionId: "byoa-session" })
  agents.state = "connecting"
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  expect(wrapper.find('[data-composer-machine-status="connecting"]').exists()).toBe(true)

  agents.state = "error"
  agents.error = "Agent DataChannel failed"
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)

  await wrapper.get('button[data-composer-machine-status="error"]').trigger("click")
  await flushPromises()
  expect(wrapper.get<HTMLDetailsElement>("[data-error-notice] details").element.open).toBe(true)
  expect(wrapper.get("[data-error-notice] pre").text()).toBe("Agent DataChannel failed")

  await wrapper.get("[data-error-notice-close]").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
})
