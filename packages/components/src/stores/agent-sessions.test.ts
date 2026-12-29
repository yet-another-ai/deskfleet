import { Session as InspectorSession } from "node:inspector/promises"
import { conversationCacheKey, type ConversationCache } from "../services/conversation-cache.ts"
import { createMachinePreview, machinePreviewKey } from "../services/machine-preview.ts"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest"
import { computed, createApp, defineComponent, h, isReactive, ref } from "vue"
import type { AgentCommand, AgentEvent, AgentMethods, AgentPreview, AgentReceipt } from "@deskfleet/protocol/agent"
import type { AgentConfiguration } from "@deskfleet/protocol/agent-configuration"
import { agentElicitation, agentEvent, agentInput, agentPermission, agentSnapshot, actor } from "../test/agent.ts"
import { catalogFixture } from "../test/catalog.ts"
import { deferred } from "../test/desktop-media.ts"
import { historyPeer, historyTraces } from "../test/session-history-replay.ts"
import { replayReader, type ReaderStep } from "../test/session-reader-replay.ts"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { replayInventory, type InventoryStep } from "../test/session-inventory-replay.ts"
import { replaySessionProgress, type SessionProgressStep } from "../test/session-progress-replay.ts"
import { useAgentSessionsStore } from "./agent-sessions.ts"
import { eventBytes, liveBytes, readerBytes } from "./agent-history-turns.ts"
import { useConversationHistory } from "../composables/useConversationHistory.ts"
import { useProvidersStore } from "./providers.ts"
import { client as platformClient } from "@deskfleet/client/platform"
import { captureAnalyticsContext, trackEvent } from "../services/analytics.ts"
import { RelayConnectionError, type RelayDeniedReason } from "@deskfleet/client/relay"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import { projectConversation, promotedPendingInputs } from "../services/agent-conversation.ts"
import { createAgentUsageSelector } from "../services/agent-usage.ts"
vi.mock("../services/analytics.ts", () => { const trackEvent = vi.fn(); return { trackEvent, captureAnalyticsContext: vi.fn(() => trackEvent) } })
const mock = vi.hoisted(() => ({ call: vi.fn(), connect: vi.fn(async () => {}), close: vi.fn(), notification: (_value: { method: string; params: unknown }) => {}, request: (_value: { id: string; method: string; params: unknown }): Promise<unknown> => Promise.resolve(), state: (_state: string, _error?: string, _reason?: RelayDeniedReason) => {} }))
vi.mock("../services/agent-client.ts", () => ({ AgentClient: class {
  get historyRestore() { return accelerated }
  get historyRanges() { return ranges }
  constructor(_api: unknown, state: typeof mock.state, notification: typeof mock.notification, request: typeof mock.request) { mock.state = state; mock.notification = notification; mock.request = request }
  connect = mock.connect; call = mock.call; close = mock.close
} }))
let accelerated = false
let ranges = false
let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  accelerated = false
  ranges = false
  vi.mocked(trackEvent).mockClear()
  pinia = createPinia(); setActivePinia(pinia); mock.call.mockReset(); mock.close.mockClear()
  vi.spyOn(platformClient.catalog, "list").mockResolvedValue({ ...catalogFixture(), workspaces: [], sessions: [], sessionIds: [] })
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    structuredClone(params)
    if (method === "initialize") return { _meta: { deskfleet: { identity: actor } } }
    if (method === "_deskfleet/session/subscribe") return agentSnapshot()
    if (method === "_deskfleet/session/history") return []
    if (method === "_deskfleet/session/list") return [agentSnapshot().session]
    return null
  })
})
afterEach(() => { disposePinia(pinia); vi.mocked(platformClient.catalog.list).mockRestore(); vi.useRealTimers() })
const receive = (event: AgentEvent) => mock.notification({ method: "_deskfleet/session/event", params: event })
const tracked = (event: string) => vi.mocked(trackEvent).mock.calls.filter(([name]) => name === event).map(([, metadata]) => metadata)
// The mock records every event's metadata as one union, so the name filter cannot narrow it.
const sessionActions = () => tracked("session_action") as Array<{ action: string; outcome?: string; context?: string; scope?: string; provider?: string }>

test("an attend interrupted by a dropped connection does not register on the replacement channel", async () => {
  const store = useAgentSessionsStore()
  mock.state("connected")
  const initialize = deferred<{ _meta: { deskfleet: { identity: typeof actor } } }>()
  mock.call.mockImplementation(async (method: string) => method === "initialize" ? initialize.promise : null)
  const attending = store.attend("30")
  await flushPromises()
  mock.state("error", "Agent connection closed")
  mock.state("connected")
  initialize.resolve({ _meta: { deskfleet: { identity: actor } } })
  await expect(attending).resolves.toBe(false)
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual(["initialize"])
  await expect(store.attend("30")).resolves.toBe(true)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/attend")).toHaveLength(1)
})

test("a late handshake rejection cannot restart initialization on the replacement channel", async () => {
  const store = useAgentSessionsStore()
  const old = deferred<void>()
  const current = deferred<void>()
  mock.call.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  mock.state("connected")
  const dropped = store.attend("30")
  await flushPromises()
  mock.state("error")
  mock.state("connected")
  const replacement = store.attend("30")
  await flushPromises()
  old.reject(new Error("Channel closed"))
  await dropped
  const latest = store.attend("31")
  current.resolve()
  await expect(Promise.all([replacement, latest])).resolves.toEqual([false, true])
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual(["initialize", "initialize", "_deskfleet/session/attend"])
})

test("leave does not open a connection after the channel has already closed", async () => {
  const store = useAgentSessionsStore()
  mock.state("error", "Agent connection closed")
  await store.leave("30")
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/leave")).toBe(false)
})

test("exposes relay recovery metadata only while the failed agent connection needs it", () => {
  const store = useAgentSessionsStore()
  mock.state("error", "Relay unavailable", "turn_quota_exhausted")
  expect(store.relayDeniedReason).toBe("turn_quota_exhausted")
  mock.state("connecting")
  expect(store.relayDeniedReason).toBeUndefined()
  mock.state("error", "Relay unavailable", "free_plan")
  mock.state("error", "Permission denied")
  expect(store.relayDeniedReason).toBeUndefined()
})

test.each(["_deskfleet/session/subscribe", "_deskfleet/session/history"])("keeps per-view relay metadata paired with its own %s error", async failedMethod => {
  const original = mock.call.getMockImplementation()!
  let failure: Error | undefined = new RelayConnectionError("turn_quota_exhausted")
  mock.call.mockImplementation(async (method: string, ...args: unknown[]) => {
    if (method === failedMethod && failure) throw failure
    return original(method, ...args)
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  expect(store.views["30"]?.relayDeniedReason).toBe("turn_quota_exhausted")
  failure = new Error("Conversation access denied")
  await store.open("30")
  expect(store.views["30"]?.error).toBe(failure.message)
  expect(store.views["30"]?.relayDeniedReason).toBeUndefined()
  failure = undefined
  await store.open("30")
  expect(store.views["30"]?.error).toBeNull()
  expect(store.views["30"]?.relayDeniedReason).toBeUndefined()
})

test("background loading preserves unread state and another viewer's acknowledgement clears it", async () => {
  const snapshot = agentSnapshot()
  snapshot.session.lastCompletedSeq = "1"
  mock.call.mockImplementation(async (method: string) => {
    if (method === "_deskfleet/session/list") return [snapshot.session]
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/session/history") return []
    return null
  })
  const store = useAgentSessionsStore()
  await store.refresh()
  await store.open("30", false)
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/read")).toBe(false)
  receive(agentEvent(1, "session", { ...snapshot.session, lastReadSeq: "1", lastEventSeq: "1" }))
  expect(store.sessions["30"]?.lastReadSeq).toBe("1")
  expect(store.views["30"]?.snapshot?.session.lastReadSeq).toBe("1")
})

test("a delayed read acknowledgement cannot overwrite a newer completion", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  receive(agentEvent(1, "session", { ...agentSnapshot().session, lastCompletedSeq: "1", lastEventSeq: "1" }))
  const acknowledgement = agentSnapshot()
  acknowledgement.session = { ...acknowledgement.session, lastCompletedSeq: "1", lastReadSeq: "1", lastEventSeq: "2" }
  const response = deferred<Pick<typeof acknowledgement, "session">>()
  mock.call.mockReturnValueOnce(response.promise)
  const marking = store.markRead("30", "1")
  await flushPromises()
  await store.markRead("30", "1")
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/read")).toHaveLength(1)
  receive(agentEvent(2, "session", acknowledgement.session))
  receive(agentEvent(3, "session", { ...acknowledgement.session, lastCompletedSeq: "3", lastEventSeq: "3" }))
  response.resolve({ session: acknowledgement.session })
  await marking
  expect(store.sessions["30"]).toMatchObject({ lastCompletedSeq: "3", lastReadSeq: "1" })
  expect(store.views["30"]?.snapshot?.session).toMatchObject({ lastCompletedSeq: "3", lastReadSeq: "1" })
})

test("opening again retries a failed read acknowledgement with the same operation identity", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Connection lost"))
  await expect(store.markRead("30", "1")).rejects.toThrow("Connection lost")
  const pending = Object.values(store.operations)[0]!
  expect(pending.error).toBe("Connection lost")
  const acknowledged = agentSnapshot()
  acknowledged.session = { ...acknowledged.session, lastCompletedSeq: "1", lastReadSeq: "1", lastEventSeq: "2" }
  mock.call.mockResolvedValueOnce({ session: acknowledged.session })
  await store.markRead("30", "1")
  const calls = mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/read")
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
  expect(store.operations[pending.operationId]).toBeUndefined()
  expect(store.sessions["30"]?.lastReadSeq).toBe("1")
})

test("marking a session unread rewinds the shared watermark and retries a lost response", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, lastCompletedSeq: "4", lastReadSeq: "3", lastEventSeq: "8" }
  mock.call.mockRejectedValueOnce(new Error("Connection lost"))
  await expect(store.markUnread("30")).rejects.toThrow("Connection lost")
  const pending = Object.values(store.operations)[0]!
  expect(pending.method).toBe("_deskfleet/session/unread")
  mock.call.mockResolvedValueOnce({ session: snapshot.session })
  await store.markUnread("30")
  const calls = mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/unread")
  expect(calls).toHaveLength(2)
  expect(calls[1]).toEqual(calls[0])
  expect(store.sessions["30"]).toMatchObject({ lastCompletedSeq: "4", lastReadSeq: "3", lastEventSeq: "8" })
  expect(store.views["30"]?.snapshot?.session.lastReadSeq).toBe("3")
  expect(store.operations[pending.operationId]).toBeUndefined()
})

test.each([
  { workspaceId: "20", context: "worktree" as const, scope: "workspace" },
  { workspaceId: undefined, context: "directory" as const, scope: "machine" },
])("session creation records acknowledged $scope context and the snapshot provider slug", async ({ workspaceId, context, scope }) => {
  const store = useAgentSessionsStore(); await store.open("30")
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, workspaceId, context }
  mock.call.mockResolvedValueOnce(snapshot)
  await store.create(workspaceId, "Private session title", context, "private-provider", "private-branch")
  expect(tracked("session_action")).toEqual([
    { action: "create", outcome: "attempt", context, scope },
    { action: "create", outcome: "success", context, scope, provider: "codex" },
  ])
  expect(JSON.stringify(tracked("session_action"))).not.toContain("private")
})

test("session creation passes an explicit directory cwd and omits it for worktree or default", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockResolvedValue(agentSnapshot())
  await store.create(undefined, "Home chat", "directory", "codex", undefined, undefined, false, { cwd: "/home/agent/code" })
  expect(mock.call.mock.calls.at(-1)?.[0]).toBe("_deskfleet/session/create")
  expect(mock.call.mock.calls.at(-1)?.[1]).toMatchObject({ context: "directory", cwd: "/home/agent/code" })

  await store.create("20", "Workspace chat", "directory", "codex", undefined, undefined, false, { deferStartup: true })
  expect(mock.call.mock.calls.at(-1)?.[1]).toMatchObject({ workspaceId: "20", context: "directory", deferStartup: true })
  expect(mock.call.mock.calls.at(-1)?.[1]).not.toHaveProperty("cwd")

  await store.create("20", "Worktree chat", "worktree", "codex", "main", undefined, false, { cwd: "/ignored" })
  expect(mock.call.mock.calls.at(-1)?.[1]).toMatchObject({ workspaceId: "20", context: "worktree", baseBranch: "main" })
  expect(mock.call.mock.calls.at(-1)?.[1]).not.toHaveProperty("cwd")
})

test.each(["backlog", "steer"] as const)("acknowledged %s input records only delivery", async delivery => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockResolvedValueOnce(agentInput())
  await store.submit("30", "Read /private/project and use the private token", delivery, "70")
  expect(tracked("input_submitted")).toEqual([{ outcome: "attempt", delivery }, { outcome: "success", delivery }])
})

test.each(["archive", "restore"] as const)("acknowledged session %s records no session content", async action => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockResolvedValueOnce(agentSnapshot())
  await store[action]("30")
  expect(tracked("session_action")).toEqual(action === "archive"
    ? [{ action: "archive", outcome: "success" }]
    : [
      { action: "restore", outcome: "attempt", context: "worktree", scope: "workspace" },
      { action: "restore", outcome: "success", context: "worktree", scope: "workspace" },
    ])
})

test.each(["create", "fork", "submit", "archive", "restore"] as const)("failed session %s does not record success", async action => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Action failed"))
  const result = action === "create" ? store.create("20", "Private title", "directory", "private-provider")
    : action === "fork" ? store.fork("30", "directory")
    : action === "submit" ? store.submit("30", "Private prompt", "backlog")
    : store[action]("30")
  await expect(result).rejects.toThrow("Action failed")
  expect(tracked("session_action")).toEqual(["create", "fork", "restore"].includes(action) ? [
    { action, outcome: "attempt", context: action === "restore" ? "worktree" : "directory", scope: "workspace" },
    { action, outcome: "failure", context: action === "restore" ? "worktree" : "directory", scope: "workspace" },
  ] : [])
  expect(tracked("input_submitted")).toEqual(action === "submit" ? [{ outcome: "attempt", delivery: "backlog" }, { outcome: "failure", delivery: "backlog" }] : [])
})

test.each(["create", "fork", "submit", "archive", "restore"] as const)("session %s uses its captured analytics context through completion", async action => {
  const store = useAgentSessionsStore(); await store.open("30")
  const captured = vi.fn()
  vi.mocked(captureAnalyticsContext).mockReturnValueOnce(captured)
  const response = Promise.withResolvers<unknown>()
  mock.call.mockReturnValueOnce(response.promise)
  const operation = action === "create" ? store.create("20", "Private title", "directory", "provider")
    : action === "fork" ? store.fork("30", "directory")
    : action === "submit" ? store.submit("30", "Private prompt", "backlog")
    : store[action]("30")
  response.resolve(action === "submit" ? agentInput() : agentSnapshot())
  await operation
  expect(trackEvent).not.toHaveBeenCalled()
  const event = action === "submit" ? "input_submitted" : "session_action"
  expect(captured).toHaveBeenLastCalledWith(event, expect.objectContaining(action === "submit" ? { outcome: "success" } : { action, outcome: "success" }))
})

test("a rejected input uses the captured context for its failure event", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const captured = vi.fn()
  vi.mocked(captureAnalyticsContext).mockReturnValueOnce(captured)
  mock.call.mockRejectedValueOnce(new Error("Connection closed after navigation"))
  await expect(store.submit("30", "Private prompt", "backlog")).rejects.toThrow("Connection closed")
  expect(trackEvent).not.toHaveBeenCalled()
  expect(captured.mock.calls).toEqual([
    ["input_submitted", { outcome: "attempt", delivery: "backlog" }],
    ["input_submitted", { outcome: "failure", delivery: "backlog" }],
  ])
})

test("metadata replies for unopened Sessions update the list without creating a reader", async () => {
  const store = useAgentSessionsStore()
  await store.refresh()
  const session = { ...agentSnapshot().session, lastCompletedSeq: "4", lastReadSeq: "3", lastEventSeq: "8" }
  mock.call.mockResolvedValueOnce({ session })
  await store.markUnread("30")
  expect(store.sessions["30"]).toEqual(session)
  expect(store.views["30"]).toBeUndefined()
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/subscribe")).toBe(false)
})

test("sidebar updates retain no old inputs or reader state for 100 unopened Sessions", async () => {
  const store = useAgentSessionsStore()
  const bodies: WeakRef<object>[] = []
  await store.refresh()
  mock.call.mockImplementation(async (method: string, { sessionId }: { sessionId: string }) => {
    const snapshot = agentSnapshot()
    const archived = method === "_deskfleet/session/archive"
    const renamed = method === "_deskfleet/session/rename"
    snapshot.session = { ...snapshot.session, id: sessionId, lastCompletedSeq: "4", markedUnreadSeq: "4",
      lastEventSeq: archived ? "8" : renamed ? "7" : "6", title: archived || renamed ? "Updated" : "Old",
      archiveState: archived ? "archived" : "active" }
    // A structurally valid Session update can carry additional receipt fields.
    const input = agentInput({ sessionId, state: "delivered", content: [{ type: "text", text: sessionId.padEnd(128 * 1024, ".") }] })
    snapshot.inputs = [input]
    bodies.push(new WeakRef(input.content))
    return snapshot
  })
  for (let index = 0; index < 100; index++) {
    const id = String(30 + index)
    await store.markUnread(id)
    await store.rename(id, "Updated")
    await store.archive(id)
  }
  expect(Object.values(store.sessions)).toHaveLength(100)
  expect(Object.values(store.sessions).every(row => row.title === "Updated" && row.archiveState === "archived" && row.markedUnreadSeq === "4")).toBe(true)
  expect(store.views).toEqual({})
  expect(store.operations).toEqual({})
  // Drop the mock's result history and end the WeakRef creation job before
  // collecting. This works on the ordinary Vitest runner without --expose-gc.
  mock.call.mockClear()
  const inspector = new InspectorSession()
  inspector.connect()
  try {
    await flushPromises()
    await inspector.post("HeapProfiler.collectGarbage")
    expect(bodies.filter(body => body.deref() !== undefined).length).toBe(0)
  } finally { inspector.disconnect() }
})

test("rename updates the session list and open view without changing its conversation or draft", async () => {
  const snapshot = agentSnapshot()
  snapshot.inputs = [agentInput()]
  const original = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) =>
    method === "_deskfleet/session/subscribe" ? snapshot : original(method, params))
  const store = useAgentSessionsStore(); await store.open("30")
  store.drafts["30"] = "Unsent follow-up"
  const session = { ...snapshot.session, title: "Payment investigation", titleCustomized: true, lastEventSeq: "2" }
  mock.call.mockResolvedValueOnce({ session })
  await store.rename("30", "Payment investigation")
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/rename", {
    sessionId: "30", title: "Payment investigation", operationId: expect.any(String),
  })
  expect(store.sessions["30"]?.title).toBe("Payment investigation")
  expect(store.views["30"]?.snapshot?.inputs).toEqual(snapshot.inputs)
  expect(store.views["30"]?.snapshot?.session.title).toBe("Payment investigation")
  expect(store.views["30"]?.snapshotSeq).toBe("0")
  expect(store.drafts["30"]).toBe("Unsent follow-up")
  expect(store.operations).toEqual({})
})

test("a rename response cannot replace a newer title received from another viewer", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, title: "First rename", titleCustomized: true, lastEventSeq: "1" }
  const response = deferred<Pick<typeof snapshot, "session">>()
  mock.call.mockReturnValueOnce(response.promise)
  const renaming = store.rename("30", "First rename")
  await flushPromises()
  receive(agentEvent(1, "session", snapshot.session))
  receive(agentEvent(2, "session", { ...snapshot.session, title: "Newer shared title", lastEventSeq: "2" }))
  response.resolve({ session: snapshot.session }); await renaming
  expect(store.sessions["30"]?.title).toBe("Newer shared title")
  expect(store.views["30"]?.snapshot?.session.title).toBe("Newer shared title")
})

test.each(["live", "history"] as const)("a paged %s permission across a gap recovers its actionable checkpoint", async source => {
  accelerated = ranges = true
  const store = useAgentSessionsStore()
  await store.open("30")
  mock.call.mockClear()
  const permission = agentPermission()
  permission.request.toolCall.title = "p".repeat(100_000)
  const control = agentEvent(source === "live" ? 2 : 1, "permission", permission)
  const first = source === "live" ? textChunk(1, "earlier") : control
  const second = source === "live" ? control : agentEvent(2, "input", agentInput())
  const checkpoint = Promise.withResolvers<ReturnType<typeof agentSnapshot>>()
  mock.call.mockImplementation(async (method, params) => method === "_deskfleet/session/subscribe" ? checkpoint.promise
    : params.afterSeq === "0" ? [first, second] : [textChunk(3, "arrived during recovery")])
  receive(second)
  await flushPromises()
  const current = store.views["30"]!
  expect(current.historySeq).toBe("2")
  expect(current.snapshotSeq).toBe(source === "live" ? "1" : "0")
  expect(current.events.find(event => event.seq === control.seq)?.historyPart?.requiresSnapshot).toBe(true)
  expect(current.snapshot?.permissions).toEqual([])
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "3"
  snapshot.permissions = [permission]
  checkpoint.resolve(snapshot)
  await flushPromises()
  expect(current).toMatchObject({ error: null, historySeq: "3", snapshotSeq: "3" })
  expect(current.snapshot?.permissions).toEqual([permission])
  expect(current.events.map(event => event.seq)).toEqual(["1", "2", "3"])
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(1)
})

test("a contiguous large question folds before paging without another subscription", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  mock.call.mockClear()
  const question = agentElicitation()
  question.request.message = "q".repeat(100_000)
  receive(agentEvent(1, "elicitation", question))
  await flushPromises()
  expect(store.views["30"]?.snapshot?.elicitations).toEqual([question])
  expect(store.views["30"]?.events[0]?.historyPart?.requiresSnapshot).toBe(true)
  expect(mock.call).not.toHaveBeenCalled()
})

test("history filling an event gap cannot roll back newer session metadata", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  const history = deferred<AgentEvent[]>()
  mock.call.mockImplementation(async method => method === "_deskfleet/session/history" ? history.promise : null)
  const renamed = agentEvent(3, "session", { ...agentSnapshot().session, title: "Archived remotely", archiveState: "archived", lastEventSeq: "3" })
  const input = agentEvent(1, "input", agentInput())
  const run = agentEvent(2, "run", { sessionId: "30", generation: 1, state: "stopped", startedAt: "now" })

  receive(renamed)
  receive(input)
  expect(store.sessions["30"]).toMatchObject({ title: "Archived remotely", archiveState: "archived", lastEventSeq: "3" })

  history.resolve([input, run, renamed])
  await flushPromises()
  expect(store.views["30"]?.snapshot?.session).toMatchObject({ title: "Archived remotely", archiveState: "archived", lastEventSeq: "3" })
})

test("a delayed snapshot cannot replace newer metadata learned from the session list", async () => {
  const snapshot = deferred<ReturnType<typeof agentSnapshot>>()
  const latest = { ...agentSnapshot().session, title: "Archived remotely", archiveState: "archived" as const, lastEventSeq: "3" }
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? snapshot.promise
    : method === "_deskfleet/session/list" ? [latest] : method === "_deskfleet/session/history" ? [] : null)
  const store = useAgentSessionsStore()
  const opening = store.open("30", false)
  await store.refresh()
  snapshot.resolve(agentSnapshot())
  await opening
  expect(store.sessions["30"]).toEqual(latest)
})

test.each([false, true])("retrying a lost rename response reuses its operation and updates an idle view (completed: %s)", async completed => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Lost rename response"))
  await expect(store.rename("30", "Payment investigation")).rejects.toThrow("Lost rename response")
  const original = mock.call.mock.lastCall!
  const operation = Object.values(store.operations)[0]!
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, title: "Payment investigation", titleCustomized: true, lastEventSeq: "1" }
  if (completed) {
    mock.call.mockResolvedValueOnce({ id: "50", operationId: operation.operationId, actor, sessionId: "30",
      method: operation.method, params: operation.params, isCanonical: true, status: "completed", result: { kind: "session_snapshot", sessionId: "30" }, receivedAt: "now" } satisfies AgentCommand)
      .mockResolvedValueOnce({ session: snapshot.session })
  } else mock.call.mockResolvedValueOnce(null).mockResolvedValueOnce({ session: snapshot.session })
  expect(store.state).toBe("idle")
  await store.rename("30", "Payment investigation")
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/command/get", { operationId: operation.operationId })
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/rename")).toEqual([original, original])
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(1)
  expect(store.sessions["30"]?.title).toBe("Payment investigation")
  expect(store.views["30"]?.snapshot?.session.title).toBe("Payment investigation")
  expect(store.operations).toEqual({})
})

