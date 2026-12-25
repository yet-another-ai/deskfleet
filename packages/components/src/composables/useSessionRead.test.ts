import { flushPromises } from "@vue/test-utils"
import { effectScope, nextTick, reactive, ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { AgentSessionView } from "../stores/agent-sessions.ts"
import { agentSnapshot } from "../test/agent.ts"
import { deferred } from "../test/desktop-media.ts"
import { useSessionRead } from "./useSessionRead.ts"

const service = reactive({
  state: "connected",
  sessions: {} as Record<string, AgentSessionView["snapshot"] extends infer S ? S extends { session: infer R } ? R : never : never>,
  views: {} as Record<string, AgentSessionView>,
  lastMarkedUnread: {} as Record<string, { seq: string; token: number }>,
  markRead: vi.fn<(id: string, throughSeq: string) => Promise<void>>(),
})
vi.mock("../stores/agent-sessions.ts", () => ({ useAgentSessionsStore: () => service }))
const scopes: ReturnType<typeof effectScope>[] = []
function setup() {
  const scope = effectScope()
  scopes.push(scope)
  const sessionId = ref("30")
  scope.run(() => useSessionRead(sessionId))
  return { scope, sessionId }
}
function view(completedSeq = "5"): AgentSessionView {
  const snapshot = agentSnapshot()
  snapshot.session.lastCompletedSeq = completedSeq
  return { snapshot, events: [], loading: false, error: null, historySeq: completedSeq, snapshotSeq: completedSeq }
}
function visibility(state: DocumentVisibilityState) {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state)
  document.dispatchEvent(new Event("visibilitychange"))
}
beforeEach(() => {
  service.state = "connected"
  service.views = { "30": view(), "31": view("7") }
  service.sessions = { "30": service.views["30"]!.snapshot!.session, "31": service.views["31"]!.snapshot!.session }
  service.lastMarkedUnread = {}
  service.markRead.mockReset().mockResolvedValue(undefined)
  visibility("visible")
})
afterEach(() => { for (const scope of scopes.splice(0)) scope.stop() })

test("a live completion is not read while browsing older pages or printing an entire Session", async () => {
  const current = service.views["30"]!
  current.hasLater = true
  setup()
  await flushPromises()
  current.printing = true
  current.hasLater = false
  await flushPromises()
  current.printing = false
  current.historyAfter = "5"
  await flushPromises()
  expect(service.markRead).not.toHaveBeenCalled()
  current.historyAfter = "3"
  await flushPromises()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
})

test("acknowledges loaded completion once and observes later results while open", async () => {
  setup()
  await flushPromises()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
  service.views["30"]!.snapshot!.session.lastReadSeq = "5"
  service.views["30"]!.historySeq = "6"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledTimes(1)
  service.views["30"]!.snapshot!.session.lastCompletedSeq = "9"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledTimes(1)
  service.views["30"]!.historySeq = "10"
  await nextTick()
  expect(service.markRead).toHaveBeenLastCalledWith("30", "9")
})

test("waits for complete history without loading errors", async () => {
  const current = service.views["30"]!
  current.loading = true
  current.historySeq = "3"
  setup()
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  current.loading = false
  current.error = "History is incomplete"
  current.historySeq = "5"
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  current.error = null
  await nextTick()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
})

test("leaves hidden windows and offline history unread until visible and connected", async () => {
  visibility("hidden")
  setup()
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  service.state = "idle"
  visibility("visible")
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  service.state = "connected"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
})

test("late history for a previous route or retained machine cannot mark it read", async () => {
  service.views["30"]!.loading = true
  const { sessionId, scope } = setup()
  sessionId.value = "31"
  await nextTick()
  service.views["30"]!.loading = false
  await nextTick()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("31", "7")
  scope.stop()
  service.views["31"]!.snapshot!.session.lastCompletedSeq = "10"
  service.views["31"]!.historySeq = "10"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledTimes(1)
})

test("an explicit unread mark for the displayed completion is kept until the conversation is opened again", async () => {
  service.views["30"]!.snapshot!.session.lastReadSeq = "5"
  service.views["31"]!.snapshot!.session.lastReadSeq = "7"
  const { sessionId } = setup()
  await flushPromises()
  expect(service.markRead).not.toHaveBeenCalled()
  service.views["30"]!.snapshot!.session.lastReadSeq = "4"
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  sessionId.value = "31"
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  sessionId.value = "30"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
  service.views["30"]!.snapshot!.session.lastCompletedSeq = "9"
  service.views["30"]!.historySeq = "9"
  await nextTick()
  expect(service.markRead).toHaveBeenLastCalledWith("30", "9")
})

test("leaving for a session without a displayed completion opens this conversation again", async () => {
  service.views["30"]!.snapshot!.session.lastReadSeq = "5"
  service.views["31"]!.loading = true
  const { sessionId } = setup()
  await flushPromises()
  service.views["30"]!.snapshot!.session.lastReadSeq = "4"
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
  sessionId.value = "31"
  await nextTick()
  sessionId.value = "30"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
})

test("hiding the open conversation keeps an explicit unread mark", async () => {
  service.views["30"]!.snapshot!.session.lastReadSeq = "5"
  setup()
  await flushPromises()
  service.views["30"]!.snapshot!.session.lastReadSeq = "4"
  visibility("hidden")
  await nextTick()
  visibility("visible")
  await nextTick()
  expect(service.markRead).not.toHaveBeenCalled()
})

test("history progress does not duplicate an in-flight acknowledgement", async () => {
  const response = deferred<void>()
  service.markRead.mockReturnValueOnce(response.promise)
  setup()
  service.views["30"]!.historySeq = "6"
  await nextTick()
  expect(service.markRead).toHaveBeenCalledTimes(1)
  response.reject(new Error("Connection lost"))
  await flushPromises()
  expect(service.markRead).toHaveBeenCalledTimes(1)
})

test("marking the open session unread while syncing or scrolled up does not bounce back to read when the latest completion settles", async () => {
  const current = service.views["30"]!
  current.snapshot!.session.lastReadSeq = "5"
  service.views["31"]!.snapshot!.session.lastReadSeq = "7"
  current.syncing = true
  current.hasLater = true
  const { sessionId } = setup()
  await flushPromises()
  expect(service.markRead).not.toHaveBeenCalled()

  // Local markUnread updates lastMarkedUnread and rewinds lastReadSeq before syncing/paging settles.
  service.lastMarkedUnread["30"] = { seq: "5", token: 1 }
  current.snapshot!.session.lastReadSeq = "4"
  current.snapshot!.session.markedUnreadSeq = "5"
  current.syncing = false
  current.hasLater = false
  await flushPromises()
  expect(service.markRead).not.toHaveBeenCalled()

  // Leaving and opening the conversation again acknowledges the manual unread mark.
  sessionId.value = "31"
  await nextTick()
  sessionId.value = "30"
  await flushPromises()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
})

test("opening a session whose stale cache lacked markedUnreadSeq still acknowledges it once sync completes", async () => {
  const current = service.views["30"]!
  current.snapshot!.session.lastReadSeq = "5"
  current.syncing = true
  setup()
  await flushPromises()
  expect(service.markRead).not.toHaveBeenCalled()

  // Daemon sync delivers a prior manual unread mark from another device while syncing.
  current.snapshot!.session.lastReadSeq = "4"
  current.snapshot!.session.markedUnreadSeq = "5"
  current.syncing = false
  await flushPromises()
  expect(service.markRead).toHaveBeenCalledExactlyOnceWith("30", "5")
})
