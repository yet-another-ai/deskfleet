import type { AgentEvent } from "@deskfleet/protocol/agent"
import { expect, test } from "vitest"
import { shallowRef } from "vue"
import { agentEvent, agentInput, agentSnapshot } from "../test/agent.ts"
import { stageHistory } from "./agent-history.ts"
import { useAgentSessionJournal } from "./agent-sessions-journal.ts"
import type { AgentSessionView } from "./agent-sessions-shared.ts"

// Measure independently of the journal's internal byte accounting. The
// fixture itself never holds the entire conversation.
test("M01 a 100,000-event turn stays within 8 MiB during live commits and paging", () => {
  const snapshot = agentSnapshot()
  snapshot.inputs.push(agentInput({ state: "delivered" }))
  snapshot.turns.push({
    id: "70", sessionId: "30", runGeneration: 1, initialInputId: "40",
    dispatchCommandId: "60", startedAt: "now", state: "running",
  })
  const view: AgentSessionView = {
    snapshot, events: [], historySeq: "0", snapshotSeq: "0", loading: false, error: null,
  }
  const journal = useAgentSessionJournal({
    views: shallowRef({ "30": view }), sessions: shallowRef({ "30": snapshot.session }), view: () => view,
    deletedSessions: new Set(), retainedDisplays: new Set(), optimisticInputs: shallowRef({}),
    updateSession() {}, commandReceived() {}, configurationEventReceived() {}, snapshotAdvanced() {},
    cold: new Set(), anchors: new Map(), isDisposed: () => false, readHistory: async () => {},
  })
  const staged = new Map<string, AgentEvent>()
  const sizes = new WeakMap<AgentEvent, number>()
  function serialized(events: Iterable<AgentEvent>) {
    let total = 2
    for (const event of events) {
      const size = sizes.get(event) ?? JSON.stringify(event).length * 2 + 2
      sizes.set(event, size)
      total += size
    }
    return total
  }
  const chunk = "x".repeat(105)
  for (let start = 1; start <= 100_000; start += 500) {
    const page = Array.from({ length: 500 }, (_, index) => agentEvent(start + index, "acp", {
      sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } },
    }))
    stageHistory(staged, page, "tail")
    for (const event of page) journal.eventReceived(event)
    journal.flushDisplay()
    expect(serialized(view.events) + serialized(staged.values())).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(view.events.at(-1)?.seq).toBe(String(start + 499))
  }
  expect(view.historySeq).toBe("100000")
  expect(staged.has("100000")).toBe(true)
  expect(view.hasEarlier).toBe(true)
}, 30_000)