test("command updates replace catalogs without losing configuration and outrank stale reads", async () => {
  useProvidersStore().providers = [{ id: "codex", name: "Codex", template: "codex", icon: "codex" }]
  const store = useAgentSessionsStore(); await store.open("30")
  const stale = { provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null, commands: [{ name: "old", description: "Old" }], skills: [] }
  const response = deferred<typeof stale>()
  mock.call.mockReturnValueOnce(response.promise)
  const reading = store.sessionConfiguration("30", true)
  await flushPromises()
  receive(agentEvent(1, "acp", { sessionId: "provider", update: { sessionUpdate: "available_commands_update", availableCommands: [
    { name: "compact", description: "Compact context" }, { name: "$review", description: "Review changes" },
  ] } }))
  receive(agentEvent(2, "acp", { sessionId: "provider", update: { sessionUpdate: "config_option_update", configOptions: [
    { id: "model", name: "Model", type: "select", category: "model", currentValue: "new-model", options: [{ value: "new-model", name: "New model" }] },
  ] } }))
  response.resolve(stale)
  await reading
  expect(store.configurations["30"]?.models?.currentValue).toBe("new-model")
  expect(store.configurations["30"]?.commands?.map(command => command.name)).toEqual(["compact"])
  expect(store.configurations["30"]?.skills?.[0]?.invocation).toBe("$review")
  receive(agentEvent(3, "run", { sessionId: "30", generation: 2, state: "starting", startedAt: "now" }))
  expect(store.configurations["30"]?.commands).toEqual([])
  expect(store.configurations["30"]?.skills).toEqual([])
  receive(agentEvent(4, "acp", { sessionId: "provider-2", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "new", description: "New command" }] } }))
  expect(store.configurations["30"]?.commands?.map(command => command.name)).toEqual(["new"])
})

test.each(["read", "configure"] as const)("%s keeps newly discovered commands when only model configuration changes during the request", async operation => {
  const store = useAgentSessionsStore(); await store.open("30")
  const discovered = { provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null,
    commands: [{ name: "compact", description: "Compact context" }],
    skills: [{ id: "$review", name: "review", description: "Review changes", invocation: "$review" }] }
  const response = deferred<typeof discovered>()
  mock.call.mockReturnValueOnce(response.promise)
  const reading = operation === "read" ? store.sessionConfiguration("30", true) : store.configureSession("30", { model: "new-model" })
  await flushPromises()
  receive(agentEvent(1, "acp", { sessionId: "provider", update: { sessionUpdate: "config_option_update", configOptions: [
    { id: "model", name: "Model", type: "select", category: "model", currentValue: "new-model", options: [{ value: "new-model", name: "New model" }] },
  ] } }))
  response.resolve(discovered)
  await reading
  expect(store.configurations["30"]?.models?.currentValue).toBe("new-model")
  expect(store.configurations["30"]?.commands).toEqual(discovered.commands)
  expect(store.configurations["30"]?.skills).toEqual(discovered.skills)
})

test("provider metadata arriving after a command event classifies skills without another RPC", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  receive(agentEvent(1, "acp", { sessionId: "provider", update: { sessionUpdate: "available_commands_update", availableCommands: [
    { name: "compact", description: "Compact context" }, { name: "$review", description: "Review changes" },
  ] } }))
  useProvidersStore().providers = [{ id: "codex", name: "Codex", template: "codex", icon: "codex" }]
  await flushPromises()
  expect(store.configurations["30"]?.commands?.map(command => command.name)).toEqual(["compact"])
  expect(store.configurations["30"]?.skills?.[0]?.invocation).toBe("$review")
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/configuration")).toBe(false)
})

test.each(["new run", "configuration response"] as const)("late provider metadata does not revive commands superseded by a %s", async replacement => {
  const store = useAgentSessionsStore(); await store.open("30")
  receive(agentEvent(1, "acp", { sessionId: "provider", update: { sessionUpdate: "available_commands_update", availableCommands: [
    { name: "$old", description: "Old skill" },
  ] } }))
  if (replacement === "new run") receive(agentEvent(2, "run", { sessionId: "30", generation: 2, state: "starting", startedAt: "now" }))
  else {
    mock.call.mockResolvedValueOnce({ provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null, commands: [], skills: [] })
    await store.sessionConfiguration("30", true)
  }
  useProvidersStore().providers = [{ id: "codex", name: "Codex", template: "codex", icon: "codex" }]
  await flushPromises()
  expect(store.configurations["30"]?.commands).toEqual([])
  expect(store.configurations["30"]?.skills).toEqual([])
})

test("reference reads use transient RPCs and leave drafts and operation receipts untouched", async () => {
  const store = useAgentSessionsStore()
  store.drafts["workspace:20"] = "Read @app"
  const reference = { kind: "file" as const, originId: "origin", workspaceId: "20", directoryIndex: 0, sourceDirectory: "/source", relativePath: "app.ts" }
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === "_deskfleet/composer/references") return { items: [{ reference, name: "app.ts", description: "/source" }], truncated: false }
    if (method === "_deskfleet/composer/resolve") return [{ type: "resource_link", uri: "file:///worktree/app.ts", name: "app.ts" }]
    return normal(method, params)
  })
  expect((await store.composerReferences({ workspaceId: "20", kind: "file", query: "app" })).items[0]?.reference).toEqual(reference)
  expect(await store.resolveComposerReferences("30", [reference])).toEqual([{ type: "resource_link", uri: "file:///worktree/app.ts", name: "app.ts" }])
  expect(store.operations).toEqual({})
  expect(store.drafts["workspace:20"]).toBe("Read @app")
})

test("failed submission retains selected identities and acknowledgment preserves a newer draft", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const reference = { kind: "session" as const, originId: "origin", workspaceId: "20", sessionId: "29" }
  const mention = { id: "mention", start: 5, end: 14, token: "@previous", reference }
  store.drafts["30"] = "Read @previous"
  store.draftMentions["30"] = [mention]
  store.draftAttachments["30"] = [{ id: "old", kind: "pasted_text", text: "old", lines: 1 }]
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  await expect(store.submit("30", "Read @previous", "backlog")).rejects.toThrow("Lost response")
  expect(tracked("input_submitted")).toEqual([{ outcome: "attempt", delivery: "backlog" }, { outcome: "failure", delivery: "backlog" }])
  expect(store.draftMentions["30"]).toEqual([mention])
  const operation = Object.values(store.operations)[0]!
  store.drafts["30"] = "Read @previous again"
  store.draftAttachments["30"].push({ id: "new", kind: "pasted_text", text: "new", lines: 1 })
  receive(agentEvent(1, "command", { id: "50", operationId: operation.operationId, actor, sessionId: "30", method: operation.method, params: operation.params, isCanonical: true, status: "completed", receivedAt: "now" }))
  expect(store.drafts["30"]).toBe("Read @previous again")
  expect(store.draftMentions["30"]).toEqual([mention])
  expect(store.draftAttachments["30"]?.map(item => item.id)).toEqual(["new"])
  expect(tracked("input_submitted")).toEqual([{ outcome: "attempt", delivery: "backlog" }, { outcome: "failure", delivery: "backlog" }])
})

test("an acknowledgment preserves a new reference with the same visible text", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const reference = { kind: "session" as const, originId: "origin", workspaceId: "20", sessionId: "29" }
  const mention = { id: "first", start: 5, end: 14, token: "@previous", reference }
  store.drafts["30"] = "Read @previous"
  store.draftMentions["30"] = [mention]
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  await expect(store.submit("30", "Read @previous", "backlog")).rejects.toThrow("Lost response")
  const operation = Object.values(store.operations)[0]!
  const replacement = { ...mention, id: "replacement", reference: { ...reference, sessionId: "28" } }
  store.draftMentions["30"] = [replacement]
  receive(agentEvent(1, "command", { id: "50", operationId: operation.operationId, actor, sessionId: "30", method: operation.method, params: operation.params, isCanonical: true, status: "completed", receivedAt: "now" }))
  expect(store.drafts["30"]).toBe("Read @previous")
  expect(store.draftMentions["30"]).toEqual([replacement])
})

test("submission retains the draft snapshot captured before asynchronous reference resolution", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const reference = { kind: "session" as const, originId: "origin", workspaceId: "20", sessionId: "29" }
  const submitted = [{ id: "first", start: 5, end: 14, token: "@previous", reference }]
  const replacement = { ...submitted[0]!, id: "replacement", reference: { ...reference, sessionId: "28" } }
  store.drafts["30"] = "Read @previous"
  store.draftMentions["30"] = [replacement]
  store.draftAttachments["30"] = [{ id: "old", kind: "pasted_text", text: "old", lines: 1 }, { id: "new", kind: "pasted_text", text: "new", lines: 1 }]
  await store.submit("30", [{ type: "text", text: "Read @previous" }], "backlog", undefined, "Read @previous", { mentions: submitted, attachmentIds: ["old"] })
  expect(store.drafts["30"]).toBe("Read @previous")
  expect(store.draftMentions["30"]).toEqual([replacement])
  expect(store.draftAttachments["30"]?.map(item => item.id)).toEqual(["new"])
  await store.submit("30", [{ type: "text", text: "Read @previous" }], "backlog", undefined, "Read @previous", { mentions: [replacement], attachmentIds: ["new"] })
  expect(store.drafts["30"]).toBe("")
  expect(store.draftMentions["30"]).toEqual([])
  expect(store.draftAttachments["30"]).toEqual([])
})

test("fork retries preserve the original context and operation ID while installing a separate Session", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  store.drafts["30"] = "Keep the source draft"
  const forked = agentSnapshot(); forked.session.id = "31"; forked.session.context = "directory"
  mock.call.mockRejectedValueOnce(new Error("Lost fork response"))
  await expect(store.fork("30", "directory")).rejects.toThrow("Lost fork response")
  expect(sessionActions().filter(event => event.outcome === "success")).toEqual([])
  const original = mock.call.mock.calls.at(-1)!
  expect(original).toEqual(["_deskfleet/session/fork", { sessionId: "30", context: "directory", operationId: expect.any(String) }])
  mock.call.mockResolvedValueOnce(null).mockResolvedValueOnce(forked)
  await expect(store.fork("30", "worktree")).resolves.toEqual(forked)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/fork")).toEqual([original, original])
  expect(store.views["31"]?.snapshot).toEqual(forked)
  expect(store.views["30"]?.snapshot?.session.id).toBe("30")
  expect(store.drafts["30"]).toBe("Keep the source draft")
  expect(store.operations).toEqual({})
  expect(tracked("session_action")).toEqual([
    { action: "fork", outcome: "attempt", context: "directory", scope: "workspace" },
    { action: "fork", outcome: "failure", context: "directory", scope: "workspace" },
    { action: "fork", outcome: "attempt", context: "worktree", scope: "workspace" },
    { action: "fork", outcome: "success", context: "directory", scope: "workspace" },
  ])
})

test.each([false, true])("a completed fork event survives a lost response without creating another Session (event first: %s)", async eventFirst => {
  const store = useAgentSessionsStore(); await store.open("30")
  const response = deferred<ReturnType<typeof agentSnapshot>>()
  const forked = agentSnapshot(); forked.session.id = "31"
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: { sessionId?: string }) => method === "_deskfleet/session/subscribe" && params.sessionId === "31" ? forked : normal(method, params))
  mock.call.mockReturnValueOnce(response.promise)
  const forking = store.fork("30", "worktree")
  await flushPromises()
  const operation = Object.values(store.operations)[0]!
  const complete = () => receive(agentEvent(1, "command", {
    id: "50", operationId: operation.operationId, actor, sessionId: "30", method: operation.method,
    params: operation.params, isCanonical: true, status: "completed", result: { kind: "session_snapshot", sessionId: "31" }, receivedAt: "now",
  }))
  if (eventFirst) complete()
  response.reject(new Error("Lost fork response"))
  if (eventFirst) await expect(forking).resolves.toEqual(forked)
  else {
    await expect(forking).rejects.toThrow("Lost fork response")
    complete()
    await expect(store.checkOperation(operation.operationId)).resolves.toEqual(forked)
  }
  expect(store.views["31"]?.snapshot).toEqual(forked)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/fork")).toHaveLength(1)
  expect(store.operations).toEqual({})
})

test("a completed fork receipt survives a failed snapshot read and recovers the same target", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Lost fork response"))
  await expect(store.fork("30", "directory")).rejects.toThrow("Lost fork response")
  const operation = Object.values(store.operations)[0]!
  mock.call.mockResolvedValueOnce({ id: "50", operationId: operation.operationId, actor, sessionId: "31",
    method: operation.method, params: operation.params, isCanonical: true, status: "completed",
    result: { kind: "session_snapshot", sessionId: "31" }, receivedAt: "now" } satisfies AgentCommand)
    .mockRejectedValueOnce(new Error("Snapshot temporarily unavailable"))
  await expect(store.checkOperation(operation.operationId)).rejects.toThrow("Snapshot temporarily unavailable")
  expect(store.operations[operation.operationId]?.result).toEqual({ kind: "session_snapshot", sessionId: "31" })
  const forked = agentSnapshot(); forked.session.id = "31"
  mock.call.mockResolvedValueOnce(forked)
  await expect(store.checkOperation(operation.operationId)).resolves.toEqual(forked)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/fork")).toHaveLength(1)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/command/get")).toHaveLength(1)
  expect(mock.call.mock.calls.filter(([method, params]) => method === "_deskfleet/session/subscribe" && params.sessionId === "31")).toHaveLength(2)
  expect(store.operations).toEqual({})
})

test.each([false, true])("a completed create event survives a lost response without creating another Session (event first: %s)", async eventFirst => {
  const store = useAgentSessionsStore(); await store.open("30")
  const response = deferred<ReturnType<typeof agentSnapshot>>()
  const created = agentSnapshot()
  created.session = { ...created.session, id: "31", workspaceId: "20", context: "directory" }
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: { sessionId?: string }) => method === "_deskfleet/session/subscribe" && params.sessionId === "31" ? created : normal(method, params))
  mock.call.mockReturnValueOnce(response.promise)
  const creating = store.create("20", "First attempt", "directory", "codex")
  await flushPromises()
  const operation = Object.values(store.operations)[0]!
  const complete = () => receive(agentEvent(1, "command", {
    id: "50", operationId: operation.operationId, actor, sessionId: "31", method: operation.method,
    params: operation.params, isCanonical: true, status: "completed", result: { kind: "session_snapshot", sessionId: "31" }, receivedAt: "now",
  }))
  if (eventFirst) complete()
  response.reject(new Error("Lost create response"))
  if (eventFirst) await expect(creating).resolves.toEqual(created)
  else {
    await expect(creating).rejects.toThrow("Lost create response")
    complete()
    await expect(store.create("20", "Retry title ignored", "directory", "codex")).resolves.toEqual(created)
  }
  expect(store.views["31"]?.snapshot).toEqual(created)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/create")).toHaveLength(1)
  expect(mock.call.mock.calls.filter(([method, params]) => method === "_deskfleet/session/subscribe" && params.sessionId === "31").length).toBeGreaterThan(0)
  expect(sessionActions().filter(event => event.outcome === "success")).toEqual([{ action: "create", outcome: "success", context: "directory", scope: "workspace", provider: "codex" }])
  expect(store.operations).toEqual({})
})

const revisions = [{ path: "/repo", revision: "a".repeat(40) }, { path: "/other", revision: "b".repeat(40) }]
test.each([
  ["provider", {}, { provider: "other" }],
  ["context", {}, { context: "worktree" }],
  ["machine cwd", { workspaceId: undefined, cwd: "/first" }, { cwd: "/second" }],
  ["workspace cwd", { cwd: "/first" }, { cwd: "/second" }],
  ["branch", { context: "worktree", baseBranch: "main" }, { baseBranch: "feature" }],
  ["revisions", { context: "worktree", baseRevisions: revisions }, { baseRevisions: revisions.toReversed() }],
  ["model", {}, { model: "other" }],
  ["mode", {}, { mode: "plan" }],
  ["effort", {}, { reasoningEffort: "high" }],
  ["configuration", {}, { configValues: { review: true } }],
  ["approval", {}, { yolo: true }],
  ["startup", {}, { deferStartup: true }],
] as const)("a changed %s cannot consume the previous create receipt", async (_, initial, change) => {
  const store = useAgentSessionsStore(); await store.open("30")
  type Target = Omit<AgentMethods["_deskfleet/session/create"]["params"], "operationId">
  const create = ({ workspaceId, context, provider, baseBranch, baseRevisions, yolo, cwd, deferStartup, ...config }: Target) => {
    store.draftConfiguration = { provider, ...config }
    return store.create(workspaceId, "Draft", context, provider, baseBranch, baseRevisions, yolo, { cwd, deferStartup })
  }
  const target: Target = { workspaceId: "20", provider: "codex", context: "directory", ...initial }
  mock.call.mockRejectedValueOnce(new Error("Lost create response"))
  await expect(create(target)).rejects.toThrow("Lost create response")
  const op = Object.values(store.operations)[0]!
  receive(agentEvent(1, "command", {
    id: "50", operationId: op.operationId, actor, sessionId: "31", method: op.method, params: op.params,
    isCanonical: true, status: "completed", result: { kind: "session_snapshot", sessionId: "31" }, receivedAt: "now",
  }))
  expect(op.result).toEqual({ kind: "session_snapshot", sessionId: "31" })
  const created = agentSnapshot(); created.session.id = "32"
  mock.call.mockResolvedValueOnce(created)
  await expect(create({ ...target, ...change })).resolves.toEqual(created)
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/create", expect.objectContaining({
    ...change, operationId: expect.not.stringMatching(op.operationId),
  }))
  expect(store.operations).toEqual({})
})

test("machine and Super Agent drafts keep separate retries when both have no workspace", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const create = (superAgent: boolean) => store.create(undefined, "Draft", "directory", "codex", undefined, undefined, false, {
    deferStartup: true, superAgent, cwd: "/repo",
  })
  mock.call.mockRejectedValueOnce(new Error("Disconnected")).mockRejectedValueOnce(new Error("Disconnected"))
  await expect(create(false)).rejects.toThrow("Disconnected")
  await expect(create(true)).rejects.toThrow("Disconnected")
  const operations = Object.values(store.operations)
  expect(operations).toHaveLength(2)
  for (const operation of operations.toReversed()) {
    const created = agentSnapshot()
    created.session.id = operation.params.superAgent ? "31" : "32"
    mock.call.mockResolvedValueOnce(null).mockResolvedValueOnce(created)
    await expect(create(!!operation.params.superAgent)).resolves.toEqual(created)
    expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/create", operation.params)
  }
  expect(store.operations).toEqual({})
})

test("a create retry can finish after the original RPC has removed its operation", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  const created = agentSnapshot()
  created.session.id = "31"
  const response = deferred<typeof created>()
  const lookup = deferred<AgentCommand | null>()
  mock.call.mockReturnValueOnce(response.promise).mockReturnValueOnce(lookup.promise).mockResolvedValueOnce(created)
  const first = store.create("20", "First", "directory", "codex")
  const retry = store.create("20", "First", "directory", "codex")
  await flushPromises()
  const op = Object.values(store.operations)[0]!
  receive(agentEvent(1, "command", {
    id: "50", operationId: op.operationId, actor, sessionId: "31", method: op.method, params: op.params,
    isCanonical: true, status: "completed", result: { kind: "session_snapshot", sessionId: "31" }, receivedAt: "now",
  }))
  response.resolve(created)
  await first
  lookup.resolve(null)
  await expect(retry).resolves.toEqual(created)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/create")).toHaveLength(1)
})

test("a completed create receipt resolves its session snapshot without creating another Session", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Lost create response"))
  await expect(store.create("20", "First attempt", "directory", "codex")).rejects.toThrow("Lost create response")
  const operation = Object.values(store.operations)[0]!
  const created = agentSnapshot()
  created.session = { ...created.session, id: "31", workspaceId: "20", context: "directory" }
  mock.call.mockResolvedValueOnce({ id: "50", operationId: operation.operationId, actor, sessionId: "31",
    method: operation.method, params: operation.params, isCanonical: true, status: "completed",
    result: { kind: "session_snapshot", sessionId: "31" }, receivedAt: "now" } satisfies AgentCommand)
    .mockResolvedValueOnce(created)
  await expect(store.create("20", "Retry title ignored", "directory", "codex")).resolves.toEqual(created)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/create")).toHaveLength(1)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/command/get")).toHaveLength(1)
  expect(mock.call.mock.calls.filter(([method, params]) => method === "_deskfleet/session/subscribe" && params.sessionId === "31")).toHaveLength(1)
  expect(store.views["31"]?.snapshot).toEqual(created)
  expect(sessionActions().filter(event => event.outcome === "success")).toEqual([{ action: "create", outcome: "success", context: "directory", scope: "workspace", provider: "codex" }])
  expect(store.operations).toEqual({})
})

test("a live peer continues prompts during signaling loss and only disconnected views use central history", async () => {
  const previous = platformClient.agent.history
  const history = { available: () => false, list: vi.fn(async () => [agentSnapshot().session]), snapshot: vi.fn(async () => agentSnapshot()), events: vi.fn(async () => []) }
  platformClient.agent.history = history
  try {
    const store = useAgentSessionsStore()
    mock.state("connected")
    await store.submit("30", "Peer stays live", "backlog")
    expect(mock.call).toHaveBeenCalledWith("_deskfleet/input/submit", expect.objectContaining({ sessionId: "30" }))
    expect(history.snapshot).not.toHaveBeenCalled()
    mock.state("error")
    await store.open("30")
    expect(history.snapshot).toHaveBeenCalledWith("30")
    await expect(store.submit("30", "No peer", "backlog")).rejects.toThrow("offline")
  } finally { platformClient.agent.history = previous }
})

test("appends live events without replacing history and updates rendered transcript consumers", async () => {
  vi.useFakeTimers()
  const store = useAgentSessionsStore(); await store.open("30")
  const chunk = (seq: number, text: string) => agentEvent(seq, "acp", {
    sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  })
  const history = store.views["30"]!.events
  const rendered = mount(defineComponent({
    setup() {
      const entries = computed(() => projectConversation(store.views["30"]!.events, store.views["30"]!.snapshot!))
      return () => h("div", entries.value.flatMap(entry => entry.kind === "message" ? entry.content.flatMap(block => block.type === "text" ? [block.text] : []) : []).join(""))
    },
  }))
  try {
    receive(chunk(1, "First "))
    receive(chunk(2, "second "))
    receive(chunk(2, "duplicate "))
    await vi.advanceTimersByTimeAsync(33)
    expect(store.views["30"]!.events).toBe(history)
    expect(history.map(event => event.seq)).toEqual(["1", "2"])
    expect(rendered.text()).toBe("First second")

    receive(chunk(4, "fourth"))
    expect(store.views["30"]!.events).toBe(history)
    expect(store.views["30"]!.historySeq).toBe("2")
    receive(chunk(3, "third "))
    await vi.advanceTimersByTimeAsync(33)
    expect(store.views["30"]!.events.map(event => event.seq)).toEqual(["1", "2", "3", "4"])
    expect(store.views["30"]!.historySeq).toBe("4")
    expect(store.views["30"]!.snapshotSeq).toBe("4")
    expect(rendered.text()).toBe("First second third fourth")
  } finally { rendered.unmount() }
})

const textChunk = (seq: number, text: string) => agentEvent(seq, "acp", {
  sessionId: "provider-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
})

