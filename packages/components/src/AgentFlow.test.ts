import { client as platformClient } from "@deskfleet/client/platform"
import { dispatchAppForeground } from "@deskfleet/client/app-foreground"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { AgentCommand, AgentEvent, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ProviderSnapshot } from "@deskfleet/protocol/provider"
import App from "./App.vue"
import { i18n } from "./i18n/index.ts"
import { router } from "./router/index.ts"
import { actor, agentElicitation, agentEvent, agentInput, agentPermission, agentSnapshot } from "./test/agent.ts"
import { catalogFixture, sessionId as otherSessionId, workspaceId } from "./test/catalog.ts"
import { fakeCentral, machineFixture } from "./test/central.ts"
import { accountSessionKey, createAccountSession } from "./composables/useAccountSession.ts"
import { RUNNING_SEND_BEHAVIOR_STORAGE_KEY } from "./composables/useRunningSendBehavior.ts"
import { windowHeaderActionsTargetKey } from "./components/chrome/windowHeaderActions.ts"
import { useAgentSessionsStore } from "./stores/agent-sessions.ts"
import { useFleetStore } from "./stores/fleet.ts"
import { useProvidersStore } from "./stores/providers.ts"
import { deferred } from "./test/desktop-media.ts"
import SessionView from "./views/SessionView.vue"
import { useSessionDraft } from "./composables/useSessionDraft.ts"
import type { ComposerMention } from "./services/composer-mentions.ts"
import * as messageTransitions from "./services/message-sent-transition.ts"
import * as springScroll from "./services/spring-scroll.ts"
const transport = vi.hoisted(() => ({ call: vi.fn(), receive: (_value: { method: string; params: unknown }) => {}, state: (_state: string) => {} }))
vi.mock("./services/agent-client.ts", () => ({ AgentClient: class {
  constructor(_api: unknown, state: typeof transport.state, receive: typeof transport.receive) { transport.state = state; transport.receive = receive }
  call(method: string, params: unknown) {
    if (method === "initialize") transport.state("connected")
    return transport.call(method, params)
  }
  close = () => {}
} }))
const page = () => new DOMWrapper(document.body)
let wrapper: VueWrapper
let pinia: ReturnType<typeof createPinia>
let snapshot: AgentSnapshot
let events: AgentEvent[]
const button = (text: string) => wrapper.findAll("button").find(button => button.text() === text)!
function emit(kind: AgentEvent["kind"], payload: AgentEvent["payload"]): void {
  const event: AgentEvent = { sessionId: "30", seq: String(events.length + 1), kind, payload, createdAt: "now", runGeneration: 1, turnId: "70" }
  events.push(event); snapshot.session.lastEventSeq = event.seq
  transport.receive({ method: "_deskfleet/session/event", params: structuredClone(event) })
}
beforeEach(async () => {
  window.localStorage.removeItem("deskfleet.agent-configuration")
  window.localStorage.removeItem("deskfleet.session-context")
  window.localStorage.removeItem("deskfleet.window-layout-v4:30")
  snapshot = agentSnapshot(); snapshot.session.workspaceId = workspaceId
  events = []
  const catalog = catalogFixture()
  vi.spyOn(platformClient.catalog, "list").mockImplementation(async () => structuredClone(catalog))
  vi.spyOn(platformClient.desktop, "target").mockResolvedValue({ id: "local-daemon", name: "Host", online: true, desktop: true })
  transport.call.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    structuredClone(params)
    if (method === "initialize") return {}
    if (method === "_deskfleet/session/list") return snapshot.session.title ? [structuredClone(snapshot.session)] : []
    if (method === "_deskfleet/agent/configuration") return {
      provider: { id: String(params.provider), name: String(params.provider) }, models: null, reasoningEfforts: null, modes: null,
    }
    if (method === "_deskfleet/session/create") {
      snapshot.session.title = String(params.title)
      snapshot.session.provider = String(params.provider)
      catalog.workspaces[0]!.worktrees.push({ id: "31", sessionId: "30", workspaceId, directories: [{ path: "/worktree/new" }] })
      return structuredClone(snapshot)
    }
    if (method === "_deskfleet/session/subscribe") return structuredClone(snapshot)
    if (method === "_deskfleet/session/history") return structuredClone(events.filter(event => BigInt(event.seq) > BigInt(String(params.afterSeq))))
    if (method === "_deskfleet/input/submit") {
      const input = agentInput({ content: params.content as ReturnType<typeof agentInput>["content"] })
      snapshot.inputs = [input]; emit("input", input)
      return { operationId: params.operationId, commandId: "50", sessionId: "30", inputId: "40" }
    }
    return null
  })
  await router.push("/")
  pinia = createPinia()
  wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, i18n], stubs: { LiveTerminal: true } } })
  await flushPromises()
})
afterEach(() => { wrapper?.unmount(); disposePinia(pinia); vi.restoreAllMocks() })

test("a retained Session shows connecting and offline states on the machine icon without an error box", async () => {
  await wrapper.get("textarea").setValue("Keep this Session available")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()

  transport.state("connecting")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  expect(wrapper.get('[data-composer-machine-status="connecting"] svg').classes()).toContain("animate-spin")

  transport.state("idle")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  await wrapper.get('button[data-composer-machine-status="error"]').trigger("click")
  await flushPromises()

  const notice = wrapper.get("[data-error-notice]")
  expect(notice.text()).toContain(i18n.global.t("agent.disconnected"))
  expect(notice.text()).not.toContain(i18n.global.t("errors.generic.description"))
  expect(notice.find("details").exists()).toBe(false)
  expect(notice.get("button").text()).toBe(i18n.global.t("agent.reconnect"))
  expect(notice.get("button").attributes("disabled")).toBeUndefined()
  await notice.get("[data-error-notice-close]").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)

  useFleetStore(pinia).localDesktopTarget.online = false
  transport.state("error")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  expect(wrapper.get('[data-composer-machine-status="offline"] svg').classes()).toContain("text-ui-warning")
})

test("a resumed page reconnects a failed Session without a manual action", async () => {
  await wrapper.get("textarea").setValue("Keep this Session available")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  transport.state("error")
  await flushPromises()
  transport.call.mockClear()

  window.dispatchEvent(new Event("online"))
  await flushPromises()
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/session/subscribe")).toBe(true)
  expect(useAgentSessionsStore(pinia).state).toBe("connected")
})

test.each([
  { rosterOnline: false, targetOnline: true, subscriptions: 1 },
  { rosterOnline: true, targetOnline: false, subscriptions: 1 },
  { rosterOnline: false, targetOnline: false, subscriptions: 0 },
])("foreground Session recovery with rosterOnline=$rosterOnline and targetOnline=$targetOnline", async ({ rosterOnline, targetOnline, subscriptions }) => {
  wrapper.unmount()
  const fleet = useFleetStore(pinia)
  const machine = machineFixture(fleet.targetId, "team-1", "Host", rosterOnline)
  const account = createAccountSession(fakeCentral({ machines: [machine] }).central)
  try {
    await router.push({ name: "session", params: { sessionId: "30" } })
    wrapper = mount(SessionView, { props: { sessionId: "30" }, global: {
      plugins: [pinia, router, i18n], provide: { [accountSessionKey as symbol]: account, [windowHeaderActionsTargetKey as symbol]: null },
    } })
    await flushPromises()
    fleet.localDesktopTarget.online = targetOnline
    expect(account.machines.value[0]?.online).toBe(rosterOnline)
    expect(fleet.findSession("30")?.machine.online).toBe(targetOnline)
    transport.state("error")
    await flushPromises()
    transport.call.mockClear()

    dispatchAppForeground()
    await flushPromises()
    expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(subscriptions)
  } finally { account.dispose() }
})

test("a foregrounded Session recovers when its pending subscription fails after resume", async () => {
  await useAgentSessionsStore(pinia).open("30")
  const pending = deferred<AgentSnapshot>()
  const subscribe = vi.fn(async () => structuredClone(snapshot)).mockReturnValueOnce(pending.promise)
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/subscribe" ? subscribe() : normal(method, params))
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  expect(subscribe).toHaveBeenCalledOnce()

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    transport.state("error")
    await flushPromises()
    dispatchAppForeground()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(subscribe).toHaveBeenCalledOnce()
    expect(wrapper.find("[data-error-notice]").exists()).toBe(false)

    pending.reject(new Error("Agent connection closed"))
    await flushPromises()
    await vi.advanceTimersByTimeAsync(2_000)
    await flushPromises()
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
    expect(wrapper.get("textarea").element.disabled).toBe(false)
  } finally { vi.useRealTimers() }
})

test("Session subscription retries stop after five failures on a connected peer and resume on foreground", async () => {
  const subscribe = vi.fn<() => Promise<AgentSnapshot>>().mockRejectedValue(new Error("Session subscription failed"))
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/subscribe" ? subscribe() : normal(method, params))
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    await router.push({ name: "session", params: { sessionId: "30" } })
    await flushPromises()
    expect(useAgentSessionsStore(pinia).state).toBe("connected")
    expect(subscribe).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(90_000)
    expect(subscribe).toHaveBeenCalledTimes(6)
    expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
    await wrapper.get('button[data-composer-machine-status="error"]').trigger("click")
    await flushPromises()
    expect(wrapper.get("[data-error-notice]").text()).toContain("Session subscription failed")
    expect(wrapper.get<HTMLDetailsElement>("[data-error-notice] details").element.open).toBe(true)
    subscribe.mockResolvedValue(structuredClone(snapshot))
    dispatchAppForeground()
    await flushPromises()
    expect(subscribe).toHaveBeenCalledTimes(7)
    expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
    expect(wrapper.find('[data-composer-machine-status="connected"]').exists()).toBe(true)
    expect(wrapper.get("textarea").element.disabled).toBe(false)
  } finally { vi.useRealTimers() }
})

