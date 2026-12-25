import type { AgentEvent } from "@deskfleet/protocol/agent"
import { afterEach, expect, test, vi } from "vitest"
import { shallowRef } from "vue"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import { fetchRange } from "./agent-history.ts"
import { eventBytes, fitHistoryPage, stagingBytes, turnEdges } from "./agent-history-turns.ts"
import { useAgentHistoryWindow } from "./agent-history-window.ts"
import type { AgentSessionView } from "./agent-sessions-shared.ts"

function history(cached = false) {
  const snapshot = agentSnapshot()
  const events = Array.from({ length: 30 }, (_, index) => {
    const id = String(index + 1)
    const input = agentInput({ id, acceptedSeq: id, state: "delivered" })
    snapshot.inputs.push(input)
    snapshot.turns.push({ id, initialInputId: id, sessionId: "30", dispatchCommandId: id, startedAt: "now", runGeneration: 1, state: "completed" })
    return agentEvent(index + 1, "input", input)
  })
  snapshot.session.lastEventSeq = "30"
  const view: AgentSessionView = {
    snapshot, events: events.slice(6), historyAfter: "6", historySeq: "30", snapshotSeq: "30",
    loading: false, error: null, hasEarlier: true,
  }
  const page = vi.fn(async () => events.slice(0, 6))
  const writePage = vi.fn(async () => {})
  const showTail = vi.fn((_id: string, tail?: AgentEvent[]) => { view.events = tail ?? events.slice(6) })
  const reader = useAgentHistoryWindow({
    views: shallowRef({ "30": view }), anchors: new Map(),
    journal: { ordered: () => events.slice(6), journalTail: () => events.at(-1)!.seq, previewAfter: () => [], showTail },
    cache: { readPage: async () => cached ? events.slice(0, 6) : undefined, writePage },
    range: (id, active) => ({ id, active, committed: new Map(), staged: new Map(), page }),
  })
  return { reader, view, events, snapshot, page, writePage, showTail }
}

afterEach(() => { vi.unstubAllGlobals() })

test.each(["head", "tail"] as const)("late small events cannot bridge an evicted %s page boundary", async direction => {
  const staged = new Map<string, AgentEvent>()
  const delayed = Promise.withResolvers<void>()
  // The preferred half alone exceeds 2 MiB. Each individual reply fits
  // under 256 KiB. The other half has small events that fit the remainder.
  const largeFirst = direction === "head"
  const reading = fetchRange({
    id: "30", active: () => true, committed: new Map(), staged,
    async page({ afterSeq }) {
      const after = Number(afterSeq)
      const large = (after < 1000) === largeFirst
      if (!large) await delayed.promise
      return Array.from({ length: 200 }, (_, n) => agentEvent(after + n + 1, "acp", {
        sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(large ? 900 : 10) } },
      }))
    },
  }, "0", "2000", true, direction)
  await vi.waitFor(() => expect(staged.has(largeFirst ? "1" : "2000")).toBe(true))
  delayed.resolve()
  await reading
  const keys = [...staged.keys()].map(Number).sort((a, b) => a - b)
  expect(keys.length).toBeLessThan(1000)
  expect(keys.at(-1)! - keys[0]! + 1).toBe(keys.length)
  expect(largeFirst ? keys[0] : keys.at(-1)).toBe(largeFirst ? 1 : 2000)
  expect([...staged.values()].reduce((size, event) => size + eventBytes(event), 0)).toBeLessThanOrEqual(stagingBytes)
})

function onYield(run: () => void) {
  let now = 0
  vi.spyOn(performance, "now").mockImplementation(() => now += 3)
  vi.stubGlobal("scheduler", { postTask: async () => run() })
}

test.each([false, true])("cancelling while assembling a page never publishes or saves a partial range (cached %s)", async cached => {
  const { reader, view, page, writePage } = history(cached)
  const previous = view.events
  onYield(() => reader.cancelPages("30"))
  expect(await reader.pageHistory("30", "earlier")).toBe(false)
  expect(page).toHaveBeenCalledTimes(cached ? 0 : 1)
  expect(writePage).not.toHaveBeenCalled()
  expect(view.events).toBe(previous)
  expect(view.paging).toBe(false)
})

test("sizing a cold page yields before serializing the rest of a cancelled turn", async () => {
  const { snapshot, events } = history()
  let active = true
  onYield(() => { active = false })
  const boundaries = new Set(turnEdges(snapshot, "30"))
  const stringify = vi.spyOn(JSON, "stringify")
  const result = await fitHistoryPage(boundaries, events, false, () => active)
  expect(result).toEqual([])
  expect(stringify).toHaveBeenCalledWith(events.at(-1))
  expect(stringify).not.toHaveBeenCalledWith(events[0])
})

test("a moved anchor and a new commit during preparation both survive the final page swap", async () => {
  const { reader, view, events, showTail } = history()
  const prepared: string[] = []
  const loaded = await reader.pageHistory("30", "earlier", async page => {
    prepared.push(page.at(-1)!.seq)
    if (prepared.length === 1) {
      reader.setHistoryAnchor("30", "30")
      events.push(agentEvent(31, "input", agentInput({ acceptedSeq: "31" })))
      view.historySeq = view.snapshotSeq = "31"
    }
  })
  expect(loaded).toBe(true)
  expect(prepared).toEqual(["24", "30"])
  expect(showTail).toHaveBeenCalledOnce()
  expect(view.events).toEqual(events)
})