test("streaming cursors preserve metadata consumers and session events remain immutable", async () => {
  vi.useFakeTimers()
  const store = useAgentSessionsStore()
  await store.open("30")
  const metadata = store.sessions["30"]!
  const summaries = computed(() => Object.values(store.sessions).map(session => ({ title: session.title, workspaceId: session.workspaceId })))
  const before = summaries.value
  receive(textChunk(1, "streaming"))
  await vi.advanceTimersByTimeAsync(33)
  expect(store.sessions["30"]).toBe(metadata)
  expect(metadata.lastEventSeq).toBe("1")
  expect(summaries.value).toBe(before)

  const record = { ...agentSnapshot().session, title: "Renamed", lastEventSeq: "2", lastReadSeq: "1" }
  delete record.workspaceId
  delete record.capabilities
  const event = agentEvent(2, "session", record)
  const original = JSON.stringify(event)
  receive(event)
  expect(store.sessions["30"]).toBe(metadata)
  expect(summaries.value).toEqual([{ title: "Renamed", workspaceId: undefined }])
  expect(metadata).not.toHaveProperty("capabilities")
  expect(metadata.lastReadSeq).toBe("1")
  receive(textChunk(3, "more"))
  await vi.advanceTimersByTimeAsync(33)
  expect(metadata.lastEventSeq).toBe("3")
  expect(JSON.stringify(event)).toBe(original)
})

function preview(streamId: string, baseSeq: string, offset: number, texts: string[]): AgentPreview {
  return { sessionId: "30", streamId, baseSeq, offset, events: texts.map(text => {
    const { seq: _seq, ...draft } = textChunk(0, text)
    return draft
  }) }
}
const receivePreview = (value: AgentPreview) => mock.notification({ method: "_deskfleet/session/preview", params: value })
const transcriptText = (store: ReturnType<typeof useAgentSessionsStore>) => projectConversation(store.views["30"]!.events, store.views["30"]!.snapshot!)
  .flatMap(entry => entry.kind === "message" ? entry.content.flatMap(block => block.type === "text" ? [block.text] : []) : []).join("")

test("coalesces preview display without advancing durable cursors or requesting uncommitted history", async () => {
  vi.useFakeTimers()
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockClear()
  for (let offset = 0; offset < 1000; offset++) receivePreview(preview("stream", "0", offset, ["x"]))
  expect(store.views["30"]!.events).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(33)
  expect(transcriptText(store)).toBe("x".repeat(1000))
  expect(store.views["30"]!.events).toHaveLength(1000)
  expect(isReactive(store.views["30"]!.events[0])).toBe(false)
  expect(store.views["30"]!).toMatchObject({ historySeq: "0", snapshotSeq: "0", snapshot: { session: { lastEventSeq: "0" } } })
  expect(mock.call).not.toHaveBeenCalled()
  receivePreview(preview("stream", "0", 0, ["x", "x"]))
  await vi.advanceTimersByTimeAsync(33)
  expect(store.views["30"]!.events).toHaveLength(1000)
})

test("committed chunks replace previews once and control events flush pending display immediately", async () => {
  vi.useFakeTimers()
  const store = useAgentSessionsStore(); await store.open("30")
  receivePreview(preview("stream", "0", 0, ["Hello ", "world"]))
  await vi.advanceTimersByTimeAsync(33)
  const displayed = store.views["30"]!.events
  const first = displayed[0]
  receive(textChunk(1, "Hello "))
  await vi.advanceTimersByTimeAsync(33)
  expect(transcriptText(store)).toBe("Hello world")
  expect(store.views["30"]!.events.map(event => event.seq)).toEqual(["1", "2"])
  expect(store.views["30"]!.historySeq).toBe("1")
  expect(store.views["30"]!.events).toBe(displayed)
  expect(displayed[0]).toBe(first)
  receive(textChunk(2, "world"))
  receive(agentEvent(3, "permission", agentPermission()))
  expect(transcriptText(store)).toBe("Hello world")
  expect(store.views["30"]!.events.map(event => event.seq)).toEqual(["1", "2", "3"])
  expect(store.views["30"]!.historySeq).toBe("3")
  expect(store.views["30"]!.snapshot?.permissions).toHaveLength(1)
  expect(store.views["30"]!.events).toBe(displayed)
  await vi.advanceTimersByTimeAsync(33)
  expect(store.views["30"]!.events).toHaveLength(3)
})

test("disconnect drops only volatile text and reconnect can reuse its uncommitted sequence", async () => {
  vi.useFakeTimers()
  const store = useAgentSessionsStore(); await store.open("30")
  receive(textChunk(1, "Saved "))
  receivePreview(preview("before-crash", "1", 0, ["lost"] ))
  await vi.advanceTimersByTimeAsync(33)
  expect(transcriptText(store)).toBe("Saved lost")
  mock.state("error", "Disconnected")
  expect(transcriptText(store)).toBe("Saved ")
  expect(store.views["30"]!.historySeq).toBe("1")
  receivePreview(preview("after-restart", "1", 0, ["replacement"]))
  await vi.advanceTimersByTimeAsync(33)
  expect(transcriptText(store)).toBe("Saved replacement")
  receive(textChunk(2, "replacement"))
  await vi.advanceTimersByTimeAsync(33)
  expect(transcriptText(store)).toBe("Saved replacement")
  expect(store.views["30"]!.historySeq).toBe("2")
})

test("closing with a buffered history gap does not reconnect or leave a display timer running", async () => {
  vi.useFakeTimers()
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockClear()
  receive(textChunk(2, "Committed after a gap"))
  receivePreview(preview("stream", "2", 0, ["volatile"]))
  store.closeTransport()
  await vi.advanceTimersByTimeAsync(100)
  expect(mock.call).not.toHaveBeenCalled()
  expect(mock.close).toHaveBeenCalledOnce()
  expect(store.views["30"]!.events.map(event => event.seq)).toEqual(["2"])
  expect(store.views["30"]!.historySeq).toBe("0")
})

test("history loading finishes at the durable watermark while a preview tail is visible", async () => {
  vi.useFakeTimers()
  const snapshot = agentSnapshot(); snapshot.session.lastEventSeq = "1"
  const history = deferred<AgentEvent[]>()
  mock.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return {}
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/session/history") return history.promise
  })
  const store = useAgentSessionsStore()
  const opening = store.open("30")
  await flushPromises()
  receivePreview(preview("stream", "1", 0, ["live"]))
  await vi.advanceTimersByTimeAsync(33)
  history.resolve([textChunk(1, "Saved ")])
  await opening
  expect(transcriptText(store)).toBe("Saved live")
  expect(store.views["30"]!).toMatchObject({ loading: false, error: null, historySeq: "1", snapshotSeq: "1" })
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/history")).toHaveLength(1)
})

test("merges snapshot, history pages and concurrent live events once without regressing snapshot state", async () => {
  const snapshot = agentSnapshot(); snapshot.session.lastEventSeq = "3"; snapshot.inputs = [agentInput({ state: "delivered" })]
  const history = deferred<AgentEvent[]>()
  const finalPage = deferred<AgentEvent[]>()
  mock.call.mockImplementation(async (method: string, params: { afterSeq?: string }) => {
    if (method === "initialize") return {}
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/session/history" && params.afterSeq === "0") return history.promise
    if (method === "_deskfleet/session/history") return finalPage.promise
  })
  const store = useAgentSessionsStore()
  const opening = store.open("30"); await flushPromises()
  const permission = agentPermission()
  receive(agentEvent(4, "permission", permission))
  receive(agentEvent(4, "permission", permission))
  history.resolve([agentEvent(1, "session", { ...snapshot.session, title: "Old title", lastEventSeq: "1" }), agentEvent(2, "input", agentInput())])
  await flushPromises()
  expect(store.views["30"]!.events.some(event => event.seq === "1" || event.seq === "2")).toBe(false)
  finalPage.resolve([agentEvent(3, "input", snapshot.inputs[0]!)])
  await opening
  expect(store.views["30"]!.events.map(event => event.seq)).toEqual(["1", "2", "3", "4"])
  expect(store.views["30"]!.snapshot?.inputs[0]?.state).toBe("delivered")
  expect(store.views["30"]!.snapshot?.session.title).toBe("Fix tests")
  expect(store.views["30"]!.snapshot?.permissions).toEqual([permission])
  expect(store.views["30"]!.historySeq).toBe("4")
  mock.notification({ method: "session/update", params: { sessionId: "30", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mirror" } } } })
  expect(store.views["30"]!.events).toHaveLength(4)
})

test("a failed history page keeps the loaded prefix and retries from its durable cursor", async () => {
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2"
  const first = textChunk(1, "Saved ")
  const second = textChunk(2, "response")
  const remaining = vi.fn<() => Promise<AgentEvent[]>>()
    .mockRejectedValueOnce(new Error("History request failed"))
    .mockResolvedValueOnce([second])
  mock.call.mockImplementation(async (method: string, { afterSeq }: { afterSeq?: string }) => {
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/session/history") return afterSeq === "0" ? [first] : remaining()
    return null
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  expect(store.views["30"]).toMatchObject({ events: [first], historySeq: "1", error: "History request failed" })

  mock.call.mockClear()
  await store.open("30")
  const requested = mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/history")
  expect(requested.map(([, params]) => params.afterSeq)).toEqual(["1"])
  expect(store.views["30"]).toMatchObject({ events: [first, second], historySeq: "2", error: null })
})

test("another viewer's permission decision resolves the original callback and no view teardown stops execution", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  receive(agentEvent(1, "permission", agentPermission()))
  const response = mock.request({ id: "request-1", method: "session/request_permission", params: { sessionId: "30", _meta: { deskfleet: { permissionId: "60" } } } })
  receive(agentEvent(2, "permission", agentPermission({ state: "resolved", optionId: "deny", actor: { ...actor, userId: "Grace" } })))
  await expect(response).resolves.toEqual({ outcome: { outcome: "cancelled" } })
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/permission/respond")).toBe(false)
  store.$dispose()
  expect(mock.close).toHaveBeenCalledOnce()
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/stop")).toBe(false)
})

test("a question decision from another viewer closes the form and clears transient answers", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  receive(agentEvent(1, "elicitation", agentElicitation()))
  store.elicitationDrafts["80"] = { target: "staging", secret: "private" }
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  await expect(store.respondToElicitation("30", "80", { action: "accept", content: { target: "staging", secret: "private" } })).rejects.toThrow("Lost response")
  expect(Object.values(store.operations)).toHaveLength(1)
  const resolved = agentElicitation({ state: "resolved", response: { action: "decline" }, actor: { ...actor, userId: "Grace" } })
  receive(agentEvent(2, "elicitation", resolved))
  expect(store.views["30"]!.snapshot?.elicitations).toEqual([resolved])
  expect(store.elicitationDrafts).toEqual({})
  expect(store.operations).toEqual({})
  await store.respondToElicitation("30", "80", { action: "accept", content: { target: "production" } })
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/elicitation/respond")).toHaveLength(1)
})

test("a project can answer a Worker it never opened using the original journal commands", async () => {
  const store = useAgentSessionsStore()
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === "_deskfleet/permission/respond") return agentPermission({ state: "resolved", optionId: "deny" })
    if (method === "_deskfleet/elicitation/respond") return agentElicitation({ state: "resolved", response: { action: "accept" } })
    return normal(method, params)
  })
  await store.respond("30", "60", "deny")
  store.elicitationDrafts["80"] = { target: "staging" }
  await store.respondToElicitation("30", "80", { action: "accept", content: { target: "staging" } })
  for (const [method, params] of mock.call.mock.calls.filter(([name]) => name.endsWith("/respond"))) {
    expect(params).toMatchObject({ sessionId: "30", operationId: expect.any(String), ...(method.includes("/permission/")
      ? { permissionId: "60", optionId: "deny" } : { elicitationId: "80", response: { action: "accept", content: { target: "staging" } } }) })
  }
  expect(mock.call.mock.calls.filter(([name]) => name.endsWith("/respond"))).toHaveLength(2)
  expect(mock.call.mock.calls.some(([name]) => name === "_deskfleet/session/subscribe" || name === "_deskfleet/session/history")).toBe(false)
  expect(store.elicitationDrafts).toEqual({})
  expect(store.views["30"]).toBeUndefined()
})

test("a URL completion event outranks an earlier elicitation acceptance response", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const question = agentElicitation({ request: { sessionId: "provider-session", mode: "url", elicitationId: "login", url: "https://example.com/authorize", message: "Connect your account" } })
  receive(agentEvent(1, "elicitation", question))
  const response = deferred<ReturnType<typeof agentElicitation>>()
  mock.call.mockReturnValueOnce(response.promise)
  const responding = store.respondToElicitation("30", "80", { action: "accept" })
  await flushPromises()
  const accepted = { ...question, state: "resolved" as const, response: { action: "accept" as const } }
  receive(agentEvent(2, "elicitation", { ...accepted, completedAt: "later" }))
  response.resolve(accepted)
  await responding
  expect(store.views["30"]?.snapshot?.elicitations[0]?.completedAt).toBe("later")
})

test("lost question replies block a second answer and retry the original command identity", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  receive(agentEvent(1, "elicitation", agentElicitation()))
  store.elicitationDrafts["80"] = { target: "staging" }
  const normal = mock.call.getMockImplementation()!
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  await expect(store.respondToElicitation("30", "80", { action: "accept", content: { target: "staging" } })).rejects.toThrow()
  const original = mock.call.mock.calls.at(-1)!
  const operation = Object.values(store.operations)[0]!
  await store.respondToElicitation("30", "80", { action: "cancel" })
  expect(mock.call.mock.calls.at(-1)).toEqual(original)
  const resolved = agentElicitation({ state: "resolved", response: { action: "accept", content: { target: "staging" } } })
  const snapshot = agentSnapshot(); snapshot.elicitations = [resolved]; snapshot.session.lastEventSeq = "2"
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === "_deskfleet/elicitation/respond") return resolved
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/session/history") return [agentEvent(2, "elicitation", resolved)]
    return normal(method, params)
  })
  mock.state("connected")
  await store.checkOperation(operation.operationId)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/elicitation/respond")).toEqual([original, original])
  expect(store.views["30"]!.snapshot?.elicitations).toEqual([resolved])
  expect(store.elicitationDrafts).toEqual({})
  expect(store.operations).toEqual({})
})

test("a lost submission response preserves its operation ID and clears only the submitted draft on reconciliation", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === "_deskfleet/input/submit") throw new Error("Connection lost")
    return normal(method, params)
  })
  store.drafts["30"] = "First"
  await expect(store.submit("30", "First", "backlog")).rejects.toThrow("Connection lost")
  const operation = Object.values(store.operations)[0]!
  store.drafts["30"] = "Second draft"
  const command: AgentCommand = { id: "50", operationId: operation.operationId, actor, sessionId: "30", method: operation.method, params: operation.params, isCanonical: true, status: "completed", result: { operationId: operation.operationId, commandId: "50", sessionId: "30", inputId: "40" }, receivedAt: "now" }
  mock.call.mockImplementation(async (method: string, params: unknown) => method === "_deskfleet/command/get" ? command : normal(method, params))
  mock.state("error")
  await store.open("30")
  expect(store.operations).toEqual({})
  expect(store.drafts["30"]).toBe("Second draft")
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
})

test.each(["succeeds", "fails"])("a failed background receipt lookup leaves the first input pending until submission %s", async outcome => {
  const previous = platformClient.agent.control
  const control = vi.fn(() => undefined)
  platformClient.agent.control = control
  onTestFinished(() => { platformClient.agent.control = previous })
  const store = useAgentSessionsStore()
  const snapshot = agentSnapshot()
  snapshot.session.lifecycle = "provisioning"
  const response = Promise.withResolvers<AgentReceipt>()
  const peer = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/input/submit") return response.promise
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/command/get") throw new HttpError(503, "target machine is unavailable", undefined, "machine_offline")
    return peer(method, params)
  })
  mock.state("connected")
  store.drafts["30"] = "First"
  const submission = store.submit("30", "First", "backlog")
  await store.open("30")
  await flushPromises()
  const pending = Object.values(store.operations)[0]!
  expect(control).toHaveBeenCalledWith("_deskfleet/command/get", { operationId: pending.operationId }, "connected")
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/command/get", { operationId: pending.operationId })
  expect(pending.error).toBeUndefined()
  expect(store.drafts["30"]).toBe("First")

  if (outcome === "succeeds") {
    response.resolve({ operationId: pending.operationId, sessionId: "30", commandId: "50" })
    await submission
    expect(store.operations).toEqual({})
    expect(store.drafts["30"]).toBe("")
  } else {
    response.reject(new Error("Agent connection closed"))
    await expect(submission).rejects.toThrow("Agent connection closed")
    await expect(store.checkOperation(pending.operationId)).rejects.toMatchObject({ code: "machine_offline" })
    expect(store.operations[pending.operationId]?.error).toBe("Agent connection closed")
    expect(store.drafts["30"]).toBe("First")
  }
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/input/submit")).toHaveLength(1)
})

test.each(["reopen", "event", "check", "replay"])("a confirmed submission survives a later lost response (%s)", async path => {
  const store = useAgentSessionsStore()
  await store.open("30")
  const response = deferred<never>()
  mock.call.mockReturnValueOnce(response.promise)
  store.drafts["30"] = "First"
  const submission = store.submit("30", "First", "backlog")
  await flushPromises()
  const operation = Object.values(store.operations)[0]!
  const receipt = { operationId: operation.operationId, commandId: "50", sessionId: "30" }
  const completed: AgentCommand = { id: receipt.commandId, operationId: receipt.operationId, actor, sessionId: "30",
    method: operation.method, params: operation.params, isCanonical: true, status: "completed", receivedAt: "now" }
  const full = { ...receipt, inputId: "40" }
  if (path === "reopen") {
    const normal = mock.call.getMockImplementation()!
    mock.call.mockImplementation((method, params) => method === "_deskfleet/command/get" ? { ...completed, result: full } : normal(method, params))
    await store.open("30")
  } else if (path === "event") receive(agentEvent(1, "command", completed))
  else {
    if (path === "replay") mock.call.mockResolvedValueOnce(null).mockResolvedValueOnce(full)
    else mock.call.mockResolvedValueOnce(completed)
    await store.checkOperation(operation.operationId)
  }
  await flushPromises()
  expect(store.operations).toEqual({})
  expect(store.drafts["30"]).toBe("")
  store.drafts["30"] = "Second"
  response.reject(new Error("Lost response"))
  await expect(submission).resolves.toEqual(path === "reopen" || path === "replay" ? full : receipt)
  expect(store.drafts["30"]).toBe("Second")
})

test("explicit check reuses an unknown operation's exact params instead of allocating another input", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  store.drafts["30"] = "First"
  await expect(store.submit("30", "First", "backlog")).rejects.toThrow()
  const original = mock.call.mock.calls.at(-1)!
  const operation = Object.values(store.operations)[0]!
  mock.call.mockResolvedValueOnce(null).mockResolvedValueOnce({ operationId: operation.operationId, commandId: "50", sessionId: "30" })
  await store.checkOperation(operation.operationId)
  expect(mock.call.mock.calls.at(-1)).toEqual(original)
  expect(store.drafts["30"]).toBe("")
  expect(store.operations).toEqual({})
})

test("Git reads initialize the shared connection without creating mutation receipts or altering drafts", async () => {
  const store = useAgentSessionsStore()
  store.drafts["30"] = "Keep my draft"
  const status = { sessionId: "30", repositories: [], directories: [] }
  const request = { sessionId: "30", repositoryId: "checkout", path: "source.ts", kind: "staged" as const }
  const diff = { ...request, patch: "+new\n", binary: false, truncated: false }
  mock.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return {}
    if (method === "_deskfleet/git/status") return status
    if (method === "_deskfleet/git/diff") return diff
  })
  await expect(store.gitStatus("30")).resolves.toEqual(status)
  await expect(store.gitDiff(request)).resolves.toEqual(diff)
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual(["initialize", "_deskfleet/git/status", "_deskfleet/git/diff"])
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/git/status", { sessionId: "30" })
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/git/diff", request)
  mock.call.mockRejectedValueOnce(new Error("Checkout is unavailable"))
  await expect(store.gitStatus("30")).rejects.toThrow("Checkout is unavailable")
  expect(store.operations).toEqual({})
  expect(store.views).toEqual({})
  expect(store.drafts["30"]).toBe("Keep my draft")
})

test("Git subscriptions route transient notifications by token and release independently", async () => {
  const store = useAgentSessionsStore()
  const first = vi.fn()
  const second = vi.fn()
  mock.state("connected")
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: { sessionId: string; subscriptionId: string }) => {
    if (method === "_deskfleet/git/subscribe") mock.notification({ method: "_deskfleet/git/changed", params })
    return normal(method, params)
  })
  const stopFirst = await store.watchGit("30", first)
  const stopSecond = await store.watchGit("30", second)
  const tokens = mock.call.mock.calls.filter(([method]) => method === "_deskfleet/git/subscribe").map(([, params]) => params.subscriptionId)
  expect(tokens[0]).not.toBe(tokens[1])
  expect(first).toHaveBeenCalledOnce()
  expect(second).toHaveBeenCalledOnce()
  mock.notification({ method: "_deskfleet/git/changed", params: { sessionId: "31", subscriptionId: tokens[0] } })
  expect(first).toHaveBeenCalledOnce()
  stopFirst()
  stopFirst()
  mock.notification({ method: "_deskfleet/git/changed", params: { sessionId: "30", subscriptionId: tokens[0] } })
  mock.notification({ method: "_deskfleet/git/changed", params: { sessionId: "30", subscriptionId: tokens[1], error: "Watcher stopped" } })
  expect(first).toHaveBeenCalledOnce()
  expect(second).toHaveBeenLastCalledWith("Watcher stopped")
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/git/unsubscribe")).toEqual([["_deskfleet/git/unsubscribe", { subscriptionId: tokens[0] }]])
  stopSecond()
  expect(store.views).toEqual({})
  expect(store.operations).toEqual({})
})

test("late Git subscription cleanup cannot reconnect or affect a replacement connection", async () => {
  const store = useAgentSessionsStore()
  const subscribing = deferred<null>()
  const listener = vi.fn()
  mock.state("connected")
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => method === "_deskfleet/git/subscribe" ? subscribing.promise : normal(method, params))
  const pending = store.watchGit("30", listener)
  await flushPromises()
  const params = mock.call.mock.calls.find(([method]) => method === "_deskfleet/git/subscribe")![1]
  mock.state("error")
  mock.state("connected")
  subscribing.resolve(null)
  const stop = await pending
  mock.notification({ method: "_deskfleet/git/changed", params })
  stop()
  expect(listener).not.toHaveBeenCalled()
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/git/unsubscribe")).toEqual([])
})

test("manual Git reads can bypass the daemon snapshot cache", async () => {
  const store = useAgentSessionsStore()
  await store.gitStatus("30", true)
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/git/status", { sessionId: "30", force: true })
  await store.gitStatus("30", false, "base")
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/git/status", { sessionId: "30", mode: "base" })
})


test.each([false, true])("the rendered restoring indicator clears without further live events (history: %s)", async hasHistory => {
  const snapshot = agentSnapshot()
  const events = hasHistory ? [agentEvent(1, "input", agentInput({ state: "delivered" }))] : []
  snapshot.session.lastEventSeq = String(events.length)
  const history = deferred<AgentEvent[]>()
  mock.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return {}
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method === "_deskfleet/session/history") return history.promise
  })
  const store = useAgentSessionsStore()
  const status = mount(defineComponent({ setup: () => () => h("p", store.views["30"]?.loading ? "Restoring conversation" : "Ready") }))
  try {
    const opening = store.open("30")
    await flushPromises()
    expect(status.text()).toBe("Restoring conversation")
    history.resolve(events)
    await opening
    await flushPromises()
    expect(status.text()).toBe("Ready")
  } finally { status.unmount() }
})

test("draft choices accompany session creation and live changes use an idempotent session command", async () => {
  const store = useAgentSessionsStore()
  store.draftConfiguration = { provider: "codex", model: "draft-model", reasoningEffort: "high", mode: "agent" }
  const normal = mock.call.getMockImplementation()!
  const live = { provider: { id: "codex", name: "Codex" }, models: { id: "model", currentValue: "live-model", options: [{ id: "live-model", name: "Live model" }] }, reasoningEfforts: null, modes: { id: "mode", currentValue: "agent", options: [{ id: "agent", name: "Auto review" }] } }
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === "_deskfleet/session/create") return agentSnapshot()
    if (method === "_deskfleet/session/configuration" || method === "_deskfleet/session/configure") return live
    return normal(method, params)
  })
  await store.create("20", "Create configured session", "directory", "codex")
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/session/create", expect.objectContaining({ workspaceId: "20", model: "draft-model", reasoningEffort: "high", mode: "agent", operationId: expect.any(String) }))
  await store.sessionConfiguration("30")
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/configuration", { sessionId: "30" })
  expect(store.configurations["30"]).toEqual(live)
  await store.configureSession("30", { model: "live-model" })
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/configure", { sessionId: "30", model: "live-model", operationId: expect.any(String) })
  expect(store.draftConfiguration.model).toBe("draft-model")
  await store.configureSession("30", { mode: "agent" })
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/configure", { sessionId: "30", mode: "agent", operationId: expect.any(String) })
  window.localStorage.removeItem("deskfleet.agent-configuration")
})