test("the Session disconnect notice retains guidance and diagnostics for real failures", async () => {
  await wrapper.get("textarea").setValue("Keep this Session available")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  const agents = useAgentSessionsStore(pinia)
  transport.state("error")
  agents.error = "Failed to fetch"
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  await wrapper.get('button[data-composer-machine-status="error"]').trigger("click")
  await flushPromises()
  expect(wrapper.get("[data-error-notice]").text()).toContain(i18n.global.t("errors.network.description"))
  expect(wrapper.get<HTMLDetailsElement>("[data-error-notice] details").element.open).toBe(true)
  expect(wrapper.get("[data-error-notice] pre").text()).toBe("Failed to fetch")

  agents.views["30"]!.error = "Could not subscribe to the Session"
  await flushPromises()
  expect(wrapper.get("[data-error-notice]").text()).toContain(i18n.global.t("errors.generic.description"))
  expect(wrapper.get<HTMLDetailsElement>("[data-error-notice] details").element.open).toBe(true)
  expect(wrapper.get("[data-error-notice] pre").text()).toBe("Could not subscribe to the Session")

  agents.views["30"]!.relayDeniedReason = "turn_quota_exhausted"
  await flushPromises()
  expect(wrapper.get("[data-error-notice]").text()).toContain(i18n.global.t("errors.turn_quota_exhausted.description"))

  await wrapper.get("[data-error-notice-close]").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
})

test("Session actions use the right side of the top-left window tab bar", async () => {
  await wrapper.get("textarea").setValue("Open the Session")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()

  const actions = page().get<HTMLElement>("[data-session-window-actions]")
  const actionGroup = actions.element.parentElement?.dataset.windowHeaderActionsGroup
  const toolbarGroup = wrapper.get("[data-window-toolbar-group]").attributes("data-window-toolbar-group")
  expect(actionGroup).toBe(toolbarGroup)
  expect(actions.get("[data-new-terminal-window]").element.nextElementSibling).toBe(actions.element.lastElementChild)
  expect(page().get("[data-new-terminal-window]").attributes("aria-label")).toBe(i18n.global.t("terminal.new"))
})

test("a disconnected Session ignores a relay reason without its error", async () => {
  await wrapper.get("textarea").setValue("Keep this Session available")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  transport.state("idle")
  useAgentSessionsStore(pinia).relayDeniedReason = "turn_quota_exhausted"
  await flushPromises()
  expect(wrapper.find("[data-error-notice]").exists()).toBe(false)
  await wrapper.get('button[data-composer-machine-status="error"]').trigger("click")
  await flushPromises()
  const notice = wrapper.get("[data-error-notice]")
  expect(notice.text()).toContain(i18n.global.t("agent.disconnected"))
  expect(notice.text()).not.toContain(i18n.global.t("errors.turn_quota_exhausted.description"))
  expect(notice.find("details").exists()).toBe(false)
})

test("session usage restores from history, follows committed updates, and remains scoped to its session", async () => {
  expect(wrapper.find("[data-agent-usage]").exists()).toBe(false)
  events.push(agentEvent(1, "acp", { sessionId: "provider", update: { sessionUpdate: "usage_update", used: 64_000, size: 128_000, cost: { amount: 0.25, currency: "USD" } } }))
  snapshot.session.lastEventSeq = "1"
  await wrapper.get("textarea").setValue("Continue the session")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(wrapper.get("[data-agent-usage]").text()).toBe("50%")
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "usage_update", used: 16_000, size: 128_000 } })
  await flushPromises()
  expect(wrapper.get("[data-agent-usage]").text()).toBe("13%")
  // Replayed older events and the SDK mirror must not replace committed usage.
  transport.receive({ method: "_deskfleet/session/event", params: structuredClone(events[0]) })
  transport.receive({ method: "session/update", params: { sessionId: "30", update: { sessionUpdate: "usage_update", used: 100_000, size: 128_000 } } })
  await flushPromises()
  expect(wrapper.get("[data-agent-usage]").text()).toBe("13%")
  await wrapper.get("[data-agent-usage]").trigger("click")
  await flushPromises()
  expect(page().get("[data-agent-usage-used]").text()).toBe("16,000 tokens")
  expect(page().find("[data-agent-usage-cost]").exists()).toBe(false)
  expect(wrapper.get('[aria-label="Conversation"]').text()).not.toContain("tokens")
  await router.push({ name: "new-session" })
  await flushPromises()
  expect(wrapper.find("[data-agent-usage]").exists()).toBe(false)
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  expect(wrapper.get("[data-agent-usage]").text()).toBe("13%")
  await wrapper.get("[data-agent-usage]").trigger("click")
  await flushPromises()
  const other = agentSnapshot()
  other.session.id = otherSessionId
  other.session.workspaceId = workspaceId
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => {
    if (params.sessionId === otherSessionId && method === "_deskfleet/session/subscribe") return structuredClone(other)
    if (params.sessionId === otherSessionId && method === "_deskfleet/session/history") return []
    return normal(method, params)
  })
  await router.push({ name: "session", params: { sessionId: otherSessionId } })
  await flushPromises()
  expect(wrapper.find("[data-agent-usage]").exists()).toBe(false)
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "usage_update", used: 96_000, size: 128_000 } })
  await flushPromises()
  expect(wrapper.find("[data-agent-usage]").exists()).toBe(false)
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  expect(wrapper.get("[data-agent-usage]").text()).toBe("75%")
})

test("a workspace prompt creates a Session, keeps shared candidates, streams tools and preserves execution when navigating away", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await vi.waitFor(() => expect(router.currentRoute.value.params.sessionId).toBe("30"))
  expect(transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]).toMatchObject({ workspaceId, title: "Implement the feature", provider: "codex", context: "directory", deferStartup: true, operationId: expect.any(String) })
  expect(wrapper.get('[aria-label="Conversation"]').text()).toContain("Implement the feature")
  expect(wrapper.find('[aria-label="Queued"]').exists()).toBe(false)
  expect(wrapper.find('a[href="#/worktrees/31"]').exists()).toBe(true)
  const delivered = agentInput({ content: [{ type: "text", text: "Implement the feature" }], state: "delivered", turnId: "70", actualDelivery: "turn_start" })
  const permission = agentPermission()
  emit("input", delivered)
  emit("turn", { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "running", startedAt: "now" })
  emit("acp", { sessionId: permission.request.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading the files" } } })
  emit("acp", { sessionId: permission.request.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read file", status: "in_progress" } })
  emit("permission", permission)
  await flushPromises()
  expect(wrapper.get('[aria-label="Conversation"]').text()).toContain("Reading the files")
  expect(wrapper.get('[aria-label="Conversation"]').text()).toContain("Read file")
  expect(button("Allow once").exists()).toBe(true)
  emit("permission", { ...permission, state: "resolved", optionId: "deny", actor: { kind: "user", userId: "Grace", sourceMachine: { originId: "remote", id: "99" } } })
  await flushPromises()
  expect(wrapper.find('[aria-label="Permissions"]').exists()).toBe(false)
  expect(wrapper.get('[aria-label="Conversation"] [data-permission-id="60"]').text()).toContain("Reject · Grace")
  await router.push({ name: "new-session" }); await flushPromises()
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/session/stop" || method === "_deskfleet/turn/cancel")).toBe(false)
})

test("a running Session stays visible while Central history and catalog lag behind creation", async () => {
  const { history, control } = platformClient.agent
  const list = vi.fn(async () => [])
  vi.mocked(platformClient.catalog.list).mockResolvedValue(catalogFixture())
  platformClient.agent.history = { available: () => true, list, snapshot: async () => snapshot, events: async () => [] }
  platformClient.agent.control = (method, params) => method === "_deskfleet/session/list" ? transport.call(method, params) : undefined
  try {
    snapshot.session.title = ""
    await useAgentSessionsStore(pinia).refresh()
    await wrapper.get("textarea").setValue("Review the changes")
    await wrapper.get('[aria-label="Send"]').trigger("click")
    await flushPromises()
    const turn = { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "running" as const, startedAt: "now" }
    snapshot.turns = [turn]
    emit("turn", turn)
    const chunk = (text: string) => emit("acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
    const conversation = () => wrapper.get('[aria-label="Conversation"]').text()
    const row = '[data-sidebar-session="30"]'
    chunk("Reading the diff")
    await vi.waitFor(() => expect(conversation()).toContain("Reading the diff"))
    expect(wrapper.get(row).text()).toContain("Review the changes")

    list.mockClear()
    window.dispatchEvent(new Event("focus"))
    await flushPromises()
    expect(list).toHaveBeenCalled()
    expect(wrapper.find(row).exists()).toBe(true)
    expect(conversation()).toContain("Reading the diff")
    chunk(" and checking tests")
    await vi.waitFor(() => expect(conversation()).toContain("Reading the diff and checking tests"))
  } finally {
    platformClient.agent.history = history
    platformClient.agent.control = control
  }
})

test("a pending Session creation completes in its retained store without navigating a replacement machine view", async () => {
  const ownerState = pinia
  const owner = useAgentSessionsStore(ownerState)
  const creation = deferred<AgentSnapshot>()
  const created = agentSnapshot()
  created.session = { ...created.session, id: "32", title: "Created on the previous machine", workspaceId }
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => {
    if (method === "_deskfleet/session/create") return creation.promise
    if (method === "_deskfleet/input/submit" && params.sessionId === "32") return { operationId: params.operationId, commandId: "52", sessionId: "32", inputId: "42" }
    return normal(method, params)
  })
  const submit = vi.spyOn(owner, "submit")
  await wrapper.get("textarea").setValue("Finish on the original machine")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/create")).toHaveLength(1)
  try {
    // Machine selection replaces the route App while retaining its original Pinia.
    wrapper.unmount()
    pinia = createPinia()
    await router.push("/")
    wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, i18n], stubs: { LiveTerminal: true } } })
    await flushPromises()
    expect(router.currentRoute.value.name).toBe("new-session")
    creation.resolve(structuredClone(created))
    await flushPromises()
    expect(router.currentRoute.value.name).toBe("new-session")
    expect(owner.sessions["32"]?.title).toBe("Created on the previous machine")
    expect(useAgentSessionsStore(pinia).sessions["32"]).toBeUndefined()
    expect(submit).toHaveBeenCalledExactlyOnceWith("32", "Finish on the original machine", "backlog", undefined, "Finish on the original machine", { mentions: [], attachmentIds: [] })
    expect(owner.preparingDrafts["32"]).toBeUndefined()
  } finally { disposePinia(ownerState) }
})

test("a rename receipt does not disable an independent backlog message", async () => {
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  const store = useAgentSessionsStore(pinia)
  const lookup = deferred<unknown>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/rename") throw new Error("Lost rename")
    if (method === "_deskfleet/command/get") return lookup.promise
    return normal(method, params)
  })
  await expect(store.rename("30", "New title")).rejects.toThrow("Lost rename")
  await flushPromises()
  const prompt = wrapper.get("[data-composer-input]")
  await prompt.setValue("Independent message")
  await button(i18n.global.t("agent.checkResult")).trigger("click")
  await flushPromises()
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/command/get", expect.anything())
  expect(wrapper.get<HTMLButtonElement>(".composer-send").element.disabled).toBe(false)
  await prompt.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
  lookup.resolve({ status: "rejected", error: "Rename rejected" })
  await flushPromises()
})

test("first delivery proceeds through a stalled and then rejected transition without a duplicate create", async () => {
  const store = useAgentSessionsStore(pinia)
  const draft = useSessionDraft("new", undefined)
  draft.draft.value = "Original"
  const route = deferred<void>()
  const submit = vi.spyOn(store, "submit").mockRejectedValue(new Error("Input rejected"))
  const create = vi.fn(async () => ({ id: "30", provider: "test", lifecycle: "ready" as const }))
  const options = { machineId: "10", create, onTransition: () => route.promise }
  const sending = draft.createAndSubmit(options)
  await draft.createAndSubmit(options)
  await flushPromises()
  expect(create).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledOnce()
  expect(store.drafts["30"]).toBe("Original")
  expect(store.preparingDrafts["30"]).toBeUndefined()
  expect(store.optimisticInputs["30"]).toBeUndefined()
  draft.draft.value = "Later"
  route.reject(new Error("Navigation failed"))
  await expect(sending).rejects.toThrow("Navigation failed")
  expect(draft.draft.value).toBe("Later")
  expect(store.draftErrors["30"]).toBe("Input rejected")
})

function draftWithReferences(key = `workspace:${workspaceId}`): { text: string; mentions: ComposerMention[] } {
  const text = "Review @README.md using @Earlier design"
  const references: Array<{ token: string; reference: ComposerMention["reference"] }> = [
    { token: "@README.md", reference: { kind: "file", originId: "origin", workspaceId, directoryIndex: 0, sourceDirectory: "/code/web", relativePath: "README.md" } },
    { token: "@Earlier design", reference: { kind: "session", originId: "origin", workspaceId, sessionId: otherSessionId } },
  ]
  const mentions = references.map(({ token, reference }, index) => ({ id: `mention-${index}`, start: text.indexOf(token), end: text.indexOf(token) + token.length, token, reference }))
  const agents = useAgentSessionsStore(pinia)
  agents.drafts[key] = text
  agents.draftMentions[key] = mentions
  return { text, mentions }
}

test("returning to a Session during reference resolution cannot submit its draft twice", async () => {
  const resolution = deferred<ReturnType<typeof agentInput>["content"]>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/composer/resolve" ? resolution.promise : normal(method, params))
  const route = { name: "session", params: { sessionId: "30" } }
  await router.push(route)
  draftWithReferences("30")
  await flushPromises()
  await wrapper.get(".composer-send").trigger("click")
  await flushPromises()
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/composer/resolve", expect.objectContaining({ sessionId: "30" }))
  await router.push({ name: "new-session" })
  await flushPromises()
  await router.push(route)
  await flushPromises()
  await wrapper.get("[data-composer-input]").trigger("keydown", { key: "Enter" })
  await flushPromises()
  resolution.resolve([{ type: "text", text: "Resolved" }])
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
  expect(useAgentSessionsStore(pinia).preparingDrafts["30"]).toBeUndefined()
})

test("new Session references resolve against the created Session before its first prompt is submitted", async () => {
  const { text, mentions } = draftWithReferences()
  const resolution = deferred<ReturnType<typeof agentInput>["content"]>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/composer/resolve" ? resolution.promise : normal(method, params))
  await flushPromises()
  expect(wrapper.findAll("[data-composer-mentions] li")).toHaveLength(2)
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()

  const agents = useAgentSessionsStore(pinia)
  expect(router.currentRoute.value.params.sessionId).toBe("30")
  expect(agents.drafts["30"]).toBeUndefined()
  expect(agents.draftMentions["30"]).toBeUndefined()
  expect(agents.optimisticInputs["30"]?.content).toEqual([{ type: "text", text }])
  expect(wrapper.get('[aria-label="Conversation"]').text()).toContain(text)
  expect(agents.drafts[`workspace:${workspaceId}`]).toBe("")
  expect(agents.draftMentions[`workspace:${workspaceId}`]).toEqual([])
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/composer/resolve", { sessionId: "30", references: mentions.map(mention => mention.reference) })
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/input/submit")).toBe(false)
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/composer/resolve")).toHaveLength(1)
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/input/submit")).toBe(false)

  const resolved: ReturnType<typeof agentInput>["content"] = [
    { type: "resource_link", uri: "file:///worktree/new/README.md", name: "README.md", size: 128 },
    { type: "text", text: `Referenced Session ${otherSessionId}: Earlier design. Read it with deskfleet_session_history.` },
  ]
  resolution.resolve(resolved)
  await flushPromises()
  const submission = transport.call.mock.calls.find(([method]) => method === "_deskfleet/input/submit")?.[1]
  expect(submission).toEqual({ sessionId: "30", operationId: expect.any(String), delivery: "backlog", content: [{ type: "text", text }, ...resolved] })
  expect(transport.call.mock.calls.findIndex(([method]) => method === "_deskfleet/session/create")).toBeLessThan(transport.call.mock.calls.findIndex(([method]) => method === "_deskfleet/composer/resolve"))
  expect(agents.drafts["30"]).toBeUndefined()
  expect(agents.draftMentions["30"]).toBeUndefined()
  expect(agents.optimisticInputs["30"]).toBeUndefined()
  expect(agents.preparingDrafts["30"]).toBeUndefined()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
  expect(wrapper.get('[aria-label="Conversation"]').text()).toContain("README.md")
  expect(wrapper.find('[aria-label="Queued"]').exists()).toBe(false)
})

test("a new Session keeps its moved draft and references when resolution fails and shows the error without submitting", async () => {
  const { text, mentions } = draftWithReferences()
  const resolution = deferred<ReturnType<typeof agentInput>["content"]>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/composer/resolve" ? resolution.promise : normal(method, params))
  await flushPromises()
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe("30")
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
  resolution.reject(new Error("Referenced file is unavailable in this Session: README.md"))
  await flushPromises()

  const agents = useAgentSessionsStore(pinia)
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/create")).toHaveLength(1)
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/input/submit")).toBe(false)
  expect(agents.drafts["30"]).toBe(text)
  expect(agents.draftMentions["30"]).toEqual(mentions)
  expect(agents.drafts[`workspace:${workspaceId}`]).toBe("")
  expect(agents.draftMentions[`workspace:${workspaceId}`]).toEqual([])
  expect(wrapper.get<HTMLTextAreaElement>("textarea").element.value).toBe(text)
  expect(wrapper.findAll("[data-composer-mentions] li")).toHaveLength(2)
  expect(wrapper.findAll('[role="alert"]').some(notice => notice.text().includes("Referenced file is unavailable in this Session: README.md"))).toBe(true)
  expect(wrapper.text()).not.toContain(i18n.global.t("agent.disconnected"))
  expect(wrapper.findAll("button").some(button => button.text() === "Reconnect")).toBe(false)
  expect(agents.views["30"]?.error).toBeNull()
  expect(agents.draftErrors["30"]).toContain("Referenced file is unavailable")
  expect(agents.state).toBe("connected")
  expect(agents.preparingDrafts["30"]).toBeUndefined()
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()
  await wrapper.get("textarea").setValue(`${text} again`)
  expect(agents.drafts["30"]).toBe(`${text} again`)
  transport.call.mockImplementation((method, params) => method === "_deskfleet/composer/resolve"
    ? [{ type: "resource_link", uri: "file:///worktree/new/README.md", name: "README.md" }]
    : normal(method, params))
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/create")).toHaveLength(1)
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
  expect(agents.drafts["30"]).toBe("")
  expect(agents.draftErrors["30"]).toBeUndefined()
})