test("a confirmed Agent switch sends one audited operation and applies the replacement snapshot", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  store.configurations["30"] = {
    provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null,
    commands: [{ name: "old-command", description: "Old" }], skills: [],
  }
  const switched = agentSnapshot()
  switched.session.provider = "claude"
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => method === "_deskfleet/session/switch-agent" ? switched : normal(method, params))
  await store.switchAgent("30", "claude")
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/switch-agent", {
    sessionId: "30", provider: "claude", operationId: expect.any(String),
  })
  expect(store.sessions["30"]?.provider).toBe("claude")
  expect(store.views["30"]?.snapshot?.session.provider).toBe("claude")
  expect(store.configurations["30"]).toBeUndefined()
})

test("an in-flight configuration read cannot restore the previous Agent's catalog", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const pending = deferred<AgentConfiguration>()
  const switched = agentSnapshot()
  switched.session.provider = "claude"
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === "_deskfleet/session/configuration") return pending.promise
    if (method === "_deskfleet/session/switch-agent") return switched
    return normal(method, params)
  })
  const reading = store.sessionConfiguration("30")
  await flushPromises()
  await store.switchAgent("30", "claude")
  pending.resolve({
    provider: { id: "codex", name: "Codex" },
    models: { id: "model", currentValue: "old", options: [{ id: "old", name: "Old" }] },
    reasoningEfforts: null, modes: null, commands: [{ name: "old-command", description: "Old" }], skills: [],
  })
  const stale = await reading
  expect(stale.provider.id).toBe("claude")
  expect(store.configurations["30"]).toBeUndefined()
  const fresh = deferred<AgentConfiguration>()
  mock.call.mockImplementation(async (method: string, params: unknown) => method === "_deskfleet/session/configuration" ? fresh.promise : normal(method, params))
  const next = store.sessionConfiguration("30")
  fresh.resolve({ provider: { id: "claude", name: "Claude" }, models: null, reasoningEfforts: null, modes: null, commands: [], skills: [] })
  await expect(next).resolves.toMatchObject({ provider: { id: "claude" } })
  expect(store.configurations["30"]?.provider.id).toBe("claude")
})

test("live configuration events update the UI without extra reads and outrank stale responses or history", async () => {
  const store = useAgentSessionsStore()
  const pending = deferred<{ provider: { id: string; name: string }; models: null; reasoningEfforts: null; modes: null }>()
  const normal = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method: string, params: unknown) => method === "_deskfleet/session/configuration" ? pending.promise : normal(method, params))
  const reading = store.sessionConfiguration("30")
  await flushPromises()
  const update = (model: string) => ({ sessionId: "provider", update: { sessionUpdate: "config_option_update" as const, configOptions: [
    { id: "model", name: "Model", type: "select" as const, category: "model", currentValue: model, options: [{ value: "sequoia", name: "Sequoia" }, { value: "orbit", name: "Orbit" }] },
    { id: "mode", name: "Mode", type: "select" as const, category: "mode", currentValue: model === "orbit" ? "auto" : "default", options: [{ value: "default", name: "Manual" }, { value: "auto", name: "Auto", description: "Review tool permissions automatically." }] },
  ] } })
  receive(agentEvent(2, "acp", update("orbit")))
  receive(agentEvent(1, "acp", update("sequoia")))
  pending.resolve({ provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null })
  await reading
  expect(store.configurations["30"]?.models?.currentValue).toBe("orbit")
  expect(store.configurations["30"]?.modes?.currentValue).toBe("auto")
  expect(store.configurations["30"]?.modes?.options[1]?.description).toBe("Review tool permissions automatically.")
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/configuration")).toHaveLength(1)
})

test("session creation excludes model preferences saved for another configured provider", async () => {
  const store = useAgentSessionsStore()
  store.draftConfiguration = { provider: "codex", model: "codex-only", reasoningEffort: "high", mode: "agent-full-access" }
  mock.call.mockResolvedValue(agentSnapshot())
  await store.create("20", "Use another agent", "directory", "work-agent")
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/session/create", {
    workspaceId: "20", title: "Use another agent", context: "directory", provider: "work-agent",
    model: undefined, reasoningEffort: undefined, mode: undefined, operationId: expect.any(String),
  })
  window.localStorage.removeItem("deskfleet.agent-configuration")
})

test("live option updates retain the Session's configured provider identity", async () => {
  const store = useAgentSessionsStore()
  store.sessions["30"] = { ...agentSnapshot().session, provider: "work-agent" }
  store.configurations["30"] = { provider: { id: "work-agent", name: "Work agent" }, models: null, reasoningEfforts: null, modes: null }
  receive(agentEvent(1, "acp", { sessionId: "provider", update: {
    sessionUpdate: "config_option_update", configOptions: [{
      id: "model", name: "Model", type: "select", category: "model", currentValue: "work-model",
      options: [{ value: "work-model", name: "Work model" }],
    }],
  } }))
  expect(store.configurations["30"]?.provider).toEqual({ id: "work-agent", name: "Work agent" })
  expect(store.configurations["30"]?.models?.currentValue).toBe("work-model")
})

test("configuration reads require metadata while releasing a draft probe accepts null", async () => {
  const store = useAgentSessionsStore()
  const params = { provider: "codex", workspaceId: "11", probeId: "probe-test" }
  await expect(store.agentConfiguration(params)).rejects.toThrow("Agent configuration is unavailable")
  await expect(store.releaseAgentConfiguration(params)).resolves.toBeUndefined()
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/agent/configuration", { ...params, release: true })
})

test("an in-flight model preview cannot satisfy a request for confirmed configuration", async () => {
  const store = useAgentSessionsStore()
  const config = { provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null }
  const preview = { ...config, selectionPending: true as const, stale: true as const }
  const waiting = deferred<typeof preview>()
  mock.call.mockImplementation(async (method: string, params: { preview?: boolean }) => {
    if (method === "initialize") return { _meta: { deskfleet: { identity: actor } } }
    if (method === "_deskfleet/agent/configuration") return params.preview ? waiting.promise : config
    return null
  })
  const params = { provider: "codex", cache: true, includeMatrix: false }
  const pending = store.agentConfiguration({ ...params, preview: true })
  const confirmed = store.agentConfiguration(params)
  waiting.resolve(preview)
  expect(await Promise.all([pending, confirmed])).toEqual([preview, config])
})

test("deduplicates concurrent stateless agentConfiguration reads without coalescing probes or refreshes", async () => {
  const store = useAgentSessionsStore()
  const config = { provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null }
  const first = deferred<typeof config>()
  let configCallCount = 0
  mock.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return { _meta: { deskfleet: { identity: actor } } }
    if (method === "_deskfleet/agent/configuration") {
      return ++configCallCount === 1 ? first.promise : config
    }
    return null
  })

  const a = store.agentConfiguration({ provider: "codex", cache: true, includeMatrix: false, configValues: { b: "2", a: "1" } })
  const b = store.agentConfiguration({ provider: "codex", cache: true, includeMatrix: false, configValues: { a: "1", b: "2" } })
  await flushPromises()
  const configCalls = () => mock.call.mock.calls.filter(([method]) => method === "_deskfleet/agent/configuration")
  expect(configCalls()).toHaveLength(1)

  // Explicit refresh and stateful probeId reads are not coalesced with stateless reads.
  const refreshed = store.agentConfiguration({ provider: "codex", cache: true, includeMatrix: false, refresh: true })
  const probed = store.agentConfiguration({ provider: "codex", probeId: "11111111-1111-4111-8111-111111111111", cache: true })
  first.resolve(config)
  expect(await Promise.all([a, b, refreshed, probed])).toEqual([config, config, config, config])
  expect(configCalls()).toHaveLength(3)

  // Settled reads are removed so a subsequent stateless read issues a fresh call.
  await expect(store.agentConfiguration({ provider: "codex", cache: true, includeMatrix: false })).resolves.toEqual(config)
  expect(configCalls()).toHaveLength(4)

  // Changing providers.revision clears in-flight stateless reads so post-edit callers do not attach to stale results.
  const providers = useProvidersStore()
  providers.revision = "rev-1"
  await flushPromises()
  const stale = deferred<typeof config>()
  mock.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return { _meta: { deskfleet: { identity: actor } } }
    if (method === "_deskfleet/agent/configuration") return configCalls().length === 4 ? stale.promise : config
    return null
  })
  const beforeRevision = store.agentConfiguration({ provider: "codex", cache: true, includeMatrix: false })
  await flushPromises()
  providers.revision = "rev-2"
  await flushPromises()
  const afterRevision = store.agentConfiguration({ provider: "codex", cache: true, includeMatrix: false })
  await flushPromises()
  expect(configCalls()).toHaveLength(6)
  stale.resolve(config)
  expect(await Promise.all([beforeRevision, afterRevision])).toEqual([config, config])
})

test("refresh drops matching in-flight stateless agentConfiguration reads without disturbing other workspaces", async () => {
  const store = useAgentSessionsStore()
  const staleConfig = { provider: { id: "codex", name: "Stale" }, models: null, reasoningEfforts: null, modes: null }
  const freshConfig = { provider: { id: "codex", name: "Fresh" }, models: null, reasoningEfforts: null, modes: null }
  const otherWorkspaceConfig = { provider: { id: "codex", name: "Other" }, models: null, reasoningEfforts: null, modes: null }
  const staleRead = deferred<typeof staleConfig>()
  const refreshedRead = deferred<typeof freshConfig>()
  const postRefreshRead = deferred<typeof freshConfig>()
  const otherWorkspaceRead = deferred<typeof otherWorkspaceConfig>()

  let callIndex = 0
  mock.call.mockImplementation(async (method: string) => {
    if (method === "initialize") return { _meta: { deskfleet: { identity: actor } } }
    if (method === "_deskfleet/agent/configuration") {
      return [staleRead.promise, otherWorkspaceRead.promise, refreshedRead.promise, postRefreshRead.promise][callIndex++] ?? freshConfig
    }
    return null
  })
  const configCalls = () => mock.call.mock.calls.filter(([method]) => method === "_deskfleet/agent/configuration")

  const beforeRefresh = store.agentConfiguration({ provider: "codex", workspaceId: "ws-1", cache: true, includeMatrix: false })
  const otherFirst = store.agentConfiguration({ provider: "codex", workspaceId: "ws-2", cache: true, includeMatrix: false })
  await flushPromises()
  expect(configCalls()).toHaveLength(2)

  // Refresh for ws-1 (even with a probeId) drops ws-1's in-flight stateless read but keeps ws-2's.
  const refresh = store.agentConfiguration({ provider: "codex", workspaceId: "ws-1", probeId: "11111111-1111-4111-8111-111111111111", cache: true, refresh: true })
  const afterRefreshFirst = store.agentConfiguration({ provider: "codex", workspaceId: "ws-1", cache: true, includeMatrix: false })
  const otherSecond = store.agentConfiguration({ provider: "codex", workspaceId: "ws-2", cache: true, includeMatrix: false })
  await flushPromises()
  expect(configCalls()).toHaveLength(4)

  // Settling the pre-refresh read does not evict the newer post-refresh in-flight entry.
  staleRead.resolve(staleConfig)
  await flushPromises()
  const afterRefreshSecond = store.agentConfiguration({ provider: "codex", workspaceId: "ws-1", cache: true, includeMatrix: false })
  await flushPromises()
  expect(configCalls()).toHaveLength(4)

  refreshedRead.resolve(freshConfig)
  postRefreshRead.resolve(freshConfig)
  otherWorkspaceRead.resolve(otherWorkspaceConfig)
  expect(await beforeRefresh).toEqual(staleConfig)
  expect(await Promise.all([refresh, afterRefreshFirst, afterRefreshSecond])).toEqual([freshConfig, freshConfig, freshConfig])
  expect(await Promise.all([otherFirst, otherSecond])).toEqual([otherWorkspaceConfig, otherWorkspaceConfig])
})


test("catalog activity updates unopened sessions and yields only to newer live snapshots", async () => {
  const previous = platformClient.agent.history
  let seq = "1"
  let working: boolean | "working" | "permission" | "question" = "permission"
  platformClient.agent.history = {
    available: () => true,
    list: async () => [{ ...agentSnapshot().session, lastEventSeq: seq, working }],
    snapshot: async () => agentSnapshot(), events: async () => [],
  }
  try {
    const store = useAgentSessionsStore()
    await store.refresh()
    expect(store.isWorking("30")).toBe("permission")
    expect(store.views["30"]).toBeUndefined()
    expect(mock.call).not.toHaveBeenCalled()
    const live = agentSnapshot()
    live.session.lastEventSeq = "2"
    store.views["30"] = { snapshot: live, events: [], loading: false, error: null, historySeq: "2", snapshotSeq: "2" }
    expect(store.isWorking("30")).toBe(false)
    await store.refresh()
    expect(store.isWorking("30")).toBe(false)
    seq = "3"; working = "question"
    await store.refresh()
    expect(store.isWorking("30")).toBe("question")
    seq = "4"; working = false
    await store.refresh()
    expect(store.isWorking("30")).toBe(false)
  } finally { platformClient.agent.history = previous }
})

for (const { file, steps } of quintTraces<InventoryStep>("client_session_inventory")) {
  test(`Quint Session inventory ${file}`, () => replayInventory(steps))
}

for (const { file, steps } of quintTraces<SessionProgressStep>("client_session_progress")) {
  test(`Quint Session progress ${file}`, () => replaySessionProgress(steps))
}

test("a Session notification shows central state while a full archive read is still pending", async () => {
  vi.useFakeTimers()
  const { history, control } = platformClient.agent
  const gate = Promise.withResolvers<never>()
  const { session } = agentSnapshot()
  const daemonList = vi.fn(() => gate.promise)
  const list = vi.fn().mockResolvedValueOnce([session]).mockResolvedValueOnce([
    { ...session, lastEventSeq: "2", title: "Changed", working: true },
  ])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  platformClient.agent.control = method => method === "_deskfleet/session/list" ? daemonList() : undefined
  try {
    const store = useAgentSessionsStore()
    await store.refresh()
    expect(store.sessions[session.id]?.title).toBe(session.title)
    await store.refresh(session.id, { background: true })
    expect(list).toHaveBeenLastCalledWith({ background: true, sessionId: session.id })
    expect(daemonList).toHaveBeenCalledOnce()
    expect(store.isWorking(session.id)).toBe("working")
    expect(store.sessions[session.id]?.title).toBe("Changed")
    await vi.advanceTimersByTimeAsync(12_000)
    gate.reject(new Error("Archive service timeout"))
    await vi.advanceTimersByTimeAsync(0)
    expect(store.sessions[session.id]?.title).toBe("Changed")
    expect(store.error).toBeNull()
  } finally { Object.assign(platformClient.agent, { history, control }) }
})

test("healthy streams survive inventory and scoped hints, but a missing commit repairs the reader", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  mock.call.mockClear()
  await store.refresh()
  await store.refresh("30")
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual(["_deskfleet/session/list", "_deskfleet/session/list"])

  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "1"
  const event = agentEvent(1, "input", agentInput())
  mock.call.mockResolvedValueOnce([snapshot.session]).mockResolvedValueOnce(snapshot).mockResolvedValueOnce([event])
  await store.refresh()
  expect(store.views["30"]?.historySeq).toBe("1")
  expect(store.views["30"]?.events).toEqual([event])
  await store.refresh()
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(1)
})

test.each([
  { first: "99", next: "98", subscriptions: 0 },
  { first: "99", next: "30", subscriptions: 1 },
  { first: "30", next: "99", subscriptions: 1 },
  { first: "99", next: undefined, subscriptions: 1 },
])("coalesced daemon refreshes for $first then $next repair a gap only for a requested conversation", async ({ first, next, subscriptions }) => {
  const store = useAgentSessionsStore()
  await store.open("30")
  mock.call.mockClear()
  const list = deferred<ReturnType<typeof agentSnapshot>["session"][]>()
  mock.call.mockReturnValueOnce(list.promise)
  const reading = store.refresh(first)
  const queued = store.refresh(next)
  list.resolve([{ ...agentSnapshot().session, lastEventSeq: "1" }])
  await Promise.all([reading, queued])
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/list")).toHaveLength(2)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/subscribe")).toHaveLength(subscriptions)
})

test("concurrent targeted reads are scoped and preserve newer records without sweeping other IDs", async () => {
  const previous = platformClient.agent.history
  const oldest = Promise.withResolvers<ReturnType<typeof agentSnapshot>["session"][]>()
  const { session } = agentSnapshot()
  const list = vi.fn().mockReturnValueOnce(oldest.promise).mockResolvedValueOnce([{ ...session, id: "31" }])
    .mockResolvedValueOnce([{ ...session, title: "Updated", lastEventSeq: "3" }])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    const slow = store.refresh("30")
    const next = store.refresh("30")
    await store.refresh("31")
    expect(store.sessions["31"]).toBeDefined()
    oldest.resolve([{ ...session, title: "Old", lastEventSeq: "2" }])
    await Promise.all([slow, next])
    expect(store.sessions["30"]?.title).toBe("Updated")
    expect(store.sessions["31"]).toBeDefined()
    expect(platformClient.catalog.list).not.toHaveBeenCalled()
  } finally { platformClient.agent.history = previous }
})

test.each(["absent", "unchanged"] as const)("an older inventory with a Session %s cannot undo a targeted record at the same sequence", async result => {
  const previous = platformClient.agent.history
  const { session } = agentSnapshot()
  const pending = Promise.withResolvers<typeof session[]>()
  const list = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce([{ ...session, title: "Updated", working: true }])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const preview = createMachinePreview("owner", "team", "machine")
    const writes = vi.spyOn(preview, "replace")
    const app = createApp({}).provide(machinePreviewKey, preview).use(pinia)
    const store = app.runWithContext(() => useAgentSessionsStore())
    store.sessions[session.id] = session
    const inventory = store.refresh()
    await store.refresh(session.id)
    pending.resolve(result === "absent" ? [] : [agentSnapshot().session])
    await inventory
    expect(store.sessions[session.id]?.title).toBe("Updated")
    expect(store.isWorking(session.id)).toBe("working")
    expect(writes.mock.lastCall?.[0]).toMatchObject([{ id: session.id, title: "Updated", working: "working" }])
  } finally { platformClient.agent.history = previous }
})

test("a catalog notification during a pending read triggers a trailing refresh", async () => {
  const previous = platformClient.agent.history
  const first = deferred<ReturnType<typeof agentSnapshot>["session"][]>()
  const list = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([{ ...agentSnapshot().session, lastEventSeq: "2", working: false }])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    const initial = store.refresh()
    const changed = store.refresh("30")
    first.resolve([{ ...agentSnapshot().session, lastEventSeq: "1" }])
    await Promise.all([initial, changed])
    expect(list).toHaveBeenCalledTimes(2)
    expect(store.sessions["30"]?.lastEventSeq).toBe("2")
    expect(store.isWorking("30")).toBe(false)
  } finally { platformClient.agent.history = previous }
})

test.each(["history", "catalog"] as const)("a notification during a failed %s read still refreshes the session list", async source => {
  const previous = platformClient.agent.history
  const failed = deferred<never>()
  const session = agentSnapshot().session
  const list = vi.fn().mockReturnValueOnce(source === "history" ? failed.promise : Promise.resolve([])).mockResolvedValue([session])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  if (source === "catalog") vi.mocked(platformClient.catalog.list).mockReturnValueOnce(failed.promise)
  try {
    const store = useAgentSessionsStore()
    if (source === "catalog") store.sessions[session.id] = session
    const initial = store.refresh()
    await flushPromises()
    const changed = store.refresh(session.id)
    failed.reject(new Error("HTTP 502"))
    await Promise.all([initial, changed])
    expect(list).toHaveBeenCalledTimes(2)
    expect(store.sessions[session.id]).toEqual(session)
    expect(store.error).toBeNull()
  } finally { platformClient.agent.history = previous }
})

test("a successful hint for another Session cannot consume a failed background refresh", async () => {
  vi.useFakeTimers()
  const previous = platformClient.agent.history
  const { session } = agentSnapshot()
  const list = vi.fn().mockRejectedValueOnce(new HttpError(503, "HTTP 503"))
    .mockResolvedValueOnce([{ ...session, id: "31" }])
    .mockResolvedValue([{ ...session, lastEventSeq: "11" }])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    store.sessions[session.id] = { ...session, lastEventSeq: "10" }
    await store.refresh(session.id, { background: true })
    await store.refresh("31", { background: true })
    expect(store.sessions["31"]).toBeDefined()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.sessions[session.id]?.lastEventSeq).toBe("11")
    expect(list).toHaveBeenCalledTimes(3)
    expect(list).toHaveBeenLastCalledWith({ sessionId: session.id, background: true })
    expect(store.error).toBeNull()
  } finally { platformClient.agent.history = previous }
})

test("a receipt-only invalidation settles a lost submit after leaving, without reopening history", async () => {
  const previous = platformClient.agent.history
  const head = agentSnapshot()
  const lookup = Promise.withResolvers<AgentCommand>()
  platformClient.agent.history = { available: () => true, list: async () => [head.session], snapshot: async () => head, events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    mock.state("connected")
    await store.open("30")
    store.drafts["30"] = "submitted"
    mock.call.mockRejectedValueOnce(new Error("Lost reply"))
    await expect(store.submit("30", "submitted", "backlog")).rejects.toThrow("Lost reply")
    const operation = Object.values(store.operations)[0]!
    store.releaseHistory("30")
    store.drafts["30"] = "new draft"
    mock.call.mockClear()
    mock.call.mockImplementation(async method => {
      if (method === "_deskfleet/command/get") return lookup.promise
      throw new Error(`Unexpected call ${method}`)
    })
    await store.syncMetadata("30", () => true)
    await flushPromises()
    expect(mock.call).toHaveBeenCalledWith("_deskfleet/command/get", { operationId: operation.operationId })
    lookup.resolve({ id: "50", operationId: operation.operationId, actor, sessionId: "30", method: operation.method,
      params: operation.params, isCanonical: true, status: "completed", receivedAt: "now" })
    await flushPromises()
    expect(store.operations).toEqual({})
    expect(store.drafts["30"]).toBe("new draft")
    expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/subscribe")).toBe(false)
  } finally { platformClient.agent.history = previous }
})

test("a full metadata cut repairs the visible tail independently of new instructions and other Sessions", async () => {
  const previous = platformClient.agent.history
  const gate = Promise.withResolvers<AgentEvent[]>()
  const head = agentSnapshot()
  head.session.lastEventSeq = "1"
  const list = vi.fn().mockResolvedValueOnce([head.session]).mockResolvedValueOnce([{ ...head.session, id: "31" }])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => head, events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    mock.state("connected")
    await store.open("30")
    mock.call.mockImplementation(async method => {
      if (method === "_deskfleet/session/subscribe") return head
      if (method === "_deskfleet/session/history") return gate.promise
      if (method === "_deskfleet/input/submit") return agentInput()
      throw new Error(`Unexpected call ${method}`)
    })
    await store.syncMetadata(undefined, () => true, Promise.resolve(catalogFixture()))
    await flushPromises()
    expect(mock.call).toHaveBeenCalledWith("_deskfleet/session/history", expect.anything())
    await store.syncMetadata("31", () => true)
    await store.submit("30", "Next instruction", "backlog")
    expect(store.sessions["31"]).toBeDefined()
    expect(store.views["30"]?.historySeq).toBe("0")
    expect(mock.call).toHaveBeenCalledWith("_deskfleet/input/submit", expect.objectContaining({ sessionId: "30" }))
    gate.resolve([textChunk(1, "first")])
    await flushPromises()
    expect(store.views["30"]?.historySeq).toBe("1")
  } finally { gate.resolve([]); platformClient.agent.history = previous }
})