test.each(["archiving", "archived"] as const)("questions remain visible but cannot be answered and the composer is hidden while a Session is %s", async archiveState => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  emit("elicitation", agentElicitation())
  await flushPromises()
  expect(wrapper.get('[data-testid="elicitation-submit"]').attributes("disabled")).toBeUndefined()
  emit("session", { ...snapshot.session, archiveState })
  await flushPromises()
  expect(wrapper.find("textarea").exists()).toBe(false)
  expect(wrapper.get('[data-testid="elicitation-submit"]').attributes("disabled")).toBeDefined()
  await wrapper.get('[data-testid="elicitation-decline"]').trigger("click")
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/elicitation/respond")).toBe(false)
})

test.each(["subscribe", "history", "reconnect"])("an existing Session queues one prompt while %s is pending", async phase => {
  const input = agentInput({ id: "39", state: "delivered", turnId: "70" })
  const turn = { id: "70", sessionId: "30", initialInputId: input.id, dispatchCommandId: "50", runGeneration: 1, state: "running" as const, startedAt: "now" }
  snapshot.inputs = [input]
  snapshot.turns = [turn]
  snapshot.session.lastEventSeq = "2"
  events = [agentEvent(1, "input", input), agentEvent(2, "turn", turn)]
  const pending = deferred<void>()
  const normal = transport.call.getMockImplementation()!
  let failFirst = phase === "reconnect"
  transport.call.mockImplementation(async (method, params) => {
    if (failFirst && method === "_deskfleet/session/subscribe") {
      failFirst = false
      throw new Error("Interrupted")
    }
    const result = await normal(method, params)
    if (method === (phase === "history" ? "_deskfleet/session/history" : "_deskfleet/session/subscribe")) await pending.promise
    return result
  })
  const submissions = () => transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit").map(([, params]) => params)
  localStorage.setItem(RUNNING_SEND_BEHAVIOR_STORAGE_KEY, "steer")
  window.dispatchEvent(new StorageEvent("storage", { key: RUNNING_SEND_BEHAVIOR_STORAGE_KEY, newValue: "steer", storageArea: localStorage }))
  try {
    await router.push({ name: "session", params: { sessionId: "30" } })
    await flushPromises()
    if (phase === "reconnect") {
      await wrapper.get('button[data-composer-machine-status="error"]').trigger("click")
      await wrapper.get("[data-error-notice] button").trigger("click")
      await flushPromises()
    }
    const view = useAgentSessionsStore(pinia).views["30"]!
    expect(view.syncing).toBe(true)
    expect(view.snapshot?.turns[0]?.id).toBe(phase === "history" ? "70" : undefined)
    expect(wrapper.get<HTMLButtonElement>("[data-composer-yolo]").element.disabled).toBe(true)
    expect(wrapper.getComponent({ name: "AgentConfigurationSelector" }).props("disabled")).toBe(true)
    const prompt = wrapper.get<HTMLTextAreaElement>("[data-composer-input]")
    await prompt.setValue("Queue this")
    if (phase === "subscribe") await prompt.trigger("keydown", { key: "Enter" })
    else await wrapper.get(".composer-send").trigger("click")
    await flushPromises()
    expect(submissions()).toEqual([{ sessionId: "30", operationId: expect.any(String), delivery: "backlog", content: [{ type: "text", text: "Queue this" }] }])
    await prompt.setValue("Next draft")
    pending.resolve()
    await flushPromises()
    expect(view.syncing).toBe(false)
    expect(submissions()).toHaveLength(1)
    expect(prompt.element.value).toBe("Next draft")
    expect(wrapper.get<HTMLButtonElement>("[data-composer-yolo]").element.disabled).toBe(false)
    expect(wrapper.get(".composer-send").attributes("aria-label")).toBe("Steer now")
  } finally {
    pending.resolve()
    localStorage.removeItem(RUNNING_SEND_BEHAVIOR_STORAGE_KEY)
  }
})

test("returning to cached conversation history stays visible while syncing, while live updates respect manual scrolling", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  snapshot.elicitations = [agentElicitation()]
  emit("elicitation", snapshot.elicitations[0]!)
  await flushPromises()
  await router.push({ name: "new-session" })
  await flushPromises()

  const restored = deferred<AgentSnapshot>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/subscribe" ? restored.promise : normal(method, params))
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  const session = wrapper.findComponent(SessionView)
  expect(session.find("[data-session-scroll-area]").exists()).toBe(true)
  const scroller = session.get<HTMLElement>("[data-session-scroll-viewport]")
  expect(scroller.attributes("data-reka-scroll-area-viewport")).toBe("")
  Object.defineProperties(scroller.element, { scrollHeight: { value: 1600 }, clientHeight: { value: 400 }, scrollTop: { value: 0, writable: true } })
  const scrollTo = vi.spyOn(scroller.element, "scrollTo").mockImplementation(() => {
    expect(session.find('[data-testid="agent-elicitation"]').exists()).toBe(true)
    expect(session.text()).not.toContain("Restoring conversation")
  })
  expect(session.text()).not.toContain("Restoring conversation")
  expect(session.find('[data-testid="agent-elicitation"]').exists()).toBe(true)
  restored.resolve(structuredClone(snapshot))
  await flushPromises()
  expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 1600 })

  scrollTo.mockClear()
  await scroller.trigger("scroll")
  transport.call.mockImplementation(normal)
  const subscribes = transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe").length
  await useAgentSessionsStore(pinia).refresh("99")
  await useAgentSessionsStore(pinia).refresh("30")
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(subscribes)
  // A real gap still repairs the checkpoint without losing the scroll position.
  snapshot.session = { ...snapshot.session, title: "Renamed elsewhere", lastEventSeq: String(events.length + 1) }
  events.push(agentEvent(events.length + 1, "session", structuredClone(snapshot.session)))
  await useAgentSessionsStore(pinia).refresh("30")
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(subscribes + 1)
  expect(useAgentSessionsStore(pinia).views["30"]?.historySeq).toBe(snapshot.session.lastEventSeq)
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "More context" } } })
  await vi.waitFor(() => expect(useAgentSessionsStore(pinia).views["30"]!.events).toHaveLength(events.length))
  await flushPromises()
  expect(scrollTo).not.toHaveBeenCalled()
  scroller.element.scrollTop = 1200
  await scroller.trigger("scroll")
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Still working" } } })
  await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 1600 }))
})

test("the new-session composer defaults to the working directory and remembers a changed choice", async () => {
  const checkbox = wrapper.get('[role="checkbox"][aria-label="New worktree"]')
  expect(checkbox.attributes("aria-checked")).toBe("false")
  await checkbox.trigger("click")
  await flushPromises()
  expect(window.localStorage.getItem("deskfleet.session-context")).toBe("worktree")
  expect(checkbox.attributes("aria-checked")).toBe("true")
  await checkbox.trigger("click")
  await flushPromises()
  expect(checkbox.attributes("aria-checked")).toBe("false")
  expect(window.localStorage.getItem("deskfleet.session-context")).toBe("directory")
  await wrapper.get("textarea").setValue("Fix it in place")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]).toMatchObject({ workspaceId, context: "directory" })
  window.localStorage.removeItem("deskfleet.session-context")
})

test("choosing a working directory on the new-session composer passes cwd through session create", async () => {
  const home = {
    path: "/home/agent",
    parentPath: "/home",
    homePath: "/home/agent",
    roots: [{ name: "/", path: "/" }],
    directories: [{ name: "project", path: "/home/agent/project", hidden: false }],
  }
  const project = {
    path: "/home/agent/project",
    parentPath: "/home/agent",
    homePath: "/home/agent",
    roots: [{ name: "/", path: "/" }],
    directories: [],
  }
  vi.spyOn(platformClient.filesystem, "listDirectories")
    .mockResolvedValueOnce(home)
    .mockResolvedValueOnce(project)
  expect(wrapper.find("[data-composer-cwd]").exists()).toBe(true)
  await wrapper.get("[data-composer-cwd]").trigger("click")
  await flushPromises()
  await page().get('button[data-path="/home/agent/project"]').trigger("click")
  await flushPromises()
  await page().findAll("button").find(button => button.text() === "Select folder")!.trigger("click")
  await flushPromises()
  await vi.waitFor(() => expect(wrapper.get("[data-composer-cwd]").text()).toContain("project"))
  await wrapper.get("textarea").setValue("Work in the chosen folder")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]).toMatchObject({
    workspaceId, context: "directory", cwd: "/home/agent/project", deferStartup: true,
  })
})

test("the new-session composer lists local and remote branches, defaults to currentBranch, hides when New worktree is unchecked, and passes the chosen baseBranch for worktree sessions", async () => {
  wrapper.unmount()
  disposePinia(pinia)
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "_deskfleet/git/branches") {
      return { workspaceId, currentBranch: "main", branches: ["main", "feat/local", "origin/main", "origin/release"] }
    }
    return normal(method, params)
  })
  await router.push("/")
  pinia = createPinia()
  wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, i18n], stubs: { LiveTerminal: true } } })
  await flushPromises()

  const checkbox = wrapper.get('[role="checkbox"][aria-label="New worktree"]')
  await checkbox.trigger("click")
  await flushPromises()
  expect(checkbox.attributes("aria-checked")).toBe("true")
  const branchTrigger = wrapper.get('[data-composer-branch]')
  expect(branchTrigger.attributes("aria-label")).toBe("Base branch: main")
  expect(branchTrigger.text()).toBe("main")

  await checkbox.trigger("click")
  await flushPromises()
  expect(wrapper.find('[data-composer-branch]').exists()).toBe(false)
  await checkbox.trigger("click")
  await flushPromises()
  expect(wrapper.find('[data-composer-branch]').exists()).toBe(true)

  await wrapper.get('[data-composer-branch]').trigger("click")
  await flushPromises()
  const items = page().findAll('[aria-label="Base branch"] [role="menuitemradio"]')
  expect(items.map(item => item.text())).toEqual(["main", "feat/local", "origin/main", "origin/release"])
  await items.find(item => item.text() === "origin/release")!.trigger("click")
  await flushPromises()
  expect(wrapper.get('[data-composer-branch]').text()).toBe("origin/release")

  await wrapper.get("textarea").setValue("Start from release")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]).toMatchObject({
    workspaceId,
    context: "worktree",
    baseBranch: "origin/release",
  })
})

test("preparing a worktree sends pinned default branch revisions when starting the next session", async () => {
  await wrapper.get('[role="checkbox"][aria-label="New worktree"]').trigger("click")
  await flushPromises()
  const normal = transport.call.getMockImplementation()!
  const baseRevisions = [{ path: "/repo", revision: "a".repeat(40) }]
  transport.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "_deskfleet/git/prepare") return { workspaceId, context: "worktree", status: "ready", repositories: [{ root: "/repo", branch: "main", changes: [] }], baseRevisions }
    return normal(method, params)
  })
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  expect(wrapper.get("[data-composer-branch]").text()).toBe("Latest main")
  await wrapper.get("textarea").setValue("Start from the latest code")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  const params = transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]
  expect(params).toMatchObject({ workspaceId, context: "worktree", baseRevisions })
  expect(params).not.toHaveProperty("baseBranch")
})

test("new sessions use the selected configured provider and show its name", async () => {
  vi.spyOn(platformClient.providers, "list").mockResolvedValue({
    revision: "registry-1", shellEnvironmentDefault: true, templates: [],
    providers: [
      { id: "codex", template: "codex", name: "Codex", env: {} },
      { id: "work-codex", template: "codex", name: "Work Codex", icon: "deepseek", env: { CODEX_HOME: "/work/config" } },
    ],
  })
  await useProvidersStore(pinia).refresh()
  await flushPromises()
  await wrapper.get('[data-agent-configuration-trigger]').trigger("click")
  await flushPromises()
  await page().get('[data-agent-control="agent"]').trigger("click")
  await page().get('[role="menuitemradio"][data-value="work-codex"]').trigger("click")
  await flushPromises()
  expect(wrapper.findAll('[data-agent-configuration-trigger]')).toHaveLength(1)
  expect(wrapper.find('[aria-label="Choose provider"]').exists()).toBe(false)
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/agent/configuration", { provider: "work-codex", workspaceId, probeId: expect.any(String), cache: true, includeMatrix: false, preview: true })
  await vi.waitFor(() => expect(wrapper.find('[data-provider-icon="deepseek"]').exists()).toBe(true))
  await wrapper.get("textarea").setValue("Use the work account")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]).toMatchObject({ provider: "work-codex" })
  expect(wrapper.get('[data-agent-configuration-trigger]').text()).toContain("Work Codex")
  expect(wrapper.get('[data-agent-configuration-trigger] [data-provider-icon]').attributes('data-provider-icon')).toBe("deepseek")

  vi.mocked(platformClient.providers.list).mockResolvedValue({ revision: "registry-1", shellEnvironmentDefault: true, templates: [], providers: [{ id: "work-codex", template: "codex", name: "Work Codex", icon: "claude", env: {} }] })
  await useProvidersStore(pinia).refresh()
  await flushPromises()
  expect(wrapper.get('[data-agent-configuration-trigger] [data-provider-icon]').attributes('data-provider-icon')).toBe("claude")
})

test("restored sessions show pending provider identity until its configuration loads", async () => {
  wrapper.unmount()
  disposePinia(pinia)
  const read = deferred<ProviderSnapshot>()
  const list = vi.spyOn(platformClient.providers, "list").mockReturnValueOnce(read.promise)
  snapshot.session.provider = "work-codex"
  const call = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/list"
    ? Promise.resolve([structuredClone(snapshot.session)]) : call(method, params))
  await router.push({ name: "session", params: { sessionId: "30" } })
  pinia = createPinia()
  wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, i18n], stubs: { LiveTerminal: true } } })
  await flushPromises()
  expect(wrapper.get('[data-agent-configuration-trigger]').text()).toBe("Agent")
  expect(wrapper.find('[data-agent-configuration-trigger] [data-provider-pending]').exists()).toBe(true)
  expect(wrapper.text()).not.toContain("Provider unavailable")

  read.resolve({ revision: "registry-1", shellEnvironmentDefault: true, templates: [], providers: [{ id: "work-codex", template: "codex", name: "Work Codex", icon: "deepseek", env: {} }] })
  await flushPromises()
  expect(wrapper.get('[data-agent-configuration-trigger]').text()).toBe("Work Codex")
  await vi.waitFor(() => expect(wrapper.get('[data-agent-configuration-trigger] [data-provider-icon]').attributes("data-provider-icon")).toBe("deepseek"))
  expect(wrapper.find('[data-agent-configuration-trigger] [data-provider-pending]').exists()).toBe(false)

  list.mockResolvedValue({ revision: "registry-1", shellEnvironmentDefault: true, templates: [], providers: [] })
  await useProvidersStore(pinia).refresh()
  await flushPromises()
  expect(wrapper.get('[data-agent-configuration-trigger]').text()).toBe("Provider unavailable")
  expect(wrapper.find('[data-agent-configuration-trigger] [data-provider-pending]').exists()).toBe(false)
})

test("an empty provider list links to Agents settings and prevents session creation", async () => {
  vi.spyOn(platformClient.providers, "list").mockResolvedValue({ revision: "registry-1", shellEnvironmentDefault: true, templates: [], providers: [] })
  await useProvidersStore(pinia).refresh()
  await flushPromises()
  await wrapper.get("textarea").setValue("Keep my draft")
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
  expect(wrapper.find('a[href="#/settings/agents"]').exists()).toBe(true)
  await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/session/create")).toBe(false)
})

test.each([true, false])("an inventory refresh cannot override the subscribed resume capability (%s)", async resume => {
  snapshot.session.providerSessionId = "saved"
  snapshot.session.capabilities = { steering: true, resume }
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  const agents = useAgentSessionsStore(pinia)
  const listed = structuredClone(snapshot.session)
  delete listed.capabilities
  if (!resume) delete listed.providerSessionId
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/list" ? [listed] : normal(method, params))
  await agents.refresh("30")
  expect(agents.sessions["30"]!.capabilities).toBeUndefined()
  await wrapper.get("textarea").setValue("Next step")
  expect(wrapper.get<HTMLButtonElement>(".composer-send").element.disabled).toBe(!resume)
})

test("a stopped agent asks for nothing and the next message is simply sent", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await vi.waitFor(() => expect(router.currentRoute.value.params.sessionId).toBe("30"))
  emit("run", { sessionId: "30", generation: 1, state: "stopped", startedAt: "now", endedAt: "now" })
  await flushPromises()
  expect(wrapper.get("main").text()).not.toMatch(/stopped|Resume/u)
  const prompt = wrapper.get<HTMLTextAreaElement>("textarea")
  expect(prompt.attributes("placeholder")).toBe("Describe a task for the agent")
  await prompt.setValue("Keep going")
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit").at(-1)?.[1]).toMatchObject({ content: [{ type: "text", text: "Keep going" }] })
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/session/resume")).toBe(false)
})