test("a failed refresh waits for another request and clears its error after recovery", async () => {
  const previous = platformClient.agent.history
  const list = vi.fn().mockRejectedValueOnce(new RelayConnectionError("turn_quota_exhausted")).mockResolvedValue([agentSnapshot().session])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    await store.refresh()
    await flushPromises()
    expect(list).toHaveBeenCalledOnce()
    expect(store.error).not.toBeNull()
    expect(store.relayDeniedReason).toBe("turn_quota_exhausted")
    await store.refresh()
    expect(store.sessions["30"]).toBeDefined()
    expect(store.error).toBeNull()
    expect(store.relayDeniedReason).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("a filtered miss waits briefly for replication without treating silence as a deletion", async () => {
  vi.useFakeTimers()
  const previous = platformClient.agent.history
  const { session } = agentSnapshot()
  const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([session]).mockResolvedValue([])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    await store.refresh(session.id, { background: true })
    await vi.advanceTimersByTimeAsync(500)
    expect(store.sessions[session.id]).toEqual(session)
    await store.refresh(session.id, { background: true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(store.sessions[session.id]).toEqual(session)
    expect(list).toHaveBeenCalledTimes(6)
    expect(platformClient.catalog.list).not.toHaveBeenCalled()
  } finally { platformClient.agent.history = previous }
})

test("scoped retries back off through a long outage, stop on permanent refusal and end on disposal", async () => {
  vi.useFakeTimers()
  const previous = platformClient.agent.history
  const list = vi.fn().mockRejectedValue(new HttpError(503, "Unavailable"))
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    await store.refresh("30", { background: true })
    await vi.advanceTimersByTimeAsync(31_500)
    expect(list).toHaveBeenCalledTimes(7)
    list.mockRejectedValueOnce(new HttpError(403, "Forbidden"))
    await vi.advanceTimersByTimeAsync(90_000)
    expect(list).toHaveBeenCalledTimes(8)
    expect(store.error).toBe("Forbidden")
    await store.refresh("31", { background: true })
    store.$dispose()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(9)
  } finally { platformClient.agent.history = previous }
})

test("a burst of failed hints limits concurrent retries and drains the remaining Sessions", async () => {
  vi.useFakeTimers()
  const previous = platformClient.agent.history
  const { session } = agentSnapshot()
  const gate = Promise.withResolvers<void>()
  const ids = Array.from({ length: 9 }, (_, index) => String(30 + index))
  const retried: string[] = []
  let unavailable = true
  platformClient.agent.history = {
    available: () => true, snapshot: async () => agentSnapshot(), events: async () => [],
    list: async options => {
      if (unavailable) throw new HttpError(503, "Unavailable")
      const id = options?.sessionId ?? "unexpected scope"
      retried.push(id)
      await gate.promise
      return [{ ...session, id }]
    },
  }
  try {
    const store = useAgentSessionsStore()
    await Promise.all(ids.map(id => store.refresh(id, { background: true })))
    unavailable = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(retried).toHaveLength(4)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(retried).toEqual(ids)
    expect(Object.keys(store.sessions)).toEqual(ids)
  } finally { gate.resolve(); platformClient.agent.history = previous }
})

test("successful history refresh preserves a newer live connection error", async () => {
  const previous = platformClient.agent.history
  const pending = deferred<ReturnType<typeof agentSnapshot>["session"][]>()
  const list = vi.fn().mockRejectedValueOnce(new Error("History unavailable")).mockReturnValueOnce(pending.promise)
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    await store.refresh()
    const refreshing = store.refresh()
    mock.state("error", "Peer unavailable", "free_plan")
    pending.resolve([agentSnapshot().session])
    await refreshing
    expect(store.error).toBe("Peer unavailable")
    expect(store.relayDeniedReason).toBe("free_plan")
  } finally { platformClient.agent.history = previous }
})

test.each(["before", "during"] as const)("history failure and recovery preserve a connection error raised %s the refresh", async timing => {
  const previous = platformClient.agent.history
  const failed = deferred<never>()
  const list = vi.fn().mockReturnValueOnce(failed.promise).mockResolvedValue([agentSnapshot().session])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    const disconnect = () => mock.state("error", "Peer unavailable", "turn_quota_exhausted")
    if (timing === "before") disconnect()
    const refreshing = store.refresh()
    if (timing === "during") disconnect()
    failed.reject(new Error("History unavailable"))
    await refreshing
    expect(store.state).toBe("error")
    expect(store.error).toBe("Peer unavailable")
    expect(store.relayDeniedReason).toBe("turn_quota_exhausted")

    await store.refresh()
    expect(store.sessions["30"]).toBeDefined()
    expect(store.state).toBe("error")
    expect(store.error).toBe("Peer unavailable")
    expect(store.relayDeniedReason).toBe("turn_quota_exhausted")

    mock.state("connected")
    expect(store.error).toBeNull()
    expect(store.relayDeniedReason).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test.each([
  { method: "create", firstSync: "history" },
  { method: "fork", firstSync: "catalog" },
] as const)("a $method result stays visible until $firstSync catches up without a live list", async ({ method, firstSync }) => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  const list = vi.fn().mockResolvedValue([])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => snapshot, events: async () => [] }
  const normalCall = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (name: string, params: unknown) => name === `_deskfleet/session/${method}` ? structuredClone(snapshot) : normalCall(name, params))
  try {
    const { store, persistence } = cachedStore()
    if (method === "create") await store.create("20", snapshot.session.title, "worktree", "codex")
    else await store.fork("29", "worktree")
    const view = store.views["30"]
    receive(agentEvent(1, "input", agentInput()))
    await store.refresh()
    await store.refresh("30", { background: true })
    expect(store.sessions["30"]?.lastEventSeq).toBe("1")
    expect(store.views["30"]).toBe(view)
    expect(view?.snapshot?.inputs).toEqual([agentInput()])
    expect(persistence.remove).not.toHaveBeenCalled()
    expect(persistence.retain).toHaveBeenLastCalledWith(["30"])

    if (firstSync === "history") list.mockResolvedValueOnce([snapshot.session])
    else vi.mocked(platformClient.catalog.list).mockResolvedValueOnce({ ...catalogFixture(), sessionIds: ["30"] })
    await store.refresh()
    expect(store.sessions["30"]?.lastEventSeq).toBe("1")
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
    expect(store.views["30"]).toBeUndefined()
    expect(persistence.remove).toHaveBeenCalledWith("30")
  } finally { platformClient.agent.history = previous }
})

test("a daemon list failure preserves a new session while a confirmed removal clears it before replication", async () => {
  const { history, control } = platformClient.agent
  const snapshot = agentSnapshot()
  platformClient.agent.history = { available: () => true, list: async () => [], snapshot: async () => snapshot, events: async () => [] }
  const daemonList = vi.fn().mockRejectedValueOnce(new Error("Timeout")).mockResolvedValueOnce([])
  platformClient.agent.control = method => method === "_deskfleet/session/list" ? daemonList() : undefined
  const normalCall = mock.call.getMockImplementation()!
  mock.call.mockImplementation(async (method, params) => method === "_deskfleet/session/create" ? snapshot : normalCall(method, params))
  try {
    const { store } = cachedStore()
    await store.create("20", snapshot.session.title, "worktree", "codex")
    await store.refresh()
    expect(store.sessions["30"]).toEqual(snapshot.session)
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
    expect(store.views["30"]).toBeUndefined()
  } finally { Object.assign(platformClient.agent, { history, control }) }
})

test.each(["history", "event", "snapshot"] as const)("a session missing from all lists can reappear from its next %s", async source => {
  const { history, control } = platformClient.agent
  const snapshot = agentSnapshot()
  const list = vi.fn().mockResolvedValue([])
  const daemonList = vi.fn().mockResolvedValueOnce([snapshot.session]).mockResolvedValue([])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => snapshot, events: async () => [] }
  platformClient.agent.control = method => method === "_deskfleet/session/list" ? daemonList() : undefined
  try {
    const { store } = cachedStore()
    await store.open("30", false)
    await store.refresh()
    expect(store.sessions["30"]).toEqual(snapshot.session)
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
    expect(store.views["30"]).toBeUndefined()

    list.mockResolvedValue([snapshot.session])
    if (source === "history") await store.refresh("30")
    else if (source === "event") receive(agentEvent(1, "session", { ...snapshot.session, lastEventSeq: "1" }))
    else await store.open("30")
    expect(store.sessions["30"]?.title).toBe(snapshot.session.title)
    expect(store.sessions["30"]?.archiveState).toBe("active")
  } finally { Object.assign(platformClient.agent, { history, control }) }
})

test("a filtered miss retains an opened Session until a full catalog confirms removal", async () => {
  const previous = platformClient.agent.history
  const list = vi.fn().mockResolvedValueOnce([{ ...agentSnapshot().session, working: true }]).mockResolvedValue([])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const { store, persistence } = cachedStore()
    await store.refresh()
    await store.open("30")
    expect(store.views["30"]?.snapshot).not.toBeNull()
    mock.call.mockClear()
    await store.refresh("30")
    expect(store.sessions["30"]).toBeDefined()
    expect(persistence.remove).not.toHaveBeenCalled()
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
    expect(store.views["30"]).toBeUndefined()
    expect(persistence.remove).toHaveBeenCalledWith("30")
    expect(mock.call).not.toHaveBeenCalled()
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("successful deletion ignores pending and subsequent stale catalog responses", async () => {
  const previous = platformClient.agent.history
  const pending = deferred<ReturnType<typeof agentSnapshot>["session"][]>()
  const session = { ...agentSnapshot().session, archiveState: "archived" as const }
  const list = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([session])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    store.sessions[session.id] = session
    const refreshing = store.refresh()
    await store.remove(session.id)
    expect(store.sessions[session.id]).toBeUndefined()
    pending.resolve([session])
    await refreshing
    expect(store.sessions[session.id]).toBeUndefined()
    await store.refresh()
    expect(store.sessions[session.id]).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("successful deletion ignores delayed session events", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  await store.remove("30")
  receive(agentEvent(1, "session", { ...agentSnapshot().session, lastEventSeq: "1", lifecycle: "deleting" }))
  expect(store.sessions["30"]).toBeUndefined()
  expect(store.views["30"]).toBeUndefined()
})

test.each(["rename", "open"] as const)("successful deletion ignores a delayed %s snapshot response", async action => {
  const store = useAgentSessionsStore()
  await store.open("30")
  const pending = deferred<ReturnType<typeof agentSnapshot>>()
  mock.call.mockReturnValueOnce(pending.promise)
  const operation = action === "rename" ? store.rename("30", "Renamed before deletion") : store.open("30")
  await flushPromises()
  await store.remove("30")
  pending.resolve(agentSnapshot())
  await operation
  expect(store.sessions["30"]).toBeUndefined()
  expect(store.views["30"]).toBeUndefined()
})

test("failed deletion keeps the session visible and accepts later updates", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Session cleanup failed"))
  await expect(store.remove("30")).rejects.toThrow("Session cleanup failed")
  expect(store.sessions["30"]).toBeDefined()
  receive(agentEvent(1, "session", { ...agentSnapshot().session, title: "Still available", lastEventSeq: "1" }))
  expect(store.sessions["30"]?.title).toBe("Still available")
})

test.each([
  { archiveState: "active", scope: "workspace" },
  { archiveState: "archived", scope: "machine" },
] as const)("retained history omissions preserve live $archiveState $scope metadata until the catalog inventory removes it", async ({ archiveState, scope }) => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session = { ...snapshot.session, workspaceId: scope === "workspace" ? "20" : undefined, title: "Known session title", archiveState, context: "directory", provider: "work-codex" }
  const worktree = { id: "40", sessionId: "30", directories: [] }
  const catalog: ReturnType<typeof catalogFixture> = { ...catalogFixture(), sessionIds: ["30"],
    workspaces: scope === "workspace" ? [{ id: "20", name: "Workspace", worktrees: [worktree] }] : [],
    sessions: scope === "machine" ? [worktree] : [],
  }
  vi.mocked(platformClient.catalog.list).mockImplementation(async () => structuredClone(catalog))
  platformClient.agent.history = { available: () => true, list: async () => [], snapshot: async () => snapshot, events: async () => [] }
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? snapshot : method === "_deskfleet/session/history" ? [] : null)
  try {
    const store = useAgentSessionsStore()
    await store.open("30", false)
    mock.call.mockClear()
    await store.refresh()
    await store.refresh()
    expect(store.sessions["30"]).toEqual(snapshot.session)
    expect(mock.call).not.toHaveBeenCalled()

    catalog.sessions = []
    catalog.workspaces = []
    catalog.sessionIds = []
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
    expect(mock.call).not.toHaveBeenCalled()
  } finally { platformClient.agent.history = previous }
})

test("catalog corroboration preserves metadata changed while its read is pending", async () => {
  const previous = platformClient.agent.history
  const catalog = deferred<ReturnType<typeof catalogFixture>>()
  vi.mocked(platformClient.catalog.list).mockReturnValueOnce(catalog.promise)
  platformClient.agent.history = { available: () => true, list: async () => [], snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    store.sessions["30"] = agentSnapshot().session
    const refreshing = store.refresh()
    await flushPromises()
    receive(agentEvent(1, "session", { ...agentSnapshot().session, title: "Renamed during catalog read", lastEventSeq: "1" }))
    catalog.resolve({ ...catalogFixture(), workspaces: [], sessions: [], sessionIds: [] })
    await refreshing
    expect(store.sessions["30"]).toMatchObject({ title: "Renamed during catalog read", lastEventSeq: "1" })
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("catalog inventory preserves missing history for a session without a worktree", async () => {
  const previous = platformClient.agent.history
  const catalog = { ...catalogFixture(), workspaces: [], sessions: [], sessionIds: ["30"] }
  vi.mocked(platformClient.catalog.list).mockImplementation(async () => structuredClone(catalog))
  platformClient.agent.history = { available: () => true, list: async () => [], snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    const session = { ...agentSnapshot().session, lifecycle: "provision_failed" as const, title: "Could not create context" }
    store.sessions[session.id] = session
    await store.refresh()
    await store.refresh()
    expect(store.sessions[session.id]).toEqual(session)

    catalog.sessionIds = []
    await store.refresh()
    expect(store.sessions[session.id]).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("successful deletion during catalog corroboration cannot be undone by the pending history list", async () => {
  const previous = platformClient.agent.history
  const catalog = deferred<ReturnType<typeof catalogFixture>>()
  vi.mocked(platformClient.catalog.list).mockReturnValueOnce(catalog.promise)
  const session = { ...agentSnapshot().session, archiveState: "archived" as const }
  platformClient.agent.history = { available: () => true, list: async () => [{ ...session, working: true }], snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    const missing = { ...agentSnapshot().session, id: "31" }
    store.sessions = { [session.id]: session, [missing.id]: missing }
    const refreshing = store.refresh()
    await flushPromises()
    expect(platformClient.catalog.list).toHaveBeenCalledOnce()
    await store.remove(session.id)
    catalog.resolve({ ...catalogFixture(), workspaces: [], sessions: [], sessionIds: [session.id, missing.id] })
    await refreshing
    expect(store.sessions[session.id]).toBeUndefined()
    expect(store.isWorking(session.id)).toBe(false)
    expect(store.sessions[missing.id]).toEqual(missing)
  } finally { platformClient.agent.history = previous }
})

test.each([false, true])("pending catalog reads preserve concurrent session changes (new session: %s)", async newSession => {
  const previous = platformClient.agent.history
  const pending = deferred<ReturnType<typeof agentSnapshot>["session"][]>()
  const list = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([])
  platformClient.agent.history = { available: () => true, list, snapshot: async () => agentSnapshot(), events: async () => [] }
  try {
    const store = useAgentSessionsStore()
    if (!newSession) store.sessions["30"] = agentSnapshot().session
    const refreshing = store.refresh()
    receive(agentEvent(1, "session", { ...agentSnapshot().session, lastEventSeq: "1" }))
    pending.resolve([])
    await refreshing
    expect(store.sessions["30"]?.lastEventSeq).toBe("1")
    await store.refresh()
    expect(store.sessions["30"]).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("session creation unwraps reactive parameters and recovers from lost responses and failed commands", async () => {
  const store = useAgentSessionsStore(); await store.open("30")
  const reactiveRevisions = ref([{ path: "/repo", revision: "a".repeat(40) }])
  expect(() => structuredClone(reactiveRevisions.value)).toThrow()

  const created = agentSnapshot()
  created.session = { ...created.session, id: "31", workspaceId: "20", context: "worktree" }

  // A missing command may race admission. Title edits preserve the original wire request.
  store.draftConfiguration = { provider: "codex", configValues: { review: true, safety: "strict" } }
  mock.call.mockImplementationOnce(async (_method: string, params: unknown) => {
    structuredClone(params)
    throw new Error("Lost create response")
  })
  await expect(store.create("20", "First attempt", "worktree", "codex", undefined, reactiveRevisions.value)).rejects.toThrow("Lost create response")
  const firstOperation = Object.values(store.operations)[0]!
  expect(isReactive(firstOperation.params)).toBe(false)
  expect(() => structuredClone(firstOperation.params)).not.toThrow()

  store.draftConfiguration = { provider: "codex", configValues: { safety: "strict", review: true } }
  mock.call
    .mockImplementationOnce(async (method: string, params: unknown) => {
      structuredClone(params)
      expect(method).toBe("_deskfleet/command/get")
      return null
    })
    .mockImplementationOnce(async (method: string, params: unknown) => {
      structuredClone(params)
      expect(method).toBe("_deskfleet/session/create")
      expect(params).toEqual(firstOperation.params)
      return created
    })
  await expect(store.create("20", "Edited prompt", "worktree", "codex", undefined, reactiveRevisions.value)).resolves.toEqual(created)
  expect(store.operations).toEqual({})

  // A terminal failure permits a fresh command even on the same target.
  mock.call.mockRejectedValueOnce(new Error("Worktree creation failed"))
  await expect(store.create("20", "Broken branch", "worktree", "codex", "missing-branch")).rejects.toThrow("Worktree creation failed")
  const failedOperation = Object.values(store.operations)[0]!
  mock.call
    .mockResolvedValueOnce({
      id: "51", operationId: failedOperation.operationId, actor, method: "_deskfleet/session/create",
      params: failedOperation.params, isCanonical: true, status: "failed", error: "Worktree creation failed", receivedAt: "now",
    } satisfies AgentCommand)
    .mockImplementationOnce(async (method: string, params: unknown) => {
      structuredClone(params)
      expect(method).toBe("_deskfleet/session/create")
      expect((params as { operationId: string }).operationId).not.toBe(failedOperation.operationId)
      return created
    })
  await expect(store.create("20", "Restored branch", "worktree", "codex", "missing-branch")).resolves.toEqual(created)
  expect(store.operations).toEqual({})
})


test.each([false, true])("remote retained history renders in one batch before attachment and daemon replaces it (local: %s)", async local => {
  const previous = platformClient.agent.history
  const attached = deferred<ReturnType<typeof agentSnapshot>>()
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2"
  const cached = agentEvent(1, "input", agentInput({ content: [{ type: "text", text: "cached" }] }))
  const authoritative = agentEvent(1, "input", agentInput({ content: [{ type: "text", text: "daemon" }] }))
  const tail = textChunk(2, "response")
  const finalPage = deferred<AgentEvent[]>()
  const events = vi.fn(async (_sessionId: string, after: string) => after === "0" ? [cached] : finalPage.promise)
  platformClient.agent.history = { parallel: () => !local, available: () => true, list: async () => [], snapshot: async () => snapshot, events }
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? attached.promise : method === "_deskfleet/session/history" ? [authoritative, tail] : null)
  try {
    const store = useAgentSessionsStore()
    const opening = store.open("30")
    await flushPromises()
    expect(events).toHaveBeenCalledTimes(local ? 0 : 2)
    expect(store.views["30"]!.events).toEqual([])
    finalPage.resolve([tail])
    await flushPromises()
    expect(store.views["30"]!.events).toEqual(local ? [] : [cached, tail])
    expect(store.views["30"]!.historySeq).toBe("0")
    attached.resolve(snapshot)
    await opening
    expect(store.views["30"]!.events).toEqual([authoritative, tail])
    expect(store.views["30"]!.historySeq).toBe("2")
  } finally { platformClient.agent.history = previous }
})

test("late retained history cannot replace daemon events", async () => {
  const previous = platformClient.agent.history
  const retained = deferred<AgentEvent[]>()
  const attached = deferred<ReturnType<typeof agentSnapshot>>()
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "1"
  const event = agentEvent(1, "input", agentInput())
  platformClient.agent.history = { parallel: () => true, available: () => true, list: async () => [], snapshot: async () => snapshot, events: () => retained.promise }
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? attached.promise : method === "_deskfleet/session/history" ? [event] : null)
  try {
    const store = useAgentSessionsStore()
    const opening = store.open("30")
    await flushPromises()
    attached.resolve(snapshot)
    await opening
    retained.resolve([agentEvent(1, "input", agentInput({ id: "stale" }))])
    await flushPromises()
    expect(store.views["30"]!.events).toEqual([event])
  } finally { platformClient.agent.history = previous }
})

function cachedStore(cache: Partial<ConversationCache> = {}) {
  const persistence: ConversationCache = { read: vi.fn(async () => undefined), write: vi.fn(async () => {}), remove: vi.fn(async () => {}), retain: vi.fn(async () => {}), ...cache }
  const app = createApp({}).use(pinia).provide(conversationCacheKey, persistence)
  return { store: app.runWithContext(() => useAgentSessionsStore()), persistence }
}

test("returning to an opened conversation displays memory while subscription is pending", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  const snapshot = store.views["30"]!.snapshot
  const subscribed = deferred<ReturnType<typeof agentSnapshot>>()
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? subscribed.promise : [])
  const pending = store.open("30")
  expect(store.views["30"]).toMatchObject({ loading: false, syncing: true, snapshot })
  subscribed.resolve(agentSnapshot())
  await pending
  expect(store.views["30"]!.syncing).toBe(false)
})

test("disk history stays visible until the complete authoritative history replaces cached sequences", async () => {
  const stale = agentEvent(1, "input", agentInput({ content: [{ type: "text", text: "cached" }] }))
  const fresh = agentEvent(1, "input", agentInput({ content: [{ type: "text", text: "authoritative" }] }))
  const tail = textChunk(2, "response")
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2"
  const subscribed = deferred<typeof snapshot>()
  const finalPage = deferred<AgentEvent[]>()
  mock.call.mockImplementation(async (method: string, params: { afterSeq?: string }) => {
    if (method === "_deskfleet/session/subscribe") return subscribed.promise
    if (method === "_deskfleet/session/history") return params.afterSeq === "0" ? [fresh] : finalPage.promise
    return {}
  })
  const { store } = cachedStore({ read: async () => ({ snapshot, events: [stale] }) })
  const pending = store.open("30")
  await flushPromises()
  expect(store.views["30"]).toMatchObject({ loading: false, syncing: true, historySeq: "0", snapshotSeq: "0", events: [stale] })
  subscribed.resolve(snapshot)
  await flushPromises()
  expect(store.views["30"]!.events).toEqual([stale])
  finalPage.resolve([tail])
  await pending
  expect(store.views["30"]).toMatchObject({ syncing: false, historySeq: "2", events: [fresh, tail] })
  expect(mock.call).toHaveBeenCalledWith("_deskfleet/session/history", { sessionId: "30", afterSeq: "0", limit: 1000 })
})

test("a cached tail hides a gap until the missing notification joins both sides", async () => {
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "3"
  const subscribed = deferred<typeof snapshot>()
  const cached = textChunk(3, "before")
  const missing = agentEvent(4, "input", agentInput({ acceptedSeq: "4" }))
  const late = textChunk(5, "after")
  // Older clients could save an event beyond the snapshot and a missing input.
  const { store } = cachedStore({ read: async () => ({ snapshot, events: [cached, late] }) })
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? subscribed.promise : {})
  const opening = store.open("30")
  try {
    await flushPromises()
    const view = store.views["30"]!
    expect(view.events).toEqual([cached])
    receive(agentEvent(6, "permission", agentPermission()))
    expect(view.events).toEqual([cached])
    receive(late)
    receive(missing)
    expect(view.events.map(event => event.seq)).toEqual(["3", "4", "5", "6"])
    expect(view.historySeq).toBe("0")
  } finally {
    subscribed.reject(new Error("offline"))
    await opening
  }
})

test("a disk preview can fill the wait after subscribe without replacing live state or acknowledging it", async () => {
  const disk = deferred<{ snapshot: ReturnType<typeof agentSnapshot>; events: AgentEvent[] }>()
  const page = deferred<AgentEvent[]>()
  const fresh = agentSnapshot()
  fresh.session.lastEventSeq = "1"
  fresh.session.title = "Live"
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? fresh
    : method === "_deskfleet/session/history" ? page.promise : {})
  const { store } = cachedStore({ read: () => disk.promise })
  const opening = store.open("30")
  await flushPromises()
  const stale = textChunk(1, "Cached")
  disk.resolve({ snapshot: agentSnapshot(), events: [stale] })
  await flushPromises()
  expect(store.views["30"]).toMatchObject({ loading: false, syncing: true, historySeq: "0", events: [stale], snapshot: fresh })
  const live = textChunk(1, "Live")
  page.resolve([live])
  await opening
  expect(store.views["30"]).toMatchObject({ syncing: false, historySeq: "1", events: [live] })
})

test("a disk preview cannot advance the live cursor, and a memory reopen skips empty pages", async () => {
  accelerated = true
  const { snapshot, events, reads } = pagedSession()
  const stale = events.slice(90)
  stale[0] = textChunk(91, "Cached")
  const { store } = cachedStore({ read: async () => ({ snapshot, events: stale }) })
  await store.open("30")
  expect(store.views["30"]).toMatchObject({ historySeq: "96", events: events.slice(90), error: null })
  await store.open("30")
  expect(reads).toEqual(["90"])
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual([
    "initialize", "_deskfleet/session/subscribe", "_deskfleet/session/history", "_deskfleet/session/subscribe",
  ])
})

test("opens the latest turns only, then pages two bounded ranges on demand while live commits continue", async () => {
  accelerated = true
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2020"
  snapshot.inputs = [agentInput({ acceptedSeq: "2011", state: "delivered" })]
  snapshot.turns = [{ sessionId: "30", id: "70", initialInputId: "40", dispatchCommandId: "50", startedAt: "now", runGeneration: 1, state: "running" }]
  const history = Array.from({ length: 2020 }, (_, n) => textChunk(n + 1, String(n + 1)))
  history[2010] = agentEvent(2011, "input", snapshot.inputs[0]!)
  const first = deferred<void>(), second = deferred<void>()
  const reads: string[] = []
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method !== "_deskfleet/session/history") return {}
    reads.push(params.afterSeq)
    if (params.afterSeq === "0") await first.promise
    if (params.afterSeq === "1000") await second.promise
    const offset = Number(params.afterSeq)
    // A shortened byte-limited page must not skip the rest of the range.
    return history.slice(offset, offset + (offset === 0 ? 600 : params.limit))
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  expect(reads).toEqual(["2010"])
  expect(store.views["30"]).toMatchObject({ hasEarlier: true, historyAfter: "2010", historySeq: "2020", loading: false, syncing: false, events: history.slice(2010) })
  const paging = store.pageHistory("30", "earlier")
  await flushPromises()
  expect(reads).toEqual(["2010", "0", "1000"])
  const permission = agentEvent(2021, "permission", agentPermission())
  receive(permission)
  second.resolve()
  await flushPromises()
  expect(store.views["30"]!.snapshot?.permissions).toHaveLength(1)
  expect(store.views["30"]!.events.at(-1)).toEqual(permission)
  expect(store.views["30"]!.historySeq).toBe("2021")
  first.resolve()
  expect(await paging).toBe(true)
  expect(reads).toEqual(["2010", "0", "1000", "2000", "600"])
  expect(store.views["30"]!.events.map(e => e.seq)).toEqual([...history, permission].map(e => e.seq))
  expect(store.views["30"]!.historySeq).toBe("2021")
  expect(store.views["30"]!.hasEarlier).toBe(false)
})

function pagedSession(turns = 48) {
  const snapshot = agentSnapshot()
  const events: AgentEvent[] = []
  for (let n = 0; n < turns; n++) {
    const turnId = String(n + 100)
    const input = agentInput({ id: String(n), acceptedSeq: String(events.length + 1), state: "delivered", turnId })
    const turn = { id: turnId, sessionId: "30", initialInputId: input.id, dispatchCommandId: "50", startedAt: "now", endedAt: "now", state: "completed" as const, runGeneration: 1 }
    snapshot.inputs.push(input)
    snapshot.turns.push(turn)
    events.push(agentEvent(events.length + 1, "input", input), agentEvent(events.length + 2, "turn", turn))
  }
  snapshot.session.lastEventSeq = String(events.length)
  const reads: string[] = []
  const load = vi.fn(async (afterSeq: string, limit: number) => {
    reads.push(afterSeq)
    return events.slice(Number(afterSeq), Number(afterSeq) + limit)
  })
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") {
      const fresh = structuredClone(snapshot)
      fresh.session.id = params.sessionId
      return params.sessionId === "30" ? fresh : { ...agentSnapshot(), session: { ...fresh.session, lastEventSeq: "0" } }
    }
    if (method === "_deskfleet/session/history") return load(params.afterSeq, params.limit)
    return {}
  })
  return { reads, events, load, snapshot }
}

test("a million-event uninterrupted turn opens from the checkpoint and pages from either edge without a hole", async () => {
  accelerated = ranges = true
  const { snapshot } = pagedSession(1)
  snapshot.session.lastEventSeq = "1000000"
  snapshot.turns[0]!.endedAt = undefined
  snapshot.turns[0]!.state = "running"
  const body = "a".repeat(4096)
  const requests: { afterSeq: string; limit: number; tail?: boolean }[] = []
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method !== "_deskfleet/session/history") return {}
    requests.push(params)
    const length = Math.min(50, params.limit)
    const start = Number(params.afterSeq) + (params.tail ? params.limit - length : 0)
    return Array.from({ length }, (_, i) => textChunk(start + i + 1, body))
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  const sequence = () => current.events.map(event => Number(event.seq))
  function check() {
    expect(current.events.reduce((sum, event) => sum + eventBytes(event), 0)).toBeLessThanOrEqual(readerBytes)
    const first = sequence()[0]!
    expect(sequence()).toEqual(Array.from({ length: current.events.length }, (_, i) => first + i))
    expect(current.historySeq).toBe("1000000")
  }
  expect(requests).toEqual([expect.objectContaining({ afterSeq: "999000", limit: 1000, tail: true })])
  expect(current).toMatchObject({ historyAfter: "999950", hasEarlier: true, hasLater: false, error: null })
  check()
  await store.pageHistory("30", "earlier")
  expect(sequence()).toContain(999950)
  check()
  await store.pageHistory("30", { seq: "500000" })
  expect(sequence()).toContain(500000)
  check()
  const next = sequence().at(-1)! + 1
  await store.pageHistory("30", "later")
  expect(sequence()).toContain(next)
  check()
  await store.pageHistory("30", "latest")
  expect(sequence().at(-1)).toBe(1_000_000)
  check()
})

test.each([3, 4, 5])("a short tail starting at %i restores the reply before its delivery receipt", async first => {
  accelerated = ranges = true
  const { snapshot } = pagedSession(1)
  const input = snapshot.inputs[0]!
  const events = [
    agentEvent(1, "input", { ...input, state: "pending" }),
    agentEvent(2, "input", { ...input, state: "dispatching" }),
    agentEvent(3, "acp", { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "last answer" } } }),
    agentEvent(4, "input", input),
    agentEvent(5, "turn", snapshot.turns[0]!),
  ]
  snapshot.session.lastEventSeq = "5"
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") return structuredClone(snapshot)
    if (method !== "_deskfleet/session/history") return {}
    const end = Number(params.afterSeq) + params.limit
    return events.slice(params.tail ? end === 5 ? first - 1 : Math.max(0, end - 2) : Number(params.afterSeq), end)
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  const view = store.views["30"]!
  expect(view).toMatchObject({ error: null, historySeq: "5", hasLater: false })
  expect(projectConversation(view.events, snapshot).map(entry => entry.kind)).toEqual(["input", "message", "turn"])
  receive(agentEvent(6, "session", { ...snapshot.session, lastEventSeq: "6" }))
  expect(view.events.at(-1)?.seq).toBe("6")
})

test.each(["available", "empty"])("an empty first tail page falls back to an %s forward page before advancing the cursor", async forward => {
  accelerated = ranges = true
  const { snapshot, events, load } = pagedSession(1)
  const reads: string[] = []
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method !== "_deskfleet/session/history") return {}
    reads.push(`${params.tail ? "tail" : "forward"}:${params.afterSeq}`)
    return params.tail || forward === "empty" ? [] : load(params.afterSeq, params.limit)
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  const view = store.views["30"]!
  if (forward === "empty") {
    expect(view).toMatchObject({ historySeq: "0", events: [], error: expect.stringContaining("incomplete") })
  } else {
    expect(view).toMatchObject({ historySeq: "2", events, error: null })
  }
  expect(reads).toEqual(["tail:0", "forward:0"])
})

test("a running turn opens at the latest output without serially loading all earlier pages", async () => {
  accelerated = ranges = true
  const { snapshot } = pagedSession(1)
  snapshot.session.lastEventSeq = "800"
  snapshot.turns[0]!.state = "running"
  snapshot.turns[0]!.endedAt = undefined
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? snapshot
    : method === "_deskfleet/session/history" ? [textChunk(800, "latest")] : {})
  const store = useAgentSessionsStore()
  await store.open("30")
  expect(store.views["30"]).toMatchObject({ historyAfter: "799", historySeq: "800", error: null })
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/history")).toHaveLength(1)
})

test("a failed earlier read cannot discard a verified reply or prevent retrying its prefix", async () => {
  accelerated = ranges = true
  const { snapshot, events } = pagedSession(1)
  const last = textChunk(2, "response")
  const terminal = agentEvent(3, "turn", snapshot.turns[0]!)
  snapshot.session.lastEventSeq = "3"
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") return snapshot
    if (method !== "_deskfleet/session/history") return {}
    if (params.limit === 3) return [last, terminal]
    if (params.tail) throw new Error("Earlier page unavailable")
    return [events[0]]
  })
  const store = useAgentSessionsStore()
  await store.open("30")
  const view = store.views["30"]!
  expect(view).toMatchObject({ error: null, historySeq: "3", hasEarlier: true, events: [last, terminal] })
  expect(await store.pageHistory("30", "earlier")).toBe(true)
  expect(view.events).toEqual([events[0], last, terminal])
})

test("hard byte limits apply inside one turn on open and live append", async () => {
  accelerated = true
  const { snapshot, events } = pagedSession(1)
  const body = "a".repeat(8192)
  events.splice(0, events.length, ...Array.from({ length: 600 }, (_, i) => textChunk(i + 1, body)))
  snapshot.session.lastEventSeq = "600"
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  const bytes = () => current.events.reduce((sum, event) => sum + eventBytes(event), 0)
  expect(current.historySeq).toBe("600")
  expect(bytes()).toBeLessThanOrEqual(liveBytes)
  expect(current.events[0]!.seq).toBe(String(Number(current.historyAfter) + 1))
  for (let seq = 601; seq < 1000; seq++) receive(textChunk(seq, body))
  receive(agentEvent(1000, "permission", agentPermission()))
  expect(bytes()).toBeLessThanOrEqual(liveBytes)
  expect(current.historySeq).toBe("1000")
  expect(current.events[0]!.seq).toBe(String(Number(current.historyAfter) + 1))
})

test("a byte-limited checkpoint supersedes an attached tail without stitching across a gap", async () => {
  accelerated = ranges = true
  const { snapshot, events } = pagedSession(1)
  const store = useAgentSessionsStore()
  await store.open("30")
  snapshot.session.lastEventSeq = "4"
  events.splice(2, 0, textChunk(3, "discarded"), textChunk(4, "tail"))
  const current = store.views["30"]!
  mock.call.mockImplementation(async (method, params) => method === "_deskfleet/session/subscribe" ? snapshot
    : method === "_deskfleet/session/history" ? params.tail ? events.slice(3) : events.slice(Number(params.afterSeq), Number(params.afterSeq) + params.limit) : {})
  await store.open("30")
  expect(current.events.map(event => event.seq)).toEqual(["4"])
  expect(current).toMatchObject({ historyAfter: "3", historySeq: "4", hasEarlier: true, hasLater: false })
  expect(await store.pageHistory("30", "earlier")).toBe(true)
  expect(current.events.map(event => event.seq)).toEqual(["1", "2", "3", "4"])
})

test("offline restoration requests a bounded suffix and pages a single body by sequence", async () => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "1000000"
  const events = vi.fn(async (_id: string, _after: string, _limit: number, _preview?: boolean, index = 0) =>
    [{ ...textChunk(1000000, index ? "next" : "start"), historyPart: { index, count: 2 } }])
  platformClient.agent.history = { available: () => false, list: async () => [], snapshot: async () => snapshot, events }
  try {
    const store = useAgentSessionsStore()
    mock.state("error")
    await store.open("30")
    expect(events).toHaveBeenCalledExactlyOnceWith("30", "999000", 1000, false, 0, true)
    expect(store.views["30"]).toMatchObject({ historyAfter: "999999", historySeq: "1000000" })
    expect(await store.readHistoryPart("30", "1000000", 1)).toBe("next")
    expect(events).toHaveBeenLastCalledWith("30", "999999", 1, false, 1, undefined)
  } finally { platformClient.agent.history = previous }
})

test("a transient failure reading the last of 100k events retries only the offline reader, then stops", async () => {
  vi.useFakeTimers()
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "100000"
  const list = vi.fn(async () => [snapshot.session])
  const events = vi.fn().mockResolvedValueOnce([textChunk(99999, "prior")])
    .mockRejectedValueOnce(new HttpError(503, "Unavailable")).mockResolvedValue([textChunk(100000, "latest")])
  const snapshotWithProgress = vi.fn().mockResolvedValueOnce({ snapshot, lastEventSeq: "99999" })
    .mockResolvedValue({ snapshot, lastEventSeq: "100000" })
  platformClient.agent.history = { available: () => false, list, events, snapshot: async () => snapshot, snapshotWithProgress }
  try {
    const store = useAgentSessionsStore()
    await store.open("30")
    expect(events).toHaveBeenCalledExactlyOnceWith("30", "98999", 1000, false, 0, true)
    await store.syncMetadata("30", () => true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(store.views["30"]).toMatchObject({ historySeq: "100000", error: null })
    expect(store.views["30"]?.events.at(-1)?.seq).toBe("100000")
    expect(list).toHaveBeenCalledOnce()
    expect(events).toHaveBeenCalledTimes(3)
    expect(events).toHaveBeenLastCalledWith("30", "99999", 1, false, 0, true)
  } finally { platformClient.agent.history = previous }
})

test.each([
  { through: 1, release: false },
  { through: 2, release: false },
  { through: 2, release: true },
])("an in-flight offline page preserves the last hint through $through until release=$release", async ({ through, release }) => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2"
  const first = Promise.withResolvers<AgentEvent[]>()
  const snapshotWithProgress = vi.fn().mockResolvedValueOnce({ snapshot, lastEventSeq: "1" })
    .mockResolvedValue({ snapshot, lastEventSeq: String(through) })
  const events = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue([textChunk(2, "second")])
  platformClient.agent.history = {
    available: () => false, list: async () => [snapshot.session], snapshot: async () => snapshot, snapshotWithProgress, events,
  }
  try {
    const store = useAgentSessionsStore()
    const loading = store.open("30")
    await flushPromises()
    expect(events).toHaveBeenCalledOnce()
    const hint = store.refresh("30", { background: true })
    await flushPromises()
    const duplicate = store.refresh("30", { background: true })
    await flushPromises()
    if (release) store.releaseHistory("30")
    first.resolve([textChunk(1, "first")])
    await Promise.all([loading, hint, duplicate])
    if (release) {
      expect(snapshotWithProgress).toHaveBeenCalledOnce()
      expect(events).toHaveBeenCalledOnce()
      return
    }
    const view = store.views["30"]!
    expect(view).toMatchObject({ historySeq: String(through), snapshotSeq: "2", error: null })
    expect(view.events.at(-1)?.seq).toBe(String(through))
    expect(snapshotWithProgress).toHaveBeenCalledTimes(2)
    expect(events).toHaveBeenCalledTimes(through)
  } finally { platformClient.agent.history = previous }
})

test("the active reader can catch up before a trailing scoped refresh completes", async () => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "2"
  const slow = Promise.withResolvers<typeof snapshot.session[]>()
  const list = vi.fn().mockResolvedValueOnce([snapshot.session]).mockReturnValueOnce(slow.promise)
  const snapshotWithProgress = vi.fn().mockResolvedValueOnce({ snapshot, lastEventSeq: "1" })
    .mockResolvedValue({ snapshot, lastEventSeq: "2" })
  platformClient.agent.history = {
    available: () => false, list, snapshot: async () => snapshot, snapshotWithProgress,
    events: async (_id, after) => [textChunk(Number(after) + 1, "next")],
  }
  try {
    const store = useAgentSessionsStore()
    await store.open("30")
    const first = store.refresh("30", { background: true })
    const next = store.refresh("30", { background: true })
    await flushPromises()
    expect(store.views["30"]?.historySeq).toBe("2")
    store.releaseHistory("30")
    slow.resolve([snapshot.session])
    await Promise.all([first, next])
    expect(snapshotWithProgress).toHaveBeenCalledTimes(2)
  } finally { slow.resolve([]); platformClient.agent.history = previous }
})

test.each([350, 1450])("offline history ends at the available event %i and catches up on reconnect", async available => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "1500"
  let online = false
  const events = vi.fn(async (_id: string, after: string, limit: number, _preview?: boolean, _part?: number, tail?: boolean) => {
    const end = Math.min(available, Number(after) + limit)
    const start = tail ? Math.max(end - 100, Number(after)) : Number(after)
    return Array.from({ length: Math.max(0, end - start) }, (_, i) => textChunk(start + i + 1, "offline"))
  })
  platformClient.agent.history = {
    available: () => online, list: async () => [], snapshot: async () => snapshot, events,
    snapshotWithProgress: async () => ({ snapshot, lastEventSeq: String(available) }),
  }
  try {
    const store = useAgentSessionsStore()
    mock.state("error")
    await store.open("30")
    const view = store.views["30"]!
    expect(view).toMatchObject({ historySeq: String(available), snapshotSeq: "1500", error: null })
    expect(view.events.at(-1)?.seq).toBe(String(available))
    expect(await store.pageHistory("30", available === 350 ? "fill" : "earlier")).toBe(true)
    expect(view.hasLater).toBe(false)
    expect(view.events[0]?.seq).toBe("1")
    accelerated = ranges = online = true
    mock.call.mockImplementation(async (method, params) => {
      if (method === "_deskfleet/session/subscribe") return structuredClone(snapshot)
      if (method === "_deskfleet/session/history") return Array.from({ length: params.limit }, (_, n) => textChunk(Number(params.afterSeq) + n + 1, "live"))
      return {}
    })
    await store.open("30")
    expect(view).toMatchObject({ historySeq: "1500", snapshotSeq: "1500", error: null })
    expect(view.events.at(-1)?.seq).toBe("1500")
  } finally { platformClient.agent.history = previous }
})

interface DependencyStep {
  op: string
  first: number
  draft: string
  receipt: string
  event: boolean
  publications: number
}
for (const { file, steps } of quintTraces<DependencyStep>("client_session_dependencies")) test(`Quint Session dependencies ${file}`, async () => {
  accelerated = ranges = true
  pagedSession()
  const save = deferred<void>(), lookup = deferred<AgentCommand>()
  const writePage = vi.fn(() => save.promise)
  const { store } = cachedStore({ writePage })
  mock.state("connected")
  await store.open("30")
  store.drafts["30"] = "original"
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  await expect(store.submit("30", "original", "backlog")).rejects.toThrow()
  const pending = Object.values(store.operations)[0]!
  const completed: AgentCommand = { id: "50", operationId: pending.operationId, actor, sessionId: "30", method: pending.method,
    params: pending.params, isCanonical: true, status: "completed", receivedAt: "now" }
  const peer = mock.call.getMockImplementation()!
  mock.call.mockImplementation((method, params) => method === "_deskfleet/command/get" ? lookup.promise : peer(method, params))
  const prepare = vi.fn(async () => {})
  try {
    await store.open("30")
    const view = store.views["30"]!
    for (const step of steps) {
      switch (step.op) {
        case "edit": store.drafts["30"] = "new"; break
        case "notified": receive(agentEvent(97, "command", completed)); break
        case "ack": lookup.resolve(completed); break
        case "timeout": lookup.reject(new Error("Receipt timeout")); break
        case "wheel": expect(await store.pageHistory("30", "earlier", prepare)).toBe(true); break
        case "saved": save.resolve(); break
        case "quota": save.reject(new Error("Quota")); break
        case "idle": continue
        default: throw new Error(step.op)
      }
      await flushPromises()
      expect(view.loading || view.syncing || view.error).toBeFalsy()
      expect(store.drafts["30"]).toBe(step.draft)
      expect(!!store.operations[pending.operationId]).toBe(!step.event && step.receipt !== "complete")
      expect(view.events[0]!.seq).toBe(String(step.first))
      expect(prepare).toHaveBeenCalledTimes(step.publications)
      expect(writePage).toHaveBeenCalledTimes(step.publications)
    }
  } finally { save.resolve(); lookup.reject(new Error("Closed")); await flushPromises() }
})

for (const { file, steps } of quintTraces<ReaderStep>("client_session_reader")) test(`Quint Session reader ${file}`, async () => {
  accelerated = true
  pagedSession(9)
  const store = useAgentSessionsStore()
  mock.state("connected")
  await replayReader(steps, store, mock.call)
})

for (const { file, steps } of historyTraces()) test(`Quint Session history ${file}`, async () => {
  const previous = platformClient.agent.history
  const { snapshot } = pagedSession(1)
  const first = steps[0]!
  const end = first.snapshot
  snapshot.session.lastEventSeq = String(end)
  const input = snapshot.inputs[0]!
  input.actualDelivery = "turn_start"
  const events = [
    agentEvent(1, "input", { ...input, state: "pending" }),
    agentEvent(2, "input", { ...input, state: "dispatching" }),
    ...Array.from({ length: end - 4 }, (_, i) => agentEvent(i + 3, "acp", {
      sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(end === 30 ? 46_000 : 1) } },
    })),
    agentEvent(end - 1, "input", input),
    agentEvent(end, "turn", snapshot.turns[0]!),
  ]
  for (const event of events) event.turnId = input.turnId
  const peer = historyPeer(steps, events, snapshot, receive)
  accelerated = ranges = true
  platformClient.agent.history = {
    available: peer.online, list: async () => [], snapshot: async () => snapshot,
    snapshotWithProgress: async () => ({ snapshot, lastEventSeq: String(first.available) }),
    events: async (_id, after, limit, _preview, _part, tail) => peer.read(after, limit, tail),
  }
  mock.call.mockImplementation(async (method, params) => {
    if (method === "_deskfleet/session/subscribe") return structuredClone(snapshot)
    if (method === "_deskfleet/session/history") return peer.read(params.afterSeq, params.limit, params.tail)
    return {}
  })
  try {
    const { store } = cachedStore(first.available === 0
      ? { read: async () => ({ snapshot, events: events.slice(2) }) } : {})
    if (!peer.online()) mock.state("error")
    await peer.replay(store)
  } finally { platformClient.agent.history = previous }
})

test("a Central snapshot with no events yet preserves the disk preview without acknowledging it", async () => {
  const previous = platformClient.agent.history
  const { snapshot, events } = pagedSession(2)
  const tail = events.slice(2)
  const fetch = vi.fn(async () => [])
  platformClient.agent.history = {
    available: () => false, list: async () => [], snapshot: async () => snapshot, events: fetch,
    snapshotWithProgress: async () => ({ snapshot, lastEventSeq: "0" }),
  }
  try {
    const { store } = cachedStore({ read: async () => ({ snapshot, events: tail }) })
    mock.state("error")
    await store.open("30")
    const view = store.views["30"]!
    expect(view.hasEarlier).toBe(true)
    for (const destination of ["fill", "earlier"] as const) {
      expect(await store.pageHistory("30", destination)).toBe(false)
      expect(view.pageError).toBeUndefined()
    }
    expect(view).toMatchObject({ events: tail, error: null, historySeq: "0", snapshotSeq: "4" })
    expect(fetch).not.toHaveBeenCalled()
  } finally { platformClient.agent.history = previous }
})