test("unsupported multiple directories show a warning while the Session can keep accepting work", async () => {
  snapshot.session.capabilities = { steering: true, resume: true, additionalDirectories: false }
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  const warning = () => wrapper.findAll(".ui-notice").find(notice => notice.text().includes("does not support multiple directories"))
  expect(warning()).toBeUndefined()

  const catalog = await platformClient.catalog.list()
  catalog.workspaces[0]!.worktrees.find(worktree => worktree.sessionId === "30")!.directories.push({ path: "/worktree/api" })
  vi.spyOn(platformClient.catalog, "list").mockResolvedValue(catalog)
  await useFleetStore(pinia).refreshLocalCatalog()
  await flushPromises()
  expect(warning()!.attributes("role")).toBe("status")
  expect(warning()!.classes()).toContain("bg-ui-warning/8")
  expect(warning()!.text()).toContain("Work continues in the default directory")
  expect(warning()!.text()).toContain("/worktree/new")
  await wrapper.get("textarea").setValue("Keep going")
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit").at(-1)?.[1]).toMatchObject({ content: [{ type: "text", text: "Keep going" }] })

  snapshot.session.capabilities.additionalDirectories = true
  emit("session", snapshot.session)
  await flushPromises()
  expect(warning()).toBeUndefined()
  delete snapshot.session.capabilities.additionalDirectories
  emit("session", snapshot.session)
  await flushPromises()
  expect(warning()).toBeUndefined()
})

test("the Session shortcut opens a new shell in a window below Chat", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await vi.waitFor(() => expect(router.currentRoute.value.params.sessionId).toBe("30"))
  const dial = vi.spyOn(platformClient.terminal, "dial").mockImplementation(async options => ({
    id: options.terminalId, title: "new", cwd: "/worktree/new", cols: 80, rows: 24, status: "running",
    ...(options.mode === "create" && options.worktreeId ? { worktreeId: options.worktreeId } : {}),
  }))
  const hangup = vi.spyOn(platformClient.terminal, "hangup").mockResolvedValue()
  await wrapper.get("[data-new-terminal-window]").trigger("click")
  await vi.waitFor(() => expect(dial).toHaveBeenCalledOnce())
  expect(dial).toHaveBeenCalledWith(expect.objectContaining({ mode: "create", worktreeId: "31" }))
  await vi.waitFor(() => expect(wrapper.find('[aria-label="Shell 1"][role="tab"]').exists()).toBe(true))
  expect(wrapper.get(`[data-window-tab-id="terminal:${dial.mock.calls[0]![0].terminalId}"]`).element.closest(".dv-groupview"))
    .not.toBe(wrapper.get('[data-window-tab-id="chat"]').element.closest(".dv-groupview"))
  expect(wrapper.get("aside").find('a[href^="#/terminals/"]').exists()).toBe(false)
  await wrapper.get('[aria-label="Close Shell 1"]').trigger("click")
  await vi.waitFor(() => expect(hangup).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(wrapper.find('[aria-label="Shell 1"][role="tab"]').exists()).toBe(false))
})


test("discovery cannot block a new Session or replace its saved choices at send time", async () => {
  const saved = { provider: "codex", model: "orbit", reasoningEffort: "high", mode: "agent" }
  useAgentSessionsStore(pinia).draftConfiguration = { ...saved }
  const read = deferred<void>()
  const original = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/agent/configuration" && params.preview) await read.promise
    return original(method, params)
  })
  await wrapper.get("textarea").setValue("Use my saved model")
  await wrapper.get("[data-agent-configuration-trigger]").trigger("click")
  await flushPromises()
  try {
    expect(transport.call).toHaveBeenCalledWith("_deskfleet/agent/configuration", expect.objectContaining({ ...saved, preview: true }))
    const send = wrapper.get<HTMLButtonElement>('[aria-label="Send"]')
    expect(send.element.disabled).toBe(false)
    await send.trigger("click")
    await flushPromises()
    expect(transport.call).toHaveBeenCalledWith("_deskfleet/session/create", expect.objectContaining(saved))
  } finally { read.resolve(); await flushPromises() }
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
})

test("the selected model, effort and native mode reach a newly created Session through the agent channel", async () => {
  const original = transport.call.getMockImplementation()!
  let model = "sequoia"
  let effort = "medium"
  let mode = "workspace-write"
  transport.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "_deskfleet/agent/configuration") {
      if (params.release) return null
      model = String(params.model ?? model)
      effort = String(params.reasoningEffort ?? effort)
      mode = String(params.mode ?? mode)
      return {
        provider: { id: "codex", name: "Codex" },
        models: { id: "model", currentValue: model, options: [{ id: "sequoia", name: "Sequoia" }, { id: "orbit", name: "Orbit" }] },
        reasoningEfforts: { id: "effort", currentValue: effort, options: [{ id: "medium", name: "Medium" }, { id: "high", name: "High" }] },
        modes: { id: "mode", currentValue: mode, options: [{ id: "workspace-write", name: "Workspace access" }, { id: "agent", name: "Auto review" }] },
      }
    }
    return original(method, params)
  })
  await wrapper.get('[aria-label="Configure agent: Codex"]').trigger("click")
  await flushPromises()
  await page().get('[data-agent-control="model"]').trigger("click")
  await page().get('[role="menuitemradio"][data-value="orbit"]').trigger("click")
  await flushPromises()
  await page().get('[data-agent-control="reasoning"]').trigger("click")
  await page().get('[role="menuitemradio"][data-value="high"]').trigger("click")
  await flushPromises()
  await page().get('[data-agent-control="mode"]').trigger("click")
  await page().get('[role="menuitemradio"][data-value="agent"]').trigger("click")
  await flushPromises()
  await wrapper.get("textarea").setValue("Use the selected reasoning model")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.find(([method]) => method === "_deskfleet/session/create")?.[1]).toMatchObject({ model: "orbit", reasoningEffort: "high", mode: "agent" })
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/input/submit")).toBe(true)
  window.localStorage.removeItem("deskfleet.agent-configuration")
})

test("the latest Agent response opens the fork dialog and navigates to the independent conversation", async () => {
  snapshot.session.capabilities = { steering: true, resume: true, fork: true }
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  emit("input", agentInput({ state: "delivered", turnId: "70", actualDelivery: "turn_start" }))
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The feature is ready" } } })
  emit("turn", { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "completed", startedAt: "now", endedAt: "now" })
  await flushPromises()
  const conversation = wrapper.get('[aria-label="Conversation"]')
  expect(conversation.findAll('[aria-label="Fork session"]')).toHaveLength(1)
  await conversation.get('[aria-label="Fork session"]').trigger("click")
  await flushPromises()
  const dialog = page().get('[role="dialog"]')
  await dialog.get('[role="radio"][value="directory"]').trigger("click")
  const forked = agentSnapshot()
  forked.session = { ...snapshot.session, id: "32", context: "directory", title: "Fork from the response", lastEventSeq: "0" }
  const forkResponse = deferred<AgentSnapshot>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method: string, params: Record<string, unknown>) => {
    if (method === "_deskfleet/session/fork") return forkResponse.promise
    if (method === "_deskfleet/session/subscribe" && params.sessionId === "32") return structuredClone(forked)
    if (method === "_deskfleet/session/history" && params.sessionId === "32") return []
    return normal(method, params)
  })
  await dialog.get(".ui-button-primary").trigger("click")
  await flushPromises()
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/session/fork", { sessionId: "30", context: "directory", operationId: expect.any(String) })
  expect(conversation.get('[aria-label="Fork session"]').attributes("aria-disabled")).toBe("true")
  expect(router.currentRoute.value.params.sessionId).toBe("30")
  forkResponse.resolve(structuredClone(forked))
  await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe("32")
  expect(wrapper.get('[data-window-tab-id="chat"]').text()).toContain("Fork from the response")
  expect(wrapper.find('aside a[href="#/sessions/30"]').exists()).toBe(true)
})

test("a supported idle Session forks in the chosen workspace context and navigates to the independent conversation", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
  expect(page().findAll('[role="menuitem"]').some(item => item.text() === "Fork session")).toBe(false)
  snapshot.session = { ...snapshot.session, capabilities: { steering: true, resume: true, fork: true } }
  emit("session", snapshot.session)
  await flushPromises()
  await page().findAll('[role="menuitem"]').find(item => item.text() === "Fork session")!.trigger("click"); await flushPromises()
  let dialog = page().get('[role="dialog"]')
  expect(dialog.get('[role="radio"][value="worktree"]').attributes("aria-checked")).toBe("true")
  await vi.waitFor(() => expect(dialog.element.contains(document.activeElement)).toBe(true))
  await dialog.trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  await vi.waitFor(() => expect(document.activeElement).toBe(wrapper.get('[aria-label="Session actions"]').element))
  await wrapper.get('[aria-label="Session actions"]').trigger("keydown", { key: "ArrowDown" }); await flushPromises()
  await page().findAll('[role="menuitem"]').find(item => item.text() === "Fork session")!.trigger("keydown", { key: "Enter" }); await flushPromises()
  dialog = page().get('[role="dialog"]')
  await dialog.get('[role="radio"][value="directory"]').trigger("click")
  const forked = agentSnapshot()
  forked.session = { ...snapshot.session, id: "32", context: "directory", title: "Forked conversation", lastEventSeq: "0" }
  const forkResponse = deferred<AgentSnapshot>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "_deskfleet/session/fork") return forkResponse.promise
    if (method === "_deskfleet/session/subscribe" && params.sessionId === "32") return structuredClone(forked)
    if (method === "_deskfleet/session/history" && params.sessionId === "32") return []
    return normal(method, params)
  })
  const submittedBefore = transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit").length
  await dialog.get(".ui-button-primary").trigger("click")
  await flushPromises()
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/session/fork", { sessionId: "30", context: "directory", operationId: expect.any(String) })
  await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
  expect(page().findAll('[role="menuitem"]').find(item => item.text() === "Rename session")?.attributes("aria-disabled")).toBe("true")
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(button("Check result")).toBeUndefined()
  expect(router.currentRoute.value.params.sessionId).toBe("30")
  forkResponse.resolve(structuredClone(forked))
  await flushPromises()
  expect(router.currentRoute.value.params.sessionId).toBe("32")
  expect(wrapper.get('[data-window-tab-id="chat"]').text()).toContain("Forked conversation")
  expect(wrapper.find('aside a[href="#/sessions/30"]').exists()).toBe(true)
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(submittedBefore)
})

test("a pending fork completes in its retained store without navigating another machine's equal Session ID", async () => {
  snapshot.session.capabilities = { steering: true, resume: true, fork: true }
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  const ownerState = pinia
  const owner = useAgentSessionsStore(ownerState)
  const forkResponse = deferred<AgentSnapshot>()
  const forked = agentSnapshot()
  forked.session = { ...snapshot.session, id: "32", title: "Forked on the previous machine", lastEventSeq: "0" }
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/fork" ? forkResponse.promise : normal(method, params))
  await wrapper.get('[aria-label="Session actions"]').trigger("click")
  await flushPromises()
  await page().findAll('[role="menuitem"]').find(item => item.text() === "Fork session")!.trigger("click")
  await flushPromises()
  await page().get('[role="dialog"] .ui-button-primary').trigger("click")
  await flushPromises()
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/fork")).toHaveLength(1)
  try {
    wrapper.unmount()
    pinia = createPinia()
    await router.push({ name: "session", params: { sessionId: "30" } })
    wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, i18n], stubs: { LiveTerminal: true } } })
    await flushPromises()
    forkResponse.resolve(structuredClone(forked))
    await flushPromises()
    expect(router.currentRoute.value.params.sessionId).toBe("30")
    expect(owner.sessions["32"]?.title).toBe("Forked on the previous machine")
    expect(useAgentSessionsStore(pinia).sessions["32"]).toBeUndefined()
    expect(wrapper.get("main").text()).not.toContain("Forked on the previous machine")
  } finally { disposePinia(ownerState) }
})

test.each(["completed", "failed"] as const)("checking a lost fork response recovers a %s operation without repeating the fork", async status => {
  snapshot.session.capabilities = { steering: true, resume: true, fork: true }
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  const forked = agentSnapshot()
  forked.session = { ...snapshot.session, id: "32", title: "Recovered fork", lastEventSeq: "0" }
  let command: AgentCommand
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "_deskfleet/session/fork") {
      command = {
        id: "51", operationId: String(params.operationId), actor, sessionId: "32", method,
        params, isCanonical: true, status, receivedAt: "now",
        ...(status === "completed" ? { result: structuredClone(forked) } : { error: "Fork failed" }),
      }
      throw new Error("Fork response lost")
    }
    if (method === "_deskfleet/command/get") return command
    if (method === "_deskfleet/session/subscribe" && params.sessionId === "32") return structuredClone(forked)
    if (method === "_deskfleet/session/history" && params.sessionId === "32") return []
    return normal(method, params)
  })
  await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
  await page().findAll('[role="menuitem"]').find(item => item.text() === "Fork session")!.trigger("click"); await flushPromises()
  const dialog = page().get('[role="dialog"]')
  await dialog.get(".ui-button-primary").trigger("click")
  await flushPromises()
  expect(dialog.get('[role="alert"]').text()).toBe("Fork response lost")
  expect(dialog.findAll('[role="radio"]').every(radio => radio.attributes("disabled") !== undefined)).toBe(true)
  expect(dialog.get(".ui-button-primary").text()).toBe("Check result")
  expect(router.currentRoute.value.params.sessionId).toBe("30")
  emit("elicitation", agentElicitation())
  await flushPromises()
  expect(dialog.get(".ui-button-primary").attributes("disabled")).toBeUndefined()
  await dialog.get(".ui-button").trigger("click")
  await flushPromises()
  await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
  expect(page().findAll('[role="menuitem"]').find(item => item.text() === "Rename session")?.attributes("aria-disabled")).toBe("true")
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  await button("Check result").trigger("click")
  await flushPromises()
  if (status === "completed") {
    expect(router.currentRoute.value.params.sessionId).toBe("32")
    expect(wrapper.get('[data-window-tab-id="chat"]').text()).toContain("Recovered fork")
  } else {
    expect(router.currentRoute.value.params.sessionId).toBe("30")
    expect(wrapper.get("main").text()).toContain("Fork failed")
    await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
    expect(page().findAll('[role="menuitem"]').find(item => item.text() === "Rename session")?.attributes("aria-disabled")).toBeUndefined()
    await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
    expect(button("Check result")).toBeUndefined()
  }
  expect(transport.call.mock.calls.filter(([method]) => method === "_deskfleet/session/fork")).toHaveLength(1)
  expect(transport.call).toHaveBeenCalledWith("_deskfleet/command/get", { operationId: command!.operationId })
})

test.each(["permission", "elicitation"] as const)("a pending %s blocks fresh forks from the menu and an already-open dialog", async kind => {
  snapshot.session.capabilities = { steering: true, resume: true, fork: true }
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
  const question = kind === "permission" ? agentPermission() : agentElicitation()
  emit(kind, question)
  await flushPromises()
  expect(page().findAll('[role="menuitem"]').some(item => item.text() === "Fork session")).toBe(false)
  emit(kind, { ...question, state: "cancelled" })
  await flushPromises()
  await page().findAll('[role="menuitem"]').find(item => item.text() === "Fork session")!.trigger("click"); await flushPromises()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.get(".ui-button-primary").attributes("disabled")).toBeUndefined()
  emit(kind, question)
  await flushPromises()
  expect(dialog.get(".ui-button-primary").attributes("disabled")).toBeDefined()
  await dialog.get(".ui-button-primary").trigger("click")
  expect(transport.call.mock.calls.some(([method]) => method === "_deskfleet/session/fork")).toBe(false)
  emit(kind, { ...question, state: "cancelled" })
  await flushPromises()
  expect(dialog.get(".ui-button-primary").attributes("disabled")).toBeUndefined()
})

test("fork is unavailable while a Session is running a turn or archived", async () => {
  snapshot.session.capabilities = { steering: true, resume: true, fork: true }
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await wrapper.get('[aria-label="Session actions"]').trigger("click"); await flushPromises()
  expect(page().findAll('[role="menuitem"]').some(item => item.text() === "Fork session")).toBe(true)
  transport.state("error")
  await flushPromises()
  expect(page().findAll('[role="menuitem"]').find(item => item.text() === "Fork session")!.attributes("data-disabled")).toBeDefined()
  transport.state("connected")
  emit("turn", { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "running", startedAt: "now" })
  await flushPromises()
  expect(page().findAll('[role="menuitem"]').some(item => item.text() === "Fork session")).toBe(false)
  emit("turn", { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "completed", startedAt: "now", endedAt: "now" })
  emit("session", { ...snapshot.session, archiveState: "archived" })
  await flushPromises()
  expect(page().findAll('[role="menuitem"]').some(item => item.text() === "Fork session")).toBe(false)
})


test("switching away and back restores a manual reading position before synchronization finishes", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  const scroller = wrapper.findComponent(SessionView).get<HTMLElement>("[data-session-scroll-viewport]")
  let top = 350
  // Match CSSOM View behavior where detached elements return 0 for scrollTop during DockviewVue disposal.
  Object.defineProperties(scroller.element, {
    scrollHeight: { value: 1600 },
    clientHeight: { value: 400 },
    scrollTop: { get: () => scroller.element.isConnected ? top : 0, set: value => { top = value } },
  })
  await scroller.trigger("scroll")
  await router.push({ name: "new-session" })
  await flushPromises()
  const restored = deferred<AgentSnapshot>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/subscribe" ? restored.promise : normal(method, params))
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollTo")
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  expect(scroll).toHaveBeenCalledWith({ top: 350 })
  expect(wrapper.findComponent(SessionView).text()).not.toContain("Restoring conversation")
  scroll.mockClear()
  restored.resolve(structuredClone(snapshot))
  await flushPromises()
  expect(scroll).not.toHaveBeenCalled()
})