test("a peek and a pending attachment can recover a reply behind a short retained tail", async () => {
  const previous = platformClient.agent.history
  const { snapshot } = pagedSession(1)
  snapshot.session.lastEventSeq = "1500"
  const attached = deferred<ReturnType<typeof agentSnapshot>>()
  const input = snapshot.inputs[0]!
  const events = [
    agentEvent(1, "input", { ...input, state: "dispatching" }),
    agentEvent(2, "acp", { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } } }),
    agentEvent(3, "input", input),
    agentEvent(4, "turn", snapshot.turns[0]!),
  ]
  platformClient.agent.history = {
    parallel: () => true, available: () => true, list: async () => [], snapshot: async () => snapshot,
    snapshotWithProgress: async () => ({ snapshot, lastEventSeq: "4" }),
    events: async (_id, after, limit, preview) => preview && limit === 2 ? [] : events.slice(Number(after), Number(after) + limit).slice(-2),
  }
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? attached.promise : null)
  try {
    const store = useAgentSessionsStore()
    expect(await store.readPreview("30")).toMatchObject({ assistantReply: "reply" })
    expect((await store.readConversationPreview("30"))?.events).toEqual(events)
    const opening = store.open("30")
    await flushPromises()
    expect(store.views["30"]!.events).toEqual(events)
    expect(store.views["30"]!.historySeq).toBe("0")
    attached.reject(new Error("offline"))
    await opening
  } finally { platformClient.agent.history = previous }
})

test("remote previews retain a bounded suffix without advancing the journal", async () => {
  const previous = platformClient.agent.history
  const attached = deferred<ReturnType<typeof agentSnapshot>>()
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "1000000"
  const events = vi.fn(async () => Array.from({ length: 300 }, (_, n) => textChunk(999701 + n, "a".repeat(8192))))
  platformClient.agent.history = { parallel: () => true, available: () => true, list: async () => [], snapshot: async () => snapshot, events }
  mock.call.mockImplementation(async method => method === "_deskfleet/session/subscribe" ? attached.promise : null)
  try {
    const store = useAgentSessionsStore()
    const opening = store.open("30")
    await flushPromises()
    const current = store.views["30"]!
    expect(events).toHaveBeenCalledWith("30", "999000", 1000, true)
    expect(current.events.at(-1)?.seq).toBe("1000000")
    expect(current.events.reduce((sum, event) => sum + eventBytes(event), 0)).toBeLessThanOrEqual(liveBytes)
    expect(current.historySeq).toBe("0")
    attached.reject(new Error("offline"))
    await opening
  } finally { platformClient.agent.history = previous }
})

test("filling a mounted short viewport extends past a paged body without losing the latest turns", async () => {
  accelerated = true
  const { events } = pagedSession(9)
  // A collapsed thought can exceed the byte budget without taking up any height.
  events[7] = textChunk(8, "x".repeat(4 * 1024 * 1024))
  const store = useAgentSessionsStore()
  const root = document.createElement("div")
  const windows: string[] = []
  Object.defineProperties(root, { clientHeight: { value: 900 }, scrollHeight: { value: 900 } })
  const page = store.pageHistory
  vi.spyOn(store, "pageHistory").mockImplementation(async (id, ...args) => {
    const view = store.views[id]!
    windows.push(`${view.events[0]?.seq}-${view.events.at(-1)?.seq}`)
    if (windows.length > 3) return false // Bound a regression that would otherwise loop forever.
    return page(id, ...args)
  })
  const wrapper = mount(defineComponent({
    setup() {
      useConversationHistory(() => store.views["30"] && { view: store.views["30"], store }, ref(root), ref(true))
      return () => null
    },
  }))
  try {
    await store.open("30")
    await vi.waitFor(() => expect(store.views["30"]!.paging).toBe(false))
    expect(windows).toEqual(["13-18", "9-18", "7-18"])
    expect(store.views["30"]!.events.map(event => event.seq)).toEqual(events.map(event => event.seq))
    receive(agentEvent(19, "input", agentInput({ acceptedSeq: "19" })))
    await flushPromises()
    expect(store.views["30"]!.events.at(-1)?.seq).toBe("19")
    expect(windows).toHaveLength(3)
  } finally { wrapper.unmount() }
})

test.each(["attached", "detached"])("live selectors stay incremental while the history reader is %s", async mode => {
  vi.useFakeTimers()
  accelerated = true
  const { events } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  await store.pageHistory("30", mode === "attached" ? "earlier" : { seq: "5" })
  const current = store.views["30"]!
  const live = computed(() => store.liveEvents("30"))
  const selectUsage = createAgentUsageSelector()
  const usage = computed(() => selectUsage(live.value))
  const pending = computed(() => promotedPendingInputs(current.snapshot, live.value))
  const tail = live.value
  expect(tail).toEqual(events.slice(90))
  expect(usage.value).toBeUndefined()
  expect(pending.value).toEqual([])

  receivePreview(preview("stream", "96", 0, ["draft"]))
  await vi.advanceTimersByTimeAsync(33)
  expect(tail.at(-1)?.seq).toBe(mode === "attached" ? "97" : "96")
  receive(textChunk(97, "draft"))
  receive(agentEvent(98, "acp", { sessionId: "provider-session", update: { sessionUpdate: "usage_update", used: 100, size: 1000 } }))
  expect(usage.value?.used).toBe(100)
  const input = agentInput({ id: "new", acceptedSeq: "99" })
  receive(agentEvent(99, "input", input))
  expect(pending.value).toEqual([input])
  expect(live.value).toBe(tail)
  expect(tail.map(event => event.seq)).toEqual(["91", "92", "93", "94", "95", "96", "97", "98", "99"])
})

test.each([true, false])("pages whole turns in either direction and repairs only live gaps (history restore %s)", async capable => {
  accelerated = capable
  const { events, reads } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  expect(reads).toEqual(["90"])
  expect(current.events.map(event => event.seq)).toEqual(["91", "92", "93", "94", "95", "96"])
  for (let n = 0; n < 4; n++) expect(await store.pageHistory("30", "earlier")).toBe(true)
  expect(current.events).toHaveLength(48)
  expect(current.events[0]!.seq).toBe("43")
  expect(current.hasLater).toBe(true)
  const detached = current.events
  const live = computed(() => store.liveEvents("30"))
  expect(live.value).toEqual(events.slice(90))
  const permission = agentEvent(98, "permission", agentPermission())
  events.push(textChunk(97, "missed"), permission)
  receive(permission)
  await flushPromises()
  expect(reads.at(-1)).toBe("96")
  expect(current).toMatchObject({ historySeq: "98", snapshotSeq: "98", hasLater: true })
  expect(current.snapshot?.permissions).toHaveLength(1)
  expect(live.value).toEqual(events.slice(90))
  expect(current.events).toBe(detached)
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(current.hasLater).toBe(false)
  expect(current.events.at(-1)).toEqual(permission)
  expect(await store.pageHistory("30", { seq: "5" })).toBe(true)
  expect(current.events.map(event => event.seq)).toEqual(["3", "4", "5", "6", "7", "8"])
  expect(await store.pageHistory("30", "latest")).toBe(true)
  expect(current.events.at(-1)).toEqual(permission)
})

async function detachedAtMissingCheckpoint(mounted = false) {
  accelerated = ranges = true
  const { snapshot, events, load } = pagedSession(12)
  const store = useAgentSessionsStore()
  mock.state("connected")
  await store.open("30")
  const view = store.views["30"]!

  // The command reply arrived, but its final journal notification did not.
  if (mounted) view.readers = 1
  const session = { ...snapshot.session, lastEventSeq: "25", yolo: true }
  const missing = agentEvent(25, "session", session)
  events.push(missing)
  mock.call.mockResolvedValueOnce({ ...snapshot, session })
  await store.setYolo("30", true)
  expect(await store.pageHistory("30", "earlier")).toBe(true)
  expect(view).toMatchObject({ historySeq: "24", snapshotSeq: "25", hasLater: true })
  expect(view.events.at(-1)?.seq).toBe("24")
  load.mockClear()
  return { store, view, load, missing, snapshot }
}

test("a mounted reader can repair a checkpoint after prepending earlier turns", async () => {
  const { store, view, missing } = await detachedAtMissingCheckpoint(true)
  const previous = [...view.events]
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(view.hasLater).toBe(false)
  expect(view.events).toEqual([...previous, missing])
})

test.each(["later", "latest"] as const)("paging %s repairs a checkpoint ahead of the last notification", async target => {
  const { store, view, load, missing } = await detachedAtMissingCheckpoint()
  const first = view.events[0]
  expect(await store.pageHistory("30", target)).toBe(true)
  expect(load.mock.calls).toEqual([["24", 1]])
  expect(view).toMatchObject({ historySeq: "25", snapshotSeq: "25", hasLater: false })
  expect(view.events.at(-1)).toEqual(missing)
  if (target === "later") expect(view.events[0]).toBe(first)
})

test.each(["reverse", "leave", "jump"] as const)("a delayed checkpoint repair respects a later %s", async action => {
  const { store, view, load, missing } = await detachedAtMissingCheckpoint()
  const original = view.events
  const repair = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(repair.promise)
  let active = true
  const edge = store.pageHistory("30", "later", undefined, () => active)
  await flushPromises()
  if (action === "reverse") active = false
  if (action === "leave") await store.open("31")
  const jump = action === "jump" && store.pageHistory("30", "latest")
  repair.resolve([missing])
  expect(await edge).toBe(false)
  expect(load.mock.calls).toEqual([["24", 1]])
  if (jump) {
    expect(await jump).toBe(true)
    expect(view.events.at(-1)).toEqual(missing)
  } else {
    expect(view.events).toBe(original)
    expect(view.hasLater).toBe(true)
    expect(view.paging).toBe(false)
  }
})

test("a notification overtaking the checkpoint read unblocks the page and retires its late error", async () => {
  const { store, view, load, missing } = await detachedAtMissingCheckpoint()
  const repair = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(repair.promise)
  const edge = store.pageHistory("30", "later")
  await flushPromises()
  receive(missing)
  await flushPromises()
  const attached = !view.hasLater
  repair.reject(new Error("late error"))
  expect(await edge).toBe(true)
  expect(attached).toBe(true)
  expect(view.events.at(-1)).toEqual(missing)
  expect(view.error).toBeNull()
})

test("a missing checkpoint event leaves the page retryable without attaching across the gap", async () => {
  const { store, view, load, missing } = await detachedAtMissingCheckpoint()
  const original = view.events
  load.mockRejectedValueOnce(new Error("read failed"))
  expect(await store.pageHistory("30", "later")).toBe(false)
  expect(view.events).toBe(original)
  expect(view).toMatchObject({ historySeq: "24", hasLater: true, error: null, pageError: { direction: "later" } })
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(view.events.at(-1)).toEqual(missing)
})

test("a page repair restarted after a projected control keeps its failure retryable", async () => {
  const { store, view, load, missing, snapshot } = await detachedAtMissingCheckpoint()
  const repair = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(repair.promise)
  const edge = store.pageHistory("30", "later")
  await flushPromises()

  // The gap contains a projected permission. Its replacement checkpoint
  // already covers another message that the reader still needs to fetch.
  const permission = agentPermission()
  permission.request.toolCall.title = "p".repeat(100_000)
  receive(agentEvent(27, "input", agentInput()))
  snapshot.permissions = [permission]
  snapshot.session.lastEventSeq = "28"
  const last = textChunk(28, "during recovery")
  load.mockResolvedValueOnce([agentEvent(26, "permission", permission)])
    .mockRejectedValueOnce(new Error("read failed"))
    .mockResolvedValueOnce([last])
  repair.resolve([missing])
  expect(await edge).toBe(false)
  expect(view).toMatchObject({ historySeq: "27", snapshotSeq: "28", hasLater: true, error: null, pageError: { direction: "later" } })
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(view.events.at(-1)?.seq).toBe("27")
  expect(view.hasLater).toBe(true)
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(view.hasLater).toBe(false)
  expect(view.events.at(-1)).toEqual(last)
})

test("a detached replica keeps its advertised end until a new checkpoint is available", async () => {
  const previous = platformClient.agent.history
  const { events, snapshot, load } = pagedSession()
  snapshot.session.lastEventSeq = "97"
  platformClient.agent.history = {
    available: () => false, list: async () => [], snapshot: async () => snapshot,
    snapshotWithProgress: async () => ({ snapshot, lastEventSeq: "96" }),
    events: async (_id, after, limit) => events.slice(Number(after), Number(after) + limit),
  }
  try {
    const store = useAgentSessionsStore()
    await store.open("30")
    const view = store.views["30"]!
    await store.pageHistory("30", "earlier")
    expect(view).toMatchObject({ hasLater: true, historySeq: "96", retainedThrough: "96", snapshotSeq: "97" })
    mock.state("connected")
    expect(await store.pageHistory("30", "latest")).toBe(true)
    expect(load).not.toHaveBeenCalled()
    expect(view.events.at(-1)?.seq).toBe("96")
  } finally { platformClient.agent.history = previous }
})

test("a backlog receipt inside the previous answer is never a restore or search boundary", async () => {
  accelerated = true
  const { snapshot, reads } = pagedSession(12)
  for (const index of [6, 9]) {
    snapshot.turns[index - 1]!.endedAt = "2026-12-01T00:00:02.000Z"
    snapshot.inputs[index]!.createdAt = "2026-12-01T00:00:01.000Z"
    snapshot.turns[index]!.startedAt = "2026-12-01T00:00:03.000Z"
  }
  const store = useAgentSessionsStore()
  await store.open("30")
  // Turn ten was queued mid-way through turn nine.
  expect(reads).toEqual(["16"])
  const batches: string[] = []
  await store.scanHistory("30", events => { batches.push(events[0]!.seq); return true })
  // Turn seven was queued mid-way through turn six.
  expect(batches).toEqual(["1", "15"])
})

test.each([600, 1800])("reaching the other edge of a %i px page supersedes a slow prepend", async height => {
  accelerated = true
  pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  await store.pageHistory("30", { seq: "80" })
  const view = store.views["30"]!
  const last = view.events.at(-1)!.seq
  const root = document.createElement("div")
  Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { value: height } })
  const slow = deferred<void>()
  const prepare = vi.fn().mockReturnValueOnce(slow.promise)
  let history!: ReturnType<typeof useConversationHistory>
  const wrapper = mount(defineComponent({
    setup() {
      history = useConversationHistory(() => ({ view, store, prepare }), ref(root), ref(false))
      return () => null
    },
  }))
  try {
    const earlier = history.page("earlier")
    await flushPromises()
    expect(prepare).toHaveBeenCalledTimes(1)
    history.edge("later", new WheelEvent("wheel", { deltaY: 120 }))
    if (height > 600) {
      expect(prepare).toHaveBeenCalledTimes(1)
      root.scrollTop = height - 600
      history.edge("later")
    }
    await flushPromises()
    expect(view.events.some(event => Number(event.seq) === Number(last) + 1)).toBe(true)
    expect(view.paging).toBe(false)
    const newer = view.events
    slow.resolve()
    expect(await earlier).toBe(false)
    expect(view.events).toBe(newer)
    expect(view.pageError).toBeUndefined()
  } finally { slow.resolve(); wrapper.unmount() }
})

test.each(["reversal", "resize", "reversal after resize"])("a %s while paging within one row preserves the reader's intent", async change => {
  accelerated = true
  pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  const view = store.views["30"]!
  const original = view.events
  const root = document.createElement("div")
  let height = 4000
  Object.defineProperties(root, { clientHeight: { value: 600 }, scrollHeight: { get: () => height } })
  let history!: ReturnType<typeof useConversationHistory>
  const wrapper = mount(defineComponent({
    setup() {
      history = useConversationHistory(() => ({
        view, store, prepare: async () => {
          if (change !== "reversal") height += 200
          root.scrollTop = 200
          history.edge("later")
          if (change === "reversal after resize") {
            root.scrollTop = 350
            history.edge("later")
          }
        },
      }), ref(root), ref(false))
      return () => null
    },
  }))
  try {
    store.setHistoryAnchor("30", original[0]!.seq)
    expect(await history.page("earlier")).toBe(change === "resize")
    expect(view.paging).toBe(false)
    expect(root.scrollTop).toBe(change === "reversal after resize" ? 350 : 200)
    if (change === "resize") expect(view.events[0]!.seq).toBe("79")
    else expect(view.events).toBe(original)
    expect(view.pageError).toBeUndefined()
    expect(view.hasEarlier).toBe(true)
  } finally { wrapper.unmount() }
})

test("paging earlier keeps the prepared paged response and the turns below the anchor", async () => {
  accelerated = ranges = true
  const { snapshot, events, load } = pagedSession(4)
  events.length = 0
  for (const [index, turn] of snapshot.turns.entries()) {
    const input = snapshot.inputs[index]!
    const start = events.length + 1
    input.acceptedSeq = String(start)
    const answer = textChunk(start + 1, index === 0 ? "x".repeat(100_000) : "latest")
    events.push(...[agentEvent(start, "input", input), answer, agentEvent(start + 2, "turn", turn)]
      .map(event => ({ ...event, turnId: turn.id })))
  }
  snapshot.session.lastEventSeq = String(events.length)
  load.mockResolvedValueOnce(events.slice(3))
  const store = useAgentSessionsStore()
  await store.open("30")
  const view = store.views["30"]!
  expect(view.events).toEqual(events.slice(3))
  store.setHistoryAnchor("30", "4")
  let prepared: readonly AgentEvent[] = []
  expect(await store.pageHistory("30", "earlier", async page => { prepared = page })).toBe(true)
  expect(prepared[1]?.historyPart?.count).toBeGreaterThan(1)
  expect(view.events.map(event => event.seq)).toEqual(events.map(event => event.seq))
  expect(view.events).toEqual(prepared)
  expect(view.hasEarlier).toBe(false)
  expect(view.hasLater).toBe(false)
})

test("paging cannot skip a turn larger than the byte budget in either direction, even in a short Session", async () => {
  accelerated = true
  const { events } = pagedSession(8)
  events[8] = textChunk(9, "x".repeat(4 * 1024 * 1024))
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  const visible = () => current.events.map(event => event.seq)
  expect(visible()).toEqual(["11", "12", "13", "14", "15", "16"])
  await store.pageHistory("30", "earlier")
  expect(visible()).toEqual(["9", "10"])
  await store.pageHistory("30", "earlier")
  expect(visible()).toEqual(events.slice(0, 8).map(event => event.seq))
  await store.pageHistory("30", "later")
  expect(visible()).toEqual(["9", "10"])
  await store.pageHistory("30", "later")
  expect(visible()).toEqual(["11", "12", "13", "14", "15", "16"])
  expect(current.hasLater).toBe(false)
  await store.pageHistory("30", { seq: "9" })
  expect(visible()).toEqual(["9", "10"])
  await store.pageHistory("30", { seq: "8" })
  expect(visible()).toEqual(["7", "8"])
  store.setHistoryAnchor("30", "7")
  await store.pageHistory("30", "later")
  expect(visible()).toEqual(["7", "8", "9", "10"])
})

test("scans complete chunks without moving the reader, cancels promptly and restores a detached page after printing", async () => {
  accelerated = true
  const { events, reads } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  await store.pageHistory("30", { seq: "15" })
  const current = store.views["30"]!
  const previous = current.events
  const scan: AgentEvent[] = []
  await store.scanHistory("30", page => { scan.push(...page); return false })
  expect(scan).toEqual(events.slice(0, 12))
  expect(reads).toEqual(["90", "12", "0"])
  expect(current.events).toBe(previous)
  expect(await store.pageHistory("30", "all")).toBe(true)
  expect(current.events).toEqual(events)
  receive(agentEvent(97, "permission", agentPermission()))
  expect(current.events).toEqual(events)
  store.finishPrint("30")
  expect(current.events).toBe(previous)
  expect(current.hasLater).toBe(true)
  expect(current.historySeq).toBe("97")
})

function sessionWithLiveTrim() {
  const { snapshot, events, load } = pagedSession(73)
  snapshot.inputs.length = snapshot.turns.length = 48
  snapshot.session.lastEventSeq = "96"
  // Twenty-five new turns evict even the first turn received after opening.
  const advance = () => { for (const event of events.slice(96)) receive(event) }
  return { events, load, advance }
}

test("a mounted reader grows in both directions while the live and released windows stay bounded", async () => {
  accelerated = true
  const { events } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  current.readers = 1
  for (let first = 78; first >= -6; first -= 12) {
    expect(await store.pageHistory("30", "earlier")).toBe(true)
    expect(current.events).toEqual(events.slice(Math.max(first, 0)))
    expect(current.hasLater).toBe(false)
  }
  expect(current.hasEarlier).toBe(false)
  expect(store.liveEvents("30")).toEqual(events.slice(90))
  expect(await store.readConversationPreview("30")).toMatchObject({ events: events.slice(90), hasEarlier: true })
  expect(await store.pageHistory("30", { seq: "1" })).toBe(true)
  expect(current.events).toEqual(events.slice(0, 4))
  for (let last = 16; last <= 100; last += 12) {
    expect(await store.pageHistory("30", "later")).toBe(true)
    expect(current.events).toEqual(events.slice(0, last))
    expect(current.hasEarlier).toBe(false)
  }
  expect(current.hasLater).toBe(false)
  current.readers = 2
  store.releaseHistory("30")
  expect(current.events).toEqual(events.slice(0, 100))
  current.readers = 0
  store.releaseHistory("30")
  expect(current.events).toEqual(events.slice(48))
  expect(current.hasEarlier).toBe(true)
  expect(store.liveEvents("30")).toEqual(events.slice(90))
})

test.each(["earlier", "later"] as const)("a mounted reader never replaces a split response while paging %s", async direction => {
  accelerated = true
  const { snapshot, events } = pagedSession(1)
  const body = "a".repeat(8192)
  events.splice(0, events.length, ...Array.from({ length: 480 }, (_, index) => textChunk(index + 1, body)))
  snapshot.session.lastEventSeq = String(events.length)
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  current.readers = 1
  if (direction === "later") expect(await store.pageHistory("30", { seq: "1" })).toBe(true)
  for (let n = 0; n < 8 && current.events.length < events.length; n++) {
    const previous = current.events.length
    expect(await store.pageHistory("30", direction)).toBe(true)
    const added = direction === "earlier" ? current.events.slice(0, -previous) : current.events.slice(previous)
    expect(added.length).toBeGreaterThan(0)
    expect(added.reduce((sum, event) => sum + eventBytes(event), 0)).toBeLessThanOrEqual(readerBytes)
    const expected = direction === "earlier" ? events.slice(-current.events.length) : events.slice(0, current.events.length)
    expect(current.events.map(event => event.seq)).toEqual(expected.map(event => event.seq))
  }
  expect(current.events).toHaveLength(events.length)
  expect(current.hasEarlier).toBe(false)
  expect(current.hasLater).toBe(false)
})

test("a prepend racing a live trim and preview keeps the growing display attached", async () => {
  accelerated = true
  vi.useFakeTimers()
  const { events, advance } = sessionWithLiveTrim()
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  current.readers = 1
  store.setHistoryAnchor("30", "91")
  expect(await store.pageHistory("30", "earlier", async () => {
    advance()
    receivePreview(preview("stream", "146", 0, ["draft"]))
    await vi.advanceTimersByTimeAsync(33)
  })).toBe(true)
  expect(current.hasLater).toBe(false)
  expect(current.historyAfter).toBe("98")
  expect(current.events.slice(0, -1)).toEqual(events.slice(78))
  expect(current.events.at(-1)?.seq).toBe("147")
  expect(store.liveEvents("30").slice(0, -1)).toEqual(events.slice(98))
  receive(textChunk(147, "draft"))
  await vi.advanceTimersByTimeAsync(33)
  expect(current.historySeq).toBe("147")
  expect(current.events).toHaveLength(events.length - 78 + 1)
})