test("scroll-to-bottom appears when reading history and restores follow on click", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  const session = wrapper.findComponent(SessionView)
  const scroller = session.get<HTMLElement>("[data-session-scroll-viewport]")
  let top = 1200
  Object.defineProperties(scroller.element, {
    scrollHeight: { value: 1600 },
    clientHeight: { value: 400 },
    scrollTop: { get: () => scroller.element.isConnected ? top : 0, set: value => { top = value } },
  })
  await scroller.trigger("scroll")
  expect(session.find("[data-scroll-to-bottom]").exists()).toBe(false)

  scroller.element.scrollTop = 200
  await scroller.trigger("scroll")
  const button = session.get("[data-scroll-to-bottom]")
  expect(button.attributes("aria-label")).toBe("Scroll to bottom")
  expect(button.classes()).toContain("pointer-events-auto")
  expect(button.element.parentElement?.classList.contains("pointer-events-auto")).toBe(false)

  const springs: Array<{ resolve: (completed: boolean) => void; cancel: ReturnType<typeof vi.fn> }> = []
  const spring = vi.spyOn(springScroll, "scrollSpring").mockImplementation(() => {
    let resolveFinished!: (completed: boolean) => void
    const finished = new Promise<boolean>(resolve => { resolveFinished = resolve })
    const cancel = vi.fn()
    springs.push({ resolve: resolveFinished, cancel })
    return { finished, cancel }
  })
  const scrollTo = vi.spyOn(scroller.element, "scrollTo").mockImplementation(() => {})
  await button.trigger("click")
  expect(spring).toHaveBeenCalledExactlyOnceWith(scroller.element, 1600)
  expect(session.find("[data-scroll-to-bottom]").exists()).toBe(false)

  scroller.element.scrollTop = 400
  await scroller.trigger("scroll")
  expect(session.find("[data-scroll-to-bottom]").exists()).toBe(false)

  spring.mockClear()
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Followed update" } } })
  await flushPromises()
  await vi.waitFor(() => expect(spring).toHaveBeenCalledWith(scroller.element, 1600))
  expect(scrollTo).not.toHaveBeenCalled()
  expect(springs).toHaveLength(2)

  // Retarget resolves the first handle as incomplete; follow must stay armed on the latest spring.
  springs[0]!.resolve(false)
  await flushPromises()
  expect(session.find("[data-scroll-to-bottom]").exists()).toBe(false)

  springs[1]!.resolve(true)
  await flushPromises()
  emit("acp", { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After spring" } } })
  await flushPromises()
  await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ top: 1600 }))
  scrollTo.mockRestore()

  await router.push({ name: "new-session" })
  await flushPromises()
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1600)
  const returnScroll = vi.spyOn(HTMLElement.prototype, "scrollTo")
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  expect(session.get("[data-session-scroll-viewport]").element).toBe(scroller.element)
  expect(returnScroll).toHaveBeenCalledWith({ top: 1600 })
})

test("returning to an already-loaded session without a saved scroll offset still scrolls to the bottom", async () => {
  await wrapper.get("textarea").setValue("Implement the feature")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  await router.push({ name: "new-session" })
  await flushPromises()
  const restored = deferred<AgentSnapshot>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation((method, params) => method === "_deskfleet/session/subscribe" ? restored.promise : normal(method, params))
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1600)
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollTo")
  await router.push({ name: "session", params: { sessionId: "30" } })
  await flushPromises()
  expect(scroll).toHaveBeenCalledWith({ top: 1600 })
  restored.resolve(structuredClone(snapshot))
  await flushPromises()
})

test("deferred Session startup opens immediately with bubble animation, renders startup status in the reply area, and clears cleanly if stopped", async () => {
  snapshot.session.lifecycle = "provisioning"
  snapshot.runs = []
  const transitions = vi.spyOn(messageTransitions, "consumeSentMessageTransition")
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 320, 48))
  const submission = deferred<{ operationId: string; commandId: string; sessionId: string; inputId: string }>()
  const normal = transport.call.getMockImplementation()!
  transport.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/input/submit") return submission.promise
    if (method === "_deskfleet/session/stop") {
      const stopped = { generation: 1, sessionId: "30", state: "stopped" as const, startedAt: "now", endedAt: "now" }
      snapshot.runs = [stopped]
      emit("run", stopped)
      return structuredClone(snapshot)
    }
    return normal(method, params)
  })

  await wrapper.get("textarea").setValue("Cut the video clip")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()

  expect(router.currentRoute.value.params.sessionId).toBe("30")
  const conversation = wrapper.get('[aria-label="Conversation"]')
  const initialBubble = conversation.get("[data-user-message-bubble]").element
  expect(conversation.text()).toContain("Cut the video clip")
  expect(initialBubble.getAttribute("data-message-sending")).toBe("true")
  const animation = transitions.mock.results.flatMap(result => result.type === "return" ? result.value : [])[0]!
  const cancelledAnimations = vi.spyOn(animation, "cancel")
  expect(conversation.get("[data-agent-startup-status]").text()).toBe(i18n.global.t("agent.lifecycle.provisioning"))
  expect(wrapper.findAll('[role="status"]').filter(node => node.text().includes(i18n.global.t("agent.lifecycle.provisioning")))).toHaveLength(1)

  // Resolving durable input keeps the same mounted bubble without cancelling its send animation.
  const input = agentInput({ content: [{ type: "text", text: "Cut the video clip" }] })
  snapshot.inputs = [input]
  emit("input", input)
  submission.resolve({ operationId: "op-1", commandId: "50", sessionId: "30", inputId: input.id })
  await flushPromises()
  expect(conversation.get("[data-user-message-bubble]").element).toBe(initialBubble)
  expect(cancelledAnimations).not.toHaveBeenCalled()

  // Transition from worktree provisioning to provider startup updates the in-reply status.
  snapshot.session.lifecycle = "ready"
  emit("session", { ...snapshot.session })
  const starting = { generation: 1, sessionId: "30", state: "starting" as const, startedAt: "now" }
  snapshot.runs = [starting]
  emit("run", starting)
  await flushPromises()
  expect(conversation.get("[data-agent-startup-status]").text()).toBe(i18n.global.t("agent.runState.starting"))
  expect(wrapper.findAll('[role="status"]').filter(node => node.text().includes(i18n.global.t("agent.runState.starting")))).toHaveLength(1)

  // Stopping the Agent during startup removes the startup status without unmounting the bubble.
  await wrapper.get('[aria-label="Session actions"]').trigger("click")
  await flushPromises()
  await page().findAll('[role="menuitem"]').find(item => item.text() === i18n.global.t("agent.stop"))!.trigger("click")
  await flushPromises()
  await page().get('[role="dialog"]').findAll("button").find(item => item.text() === i18n.global.t("agent.stop"))!.trigger("click")
  await flushPromises()
  expect(conversation.find("[data-agent-startup-status]").exists()).toBe(false)
  expect(conversation.get("[data-user-message-bubble]").element).toBe(initialBubble)
  expect(cancelledAnimations).not.toHaveBeenCalled()

  // Sending another message after stopping animates the new bubble in and restarts the in-reply status.
  const secondInput = agentInput({ id: "41", content: [{ type: "text", text: "Export 1080p MP4 instead" }] })
  transport.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/input/submit") {
      snapshot.inputs = [...snapshot.inputs, secondInput]
      emit("input", secondInput)
      const restarted = { generation: 2, sessionId: "30", state: "starting" as const, startedAt: "now" }
      snapshot.runs = [...snapshot.runs, restarted]
      emit("run", restarted)
      return { operationId: "op-2", commandId: "51", sessionId: "30", inputId: secondInput.id }
    }
    return normal(method, params)
  })
  await wrapper.get("textarea").setValue("Export 1080p MP4 instead")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(conversation.findAll("[data-user-message-bubble]")).toHaveLength(2)
  expect(conversation.text()).toContain("Export 1080p MP4 instead")
  expect(wrapper.find('[aria-label="Queued"]').exists()).toBe(false)
  expect(conversation.findAll("[data-user-message-bubble]")[1]!.attributes("data-message-sending")).toBe("true")
  expect(conversation.get("[data-agent-startup-status]").text()).toBe(i18n.global.t("agent.runState.starting"))

  // Sending a third message while startup is already active queues it in AgentBacklog instead of adding a third bubble.
  const queuedInput = agentInput({ id: "42", content: [{ type: "text", text: "Also normalize audio" }] })
  transport.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/input/submit") {
      snapshot.inputs = [...snapshot.inputs, queuedInput]
      emit("input", queuedInput)
      return { operationId: "op-3", commandId: "52", sessionId: "30", inputId: queuedInput.id }
    }
    return normal(method, params)
  })
  await wrapper.get("textarea").setValue("Also normalize audio")
  await wrapper.get('[aria-label="Send"]').trigger("click")
  await flushPromises()
  expect(conversation.findAll("[data-user-message-bubble]")).toHaveLength(2)
  expect(wrapper.get('[aria-label="Queued"]').text()).toContain("Also normalize audio")

  // Once a turn starts, promoted bubbles stay in the conversation while the queued input remains in the backlog.
  const turn = { id: "70", sessionId: "30", initialInputId: input.id, dispatchCommandId: "50", runGeneration: 2, state: "running" as const, startedAt: "now" }
  snapshot.inputs[0] = { ...input, state: "dispatching", turnId: turn.id, actualDelivery: "turn_start" }
  snapshot.turns = [turn]
  emit("input", snapshot.inputs[0]!)
  emit("turn", turn)
  await flushPromises()
  expect(conversation.findAll("[data-user-message-bubble]")).toHaveLength(2)
  expect(wrapper.get('[aria-label="Queued"]').text()).toContain("Also normalize audio")
  expect(wrapper.get('[aria-label="Queued"]').text()).not.toContain("Export 1080p MP4 instead")
})