test("a mounted reader keeps every event when one repair exceeds the live journal", async () => {
  accelerated = true
  const { events } = sessionWithLiveTrim()
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  current.readers = 1
  await store.pageHistory("30", "earlier")
  receive(events.at(-1)!)
  await vi.waitFor(() => expect(current.historySeq).toBe("146"))
  expect(current.hasLater).toBe(false)
  expect(current.events).toEqual(events.slice(78))
  expect(store.liveEvents("30")).toEqual(events.slice(98))
})

test("printing across a journal gap restores a mounted reader and resumes forward paging", async () => {
  accelerated = true
  const { events, advance } = sessionWithLiveTrim()
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  current.readers = 1
  await store.pageHistory("30", "earlier")
  expect(await store.pageHistory("30", "all")).toBe(true)
  advance()
  store.finishPrint("30")
  expect(current.hasLater).toBe(true)
  expect(current.events).toEqual(events.slice(78, 96))
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(current.events).toEqual(events.slice(78, 108))
})

test("a mounted reader can page across a skipped checkpoint without losing its existing transcript", async () => {
  accelerated = ranges = true
  const { snapshot, events } = pagedSession(1)
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  current.readers = 1
  snapshot.session.lastEventSeq = "4"
  events.push(textChunk(3, "missing"), textChunk(4, "tail"))
  mock.call.mockImplementation(async (method, params) => method === "_deskfleet/session/subscribe" ? snapshot
    : method === "_deskfleet/session/history" ? params.tail ? events.slice(3) : events.slice(Number(params.afterSeq), Number(params.afterSeq) + params.limit) : {})
  await store.open("30")
  expect(current.events).toEqual(events.slice(0, 2))
  expect(current).toMatchObject({ historyAfter: "3", historySeq: "4", hasEarlier: false, hasLater: true })
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(current.events).toEqual(events)
  expect(current.hasLater).toBe(false)
})

test.each([false, true])("printing across a live trim keeps a contiguous reader (anchored %s)", async anchored => {
  accelerated = true
  const { events, advance } = sessionWithLiveTrim()
  const store = useAgentSessionsStore()
  await store.open("30")
  await store.pageHistory("30", "earlier")
  const current = store.views["30"]!
  expect(current.events).toEqual(events.slice(78, 96))
  if (anchored) store.setHistoryAnchor("30", "81")
  expect(await store.pageHistory("30", "all")).toBe(true)
  const live = computed(() => store.liveEvents("30"))
  expect(live.value).toEqual(events.slice(90, 96))
  advance()
  expect(current.historyAfter).toBe("98")
  expect(live.value).toEqual(events.slice(98))
  store.finishPrint("30")
  expect(current.hasLater).toBe(anchored)
  expect(current.events).toEqual(anchored ? events.slice(78, 96) : events.slice(98))
  if (anchored) {
    expect(await store.pageHistory("30", "later")).toBe(true)
    expect(current.events).toEqual(events.slice(78, 108))
  }
})

test("a page overtaken by a live trim can still load the missing turns", async () => {
  accelerated = true
  const { events, load, advance } = sessionWithLiveTrim()
  const store = useAgentSessionsStore()
  await store.open("30")
  const delayed = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(delayed.promise)
  const paging = store.pageHistory("30", "earlier")
  await flushPromises()
  advance()
  delayed.resolve(events.slice(78, 90))
  expect(await paging).toBe(true)
  const current = store.views["30"]!
  expect(current.hasLater).toBe(true)
  expect(current.events).toEqual(events.slice(78, 96))
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(current.events).toEqual(events.slice(78, 108))
})

test("print includes the streaming text once even if it commits during the scan", async () => {
  accelerated = true
  vi.useFakeTimers()
  const { events } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  receivePreview(preview("stream", "96", 0, ["in progress"]))
  await vi.advanceTimersByTimeAsync(33)
  const current = store.views["30"]!
  const chunk = textChunk(97, "in progress")
  expect(current.events.at(-1)).toEqual(chunk)
  expect(current.historySeq).toBe("96")
  const printing = store.pageHistory("30", "all")
  receive(chunk)
  const permission = agentEvent(98, "permission", agentPermission())
  receive(permission)
  expect(await printing).toBe(true)
  expect(current.events).toEqual([...events, chunk])
  store.finishPrint("30")
  expect(current.events).toEqual([...events.slice(90), chunk, permission])
})

test("Session previews follow the current response while the reader is detached", async () => {
  accelerated = true
  vi.useFakeTimers()
  pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  await store.pageHistory("30", { seq: "3" })
  receive(agentEvent(97, "acp", {
    sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Latest response" } },
  }))
  await vi.advanceTimersByTimeAsync(33)
  expect(store.views["30"]!.hasLater).toBe(true)
  expect(await store.readPreview("30")).toMatchObject({ assistantReply: "Latest response" })
})

test("readConversationPreview loads snapshot and recent events without mutating views or releasing active history", async () => {
  accelerated = ranges = true
  pagedSession()
  const store = useAgentSessionsStore()
  mock.state("connected")
  await store.open("30")
  const activeBefore = store.views["30"]!.events.length
  const otherSnapshot = agentSnapshot()
  otherSnapshot.session.id = "31"
  otherSnapshot.session.lastEventSeq = "2"
  otherSnapshot.inputs = [agentInput({ id: "in-31", sessionId: "31", acceptedSeq: "1", content: [{ type: "text", text: "Hello from 31" }] })]
  const otherEvents = [
    { ...agentEvent(1, "input", otherSnapshot.inputs[0]!), sessionId: "31" },
    { ...agentEvent(2, "acp", { sessionId: "provider-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply from 31" } } }), sessionId: "31" },
  ]
  mock.call.mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe("_deskfleet/session/subscribe")
    expect(params).toEqual({ sessionId: "31" })
    return otherSnapshot
  }).mockImplementationOnce(async (method: string, params: Record<string, unknown>) => {
    expect(method).toBe("_deskfleet/session/history")
    expect(params).toMatchObject({ sessionId: "31", afterSeq: "0", limit: 2, pageBytes: 256 * 1024, tail: true })
    return otherEvents
  })
  const preview = await store.readConversationPreview("31")
  expect(preview).toMatchObject({ hasEarlier: false })
  expect(preview?.snapshot.session.id).toBe("31")
  expect(preview?.events).toHaveLength(2)
  expect(store.views["31"]).toBeUndefined()
  expect(store.views["30"]!.events.length).toBe(activeBefore)
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/unsubscribe"))
    .toEqual([["_deskfleet/session/unsubscribe", { sessionId: "31" }]])
})

test("a sidebar peek reads the bounded tail of retained history and reports the omitted prefix", async () => {
  const previous = platformClient.agent.history
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "3"
  const events = vi.fn(async () => [textChunk(3, "latest")])
  platformClient.agent.history = { available: () => false, list: async () => [], snapshot: async () => snapshot, events }
  try {
    const store = useAgentSessionsStore()
    const preview = await store.readConversationPreview("30")
    expect(events).toHaveBeenCalledExactlyOnceWith("30", "0", 3, false, 0, true)
    expect(preview?.events.map(event => event.seq)).toEqual(["3"])
    expect(preview?.hasEarlier).toBe(true)
    expect(store.views["30"]).toBeUndefined()
  } finally { platformClient.agent.history = previous }
})

test("late subscribe and page completions cannot replace a new visit or start a second restore", async () => {
  accelerated = true
  const { events, reads, load, snapshot } = pagedSession()
  const delayed = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(delayed.promise)
  const store = useAgentSessionsStore()
  const first = store.open("30")
  await flushPromises()
  expect(load).toHaveBeenCalledOnce()
  const oldReply = deferred<ReturnType<typeof agentSnapshot>>()
  const currentReply = deferred<ReturnType<typeof agentSnapshot>>()
  store.releaseHistory("30")
  mock.call.mockReturnValueOnce(oldReply.promise)
  const second = store.open("30")
  await flushPromises()
  store.releaseHistory("30")
  mock.call.mockReturnValueOnce(currentReply.promise)
  const third = store.open("30")
  await flushPromises()
  delayed.resolve(events.slice(90))
  const old = agentSnapshot()
  old.session.title = "Previous visit"
  oldReply.resolve(old)
  await Promise.all([first, second])
  expect(store.views["30"]!.snapshot).toBeNull()
  expect(store.views["30"]!.events).toEqual([])
  const permission = agentEvent(97, "permission", agentPermission())
  receive(permission)
  await flushPromises()
  expect(load).toHaveBeenCalledOnce()
  currentReply.resolve(snapshot)
  await third
  expect(reads).toEqual(["90"])
  expect(store.views["30"]).toMatchObject({ historySeq: "97", snapshotSeq: "97", error: null })
  expect(store.views["30"]!.events.at(-1)).toEqual(permission)
})

test("reopening a retained Session clears the previous reader's page error", async () => {
  accelerated = true
  const { load } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  const view = store.views["30"]!
  load.mockRejectedValueOnce(new Error("Page unavailable"))
  expect(await store.pageHistory("30", "earlier")).toBe(false)
  expect(view.pageError).toEqual({ message: "Page unavailable", direction: "earlier" })
  await store.open("31")
  await store.open("30")
  expect(store.views["30"]).toBe(view)
  expect(view.pageError).toBeUndefined()
})

test("a failed page retains the old reader, and release ignores a late retry", async () => {
  accelerated = true
  const { events, load } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  const current = store.views["30"]!
  const previous = current.events
  load.mockRejectedValueOnce(new Error("Page unavailable"))
  expect(await store.pageHistory("30", "earlier")).toBe(false)
  expect(current).toMatchObject({ pageError: { message: "Page unavailable", direction: "earlier" }, error: null, historySeq: "96" })
  expect(current.events).toBe(previous)
  const pending = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(pending.promise)
  const retry = store.pageHistory("30", "earlier")
  await flushPromises()
  store.releaseHistory("30")
  pending.resolve(events.slice(78, 90))
  expect(await retry).toBe(false)
  expect(current.events).toBe(previous)
  expect(current.paging).toBe(false)
})

test("a stuck or failed receipt lookup cannot withhold a contiguous history window", async () => {
  accelerated = ranges = true
  pagedSession()
  const store = useAgentSessionsStore()
  mock.state("connected")
  await store.open("30")
  mock.call.mockRejectedValueOnce(new Error("Lost response"))
  await expect(store.submit("30", "first", "backlog")).rejects.toThrow("Lost response")
  const normal = mock.call.getMockImplementation()!
  const pending = deferred<AgentCommand>()
  mock.call.mockImplementation((method, params) => method === "_deskfleet/command/get" ? pending.promise : normal(method, params))
  await store.open("30")
  const view = store.views["30"]!
  expect(view).toMatchObject({ historySeq: "96", syncing: false, error: null })
  expect(await store.pageHistory("30", "earlier")).toBe(true)
  pending.reject(new Error("Receipt timeout"))
  await flushPromises()
  expect(view.error).toBeNull()
  expect(await store.pageHistory("30", "earlier")).toBe(true)
  expect(Object.values(store.operations)).toHaveLength(1)
})

test("online paging bypasses a stalled cache and publishes before persistence", async () => {
  accelerated = true
  const { reads, events } = pagedSession()
  const read = deferred<AgentEvent[]>(), write = deferred<void>()
  const writePage = vi.fn(() => write.promise)
  const { store } = cachedStore({ readPage: () => read.promise, writePage })
  mock.state("connected")
  await store.open("30")
  const prepare = vi.fn(async () => {})
  expect(await store.pageHistory("30", "earlier", prepare)).toBe(true)
  expect(reads).toEqual(["90", "78"])
  expect(writePage).toHaveBeenCalledOnce()
  expect(prepare).toHaveBeenCalledOnce()
  expect(store.views["30"]!.events[0]!.seq).toBe("79")
  read.resolve(events.slice(78, 90))
  write.reject(new Error("Quota"))
  await flushPromises()
  expect(prepare).toHaveBeenCalledOnce()
  expect(store.views["30"]!.pageError).toBeUndefined()
})

test("concurrent deletes share a receipt and retry the same id after a lost response", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  const lost = deferred<null>()
  mock.call.mockReturnValueOnce(lost.promise)
  const results = Promise.allSettled([store.remove("30"), store.remove("30")])
  lost.reject(new Error("Lost response"))
  expect((await results).map(result => result.status)).toEqual(["rejected", "rejected"])
  const deletes = () => mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/delete")
  expect(deletes()).toHaveLength(1)
  await expect(store.restore("30")).rejects.toThrow("Lost response")
  expect(mock.call.mock.calls.some(([method]) => method === "_deskfleet/session/restore")).toBe(false)
  expect(deletes()).toHaveLength(1)
  await store.remove("30")
  expect(deletes()).toEqual([deletes()[0], deletes()[0]])
  expect(store.views["30"]).toBeUndefined()
})

test("paging and search reuse cached history locally without overwriting the live tail", async () => {
  accelerated = true
  const { events, reads } = pagedSession()
  const cached = events.slice()
  cached[94] = textChunk(95, "Stale overlapping event")
  const readPage = vi.fn(async (_id: string, after: string, through: string): Promise<AgentEvent[] | undefined> =>
    cached.slice(Number(after), Number(through)))
  const { store } = cachedStore({ readPage })
  await store.open("30")
  mock.call.mockClear()
  const scan: AgentEvent[] = []
  await store.scanHistory("30", page => { scan.push(...page); return true })
  expect(scan).toEqual(events)
  expect(readPage).toHaveBeenLastCalledWith("30", "84", "90")
  expect(await store.pageHistory("30", { seq: "81" })).toBe(true)
  expect(store.views["30"]!.hasLater).toBe(true)
  expect(await store.pageHistory("30", "later")).toBe(true)
  expect(store.views["30"]!.events).toEqual(events.slice(78))
  expect(store.liveEvents("30")).toEqual(events.slice(90))
  expect(await store.pageHistory("30", "all")).toBe(true)
  store.finishPrint("30")
  expect(store.views["30"]!.events).toEqual(events.slice(78))
  expect(mock.call).not.toHaveBeenCalled()
  readPage.mockResolvedValueOnce(undefined)
  expect(await store.pageHistory("30", "earlier")).toBe(true)
  expect(reads).toEqual(["90", "66"])
  expect(store.views["30"]!.events).toEqual(events.slice(66))
  expect(store.views["30"]!.historyAfter).toBe("90")
})

test("new turns trim an attached cached prefix without promoting it to live history", async () => {
  accelerated = true
  const { snapshot, events } = pagedSession(25)
  const arrivals = events.splice(42)
  snapshot.inputs.length = snapshot.turns.length = 21
  snapshot.session.lastEventSeq = "42"
  const { store } = cachedStore({ readPage: async (_, after, end) => events.slice(Number(after), Number(end)) })
  await store.open("30")
  for (let n = 0; n < 3; n++) await store.pageHistory("30", "earlier")
  expect(store.views["30"]!.events).toEqual(events)
  for (const event of arrivals) receive(event)
  expect(store.views["30"]!.events).toEqual(events.slice(2).concat(arrivals))
  expect(store.liveEvents("30")).toEqual(events.slice(36).concat(arrivals))
  expect(store.views["30"]!.historyAfter).toBe("36")
})

test("releases old inactive journals without losing drafts, live decisions or starting hidden backfills", async () => {
  accelerated = true
  const { reads } = pagedSession()
  const store = useAgentSessionsStore()
  await store.open("30")
  store.drafts["30"] = "unsent"
  receive(agentEvent(97, "permission", agentPermission()))
  for (const id of ["31", "32", "33"]) await store.open(id)
  expect(store.views["30"]!.events).toEqual([])
  expect(store.views["30"]!.snapshot?.permissions).toHaveLength(1)
  expect(store.drafts["30"]).toBe("unsent")
  receive(agentEvent(98, "permission", agentPermission({ state: "cancelled" })))
  expect(store.views["30"]!.snapshot?.permissions).toHaveLength(0)
  expect(store.views["30"]!.events).toEqual([])
  expect(reads).toEqual(["90"])
  await store.open("30")
  expect(reads).toEqual(["90", "90"])
})

test("a live event arriving while the subscribe reply decodes cannot start a second restore", async () => {
  accelerated = true
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "1"
  const attached = deferred<typeof snapshot>()
  const first = textChunk(1, "committed")
  const live = agentEvent(2, "permission", agentPermission())
  mock.call.mockImplementation(async method => {
    if (method === "_deskfleet/session/subscribe") return attached.promise
    if (method === "_deskfleet/session/history") return [first]
    return {}
  })
  const { store } = cachedStore({ read: async () => ({ snapshot: structuredClone(snapshot), events: [textChunk(1, "cached")] }) })
  const opening = store.open("30")
  await flushPromises()
  receive(live)
  await flushPromises()
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual(["initialize", "_deskfleet/session/subscribe"])
  attached.resolve(snapshot)
  await opening
  expect(mock.call.mock.calls.map(([method]) => method)).toEqual(["initialize", "_deskfleet/session/subscribe", "_deskfleet/session/history"])
  expect(store.views["30"]).toMatchObject({ historySeq: "2", snapshotSeq: "2", events: [first, live] })
})

test("late cache reads cannot overwrite a live snapshot or revive a deleted conversation", async () => {
  const cached = deferred<{ snapshot: ReturnType<typeof agentSnapshot>; events: AgentEvent[] } | undefined>()
  const { store, persistence } = cachedStore({ read: () => cached.promise })
  await store.open("30")
  await store.remove("30")
  cached.resolve({ snapshot: agentSnapshot(), events: [] })
  await flushPromises()
  expect(store.views["30"]).toBeUndefined()
  expect(persistence.remove).toHaveBeenCalledWith("30")
})

test("only durable contiguous history is persisted, without streaming previews", async () => {
  vi.useFakeTimers()
  const { store, persistence } = cachedStore()
  await store.open("30")
  mock.notification({ method: "_deskfleet/session/preview", params: preview("stream", "0", 0, ["uncommitted"]) })
  await vi.advanceTimersByTimeAsync(1000)
  expect(store.views["30"]!.events).toHaveLength(1)
  expect(persistence.write).toHaveBeenCalledWith("30", { snapshot: agentSnapshot(), events: [] })
})

test.each([false, true])("an unresolved live gap never enters the display or cache (detached %s)", async detached => {
  vi.useFakeTimers()
  accelerated = ranges = true
  const { events, load } = pagedSession()
  const { store, persistence } = cachedStore()
  await store.open("30")
  if (detached) await store.pageHistory("30", { seq: "3" })
  await vi.advanceTimersByTimeAsync(1000)
  const repair = deferred<AgentEvent[]>()
  load.mockReturnValueOnce(repair.promise)
  const missing = textChunk(97, "earlier")
  const control = agentEvent(98, "permission", agentPermission())
  receive(control)
  receivePreview(preview("next", "98", 0, ["preview"]))
  await vi.advanceTimersByTimeAsync(1000)
  const saved = () => vi.mocked(persistence.write).mock.lastCall![1].events.map(event => event.seq)
  const committed = events.slice(90).map(event => event.seq)
  expect(saved()).toEqual(committed)
  expect(store.liveEvents("30").map(event => event.seq)).toEqual(committed)
  if (detached) {
    // A late notification can close the gap while the read is still in flight.
    receive(missing)
    await vi.advanceTimersByTimeAsync(33)
    const jump = store.pageHistory("30", "latest")
    await flushPromises()
    expect(store.views["30"]!.hasLater).toBe(false)
    expect(await jump).toBe(true)
  }
  repair.resolve([missing])
  await vi.advanceTimersByTimeAsync(1000)
  expect(saved()).toEqual([...committed, "97", "98"])
  expect(store.liveEvents("30").at(-1)?.seq).toBe("99")
})

test("persisted history keeps repaired ordering and uses committed events instead of previews", async () => {
  vi.useFakeTimers()
  const { store, persistence } = cachedStore()
  await store.open("30")
  const first = textChunk(1, "first")
  const second = textChunk(2, "second")
  receive(second)
  receive(first)
  await vi.advanceTimersByTimeAsync(33)
  mock.notification({ method: "_deskfleet/session/preview", params: preview("stream", "2", 0, ["draft", "pending"]) })
  await vi.advanceTimersByTimeAsync(33)
  const third = textChunk(3, "draft")
  receive(third)
  await vi.advanceTimersByTimeAsync(1000)
  const saved = vi.mocked(persistence.write).mock.lastCall![1]
  expect(saved.events).toEqual([first, second, third])
  expect(saved.events[2]).toBe(third)
  expect(saved.snapshot.session.lastEventSeq).toBe("3")
  expect(store.views["30"]!.events).toHaveLength(4)
})

test("yolo mode delegates to daemon on create and setYolo and projects snapshot state", async () => {
  const store = useAgentSessionsStore()
  await store.open("30")
  expect(store.sessions["30"]?.yolo).toBeFalsy()

  const enabledSnapshot = agentSnapshot()
  enabledSnapshot.session = { ...enabledSnapshot.session, lastEventSeq: "1", yolo: true }
  mock.call.mockResolvedValueOnce(enabledSnapshot)
  await store.setYolo("30", true)
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/yolo", expect.objectContaining({ sessionId: "30", enabled: true }))
  expect(store.sessions["30"]?.yolo).toBe(true)

  const disabledSnapshot = agentSnapshot()
  disabledSnapshot.session = { ...disabledSnapshot.session, lastEventSeq: "2", yolo: false }
  mock.call.mockResolvedValueOnce(disabledSnapshot)
  await store.setYolo("30", false)
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/yolo", expect.objectContaining({ sessionId: "30", enabled: false }))
  expect(store.sessions["30"]?.yolo).toBe(false)

  store.draftYolo = true
  const createdSnapshot = agentSnapshot()
  createdSnapshot.session = { ...createdSnapshot.session, id: "31", yolo: true }
  mock.call.mockResolvedValueOnce(createdSnapshot)
  await store.create("20", "YOLO session", "worktree", "codex")
  expect(mock.call).toHaveBeenLastCalledWith("_deskfleet/session/create", expect.objectContaining({ yolo: true }))
  expect(store.draftYolo).toBe(false)
  expect(store.sessions["31"]?.yolo).toBe(true)
})

test("unsubscribes idle cold Sessions, downgrades active cold Sessions to control-only, and detaches when work settles", async () => {
  accelerated = true
  pagedSession()
  const store = useAgentSessionsStore()
  mock.state("connected")
  const unsubscribes = () => mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/unsubscribe")

  // Idle Session 30 detaches completely once evicted by 31, 32, 33.
  await store.open("30")
  for (const id of ["31", "32", "33"]) await store.open(id)
  expect(unsubscribes()).toEqual([["_deskfleet/session/unsubscribe", { sessionId: "30" }]])

  // Reopening 30 re-subscribes; evicting while a permission is pending keeps control-only until resolved.
  mock.call.mockClear()
  await store.open("30")
  receive(agentEvent(97, "permission", agentPermission()))
  for (const id of ["34", "35", "36"]) await store.open(id)
  expect(unsubscribes()).toEqual([
    ["_deskfleet/session/unsubscribe", { sessionId: "31" }],
    ["_deskfleet/session/unsubscribe", { sessionId: "32" }],
    ["_deskfleet/session/unsubscribe", { sessionId: "33" }],
    ["_deskfleet/session/unsubscribe", { sessionId: "30", mode: "transcript" }],
  ])

  // Once the pending permission settles, cold Session 30 upgrades to a full unsubscribe.
  mock.call.mockClear()
  receive(agentEvent(98, "permission", agentPermission({ state: "cancelled" })))
  expect(store.views["30"]!.snapshot?.permissions).toHaveLength(0)
  expect(unsubscribes()).toEqual([["_deskfleet/session/unsubscribe", { sessionId: "30" }]])
})

test("unsubscribes deleted Sessions and clears tracked subscriptions across reconnects", async () => {
  const store = useAgentSessionsStore()
  mock.state("connected")
  await store.open("30")
  await store.remove("30")
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/unsubscribe")).toEqual([
    ["_deskfleet/session/unsubscribe", { sessionId: "30" }],
  ])

  mock.call.mockClear()
  await store.open("31")
  mock.state("error", "Agent connection closed")
  mock.state("connected")
  for (const id of ["32", "33", "34"]) await store.open(id)
  // Session 31 was never subscribed on the replacement connection.
  expect(mock.call.mock.calls.filter(([method]) => method === "_deskfleet/session/unsubscribe")).toEqual([])
})
