import { quintTraces } from "../../../../scripts/quint-traces.ts"
import type { AgentEvent, AgentInput, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import { expect } from "vitest"
import { flushPromises } from "@vue/test-utils"
import type { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { projectConversation } from "../services/agent-conversation.ts"
import { agentEvent } from "./agent.ts"

interface Step {
  op: string
  phase: string
  available: number
  cursor: number
  snapshot: number
  first: number
  last: number
}

export const historyTraces = () => quintTraces<Step>("client_session_history")

function completedTurn(input: AgentInput, turn: AgentTurn, text: string) {
  const start = Number(input.acceptedSeq)
  const answer = agentEvent(start + 1, "acp", {
    sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
  })
  return [agentEvent(start, "input", input), answer, agentEvent(start + 2, "turn", turn)]
    .map(event => ({ ...event, turnId: turn.id }))
}

function pairedTurns(snapshot: AgentSnapshot) {
  snapshot.inputs.push({ ...snapshot.inputs[0]!, id: "1", turnId: "101", acceptedSeq: "4" })
  snapshot.turns.push({ ...snapshot.turns[0]!, id: "101", initialInputId: "1" })
  return snapshot.turns.flatMap((turn, index) =>
    completedTurn(snapshot.inputs[index]!, turn, index ? "latest" : "x".repeat(100_000)))
}

// Only transport and persisted data are fixtures. Each pending page is
// delivered at the corresponding model transition, including empty replies.
export function historyPeer(steps: Step[], source: AgentEvent[], snapshot: AgentSnapshot, receive: (event: AgentEvent) => void) {
  const opening = steps[0]!
  const events = opening.op === "anchored" ? pairedTurns(snapshot) : source
  let available = opening.available
  let controlled = opening.op === "open" && available > 0
  let pending: { end: number; tail: boolean; resolve: (events: AgentEvent[]) => void } | undefined
  let repair: PromiseWithResolvers<AgentEvent[]> | undefined
  const repairReads: number[] = []
  let subsequentReads = 0
  function read(after: string, limit: number, tail = false): Promise<AgentEvent[]> {
    const end = Number(after) + limit
    if (pending || end > available) throw new Error(`Unexpected page (${after}, ${end}] through ${available}`)
    if (repair && after === "6") {
      repairReads.push(limit)
      return repair.promise
    }
    if (repair && after === "9") {
      subsequentReads++
      if (subsequentReads === 1) throw new Error("Next repair failed")
    }
    if (controlled) return new Promise(resolve => { pending = { end, tail, resolve } })
    const page = events.slice(Number(after), end)
    if (tail && opening.op === "anchored") return Promise.resolve(page.slice(-3))
    return Promise.resolve(tail && opening.op === "long" ? page.slice(-2) : page)
  }

  async function replay(store: ReturnType<typeof useAgentSessionsStore>) {
    const id = "30"
    let loading: Promise<void> | undefined
    let reader: Promise<boolean> | undefined
    let superseded: Promise<boolean> | undefined
    let active = true, settled = false
    for (const step of steps) {
      const before = store.views[id]?.events
      switch (step.op) {
        case "open":
        case "long":
        case "anchored":
        case "reconnect":
          available = step.available
          loading = store.open(id)
          break
        case "page":
        case "empty":
        case "recover":
        case "missing": {
          if (!pending) throw new Error(`Expected a page request before ${step.op}`)
          const request = pending
          pending = undefined
          expect(request.tail).toBe(step.op === "page" || step.op === "empty")
          request.resolve(step.op === "empty" || step.op === "missing" ? [] : events.slice(step.first - 1, request.end))
          break
        }
        case "buffer": {
          const input = { ...snapshot.inputs[1]!, id: "2", turnId: "102", acceptedSeq: "7" }
          const turn = { ...snapshot.turns[1]!, id: input.turnId, initialInputId: input.id }
          const live = completedTurn(input, turn, "live answer")
          events.push(...live)
          available = events.length
          repair = Promise.withResolvers<AgentEvent[]>()
          for (const event of live.slice(1)) receive(event)
          await flushPromises()
          break
        }
        case "live":
          receive(events[6]!)
          await flushPromises()
          expect(!!store.views[id]!.paging).toBe(false)
          if (reader) expect(await reader).toBe(true)
          if (superseded) expect(await superseded).toBe(false)
          break
        case "new_error": {
          const input = { ...snapshot.inputs[0]!, id: "3", turnId: "103", acceptedSeq: "10" }
          const turn = { ...snapshot.turns[0]!, id: input.turnId, initialInputId: input.id }
          events.push(...[agentEvent(10, "input", input), agentEvent(11, "turn", turn)]
            .map(event => ({ ...event, turnId: turn.id })))
          available = events.length
          receive(events[10]!)
          await flushPromises()
          break
        }
        case "late_success":
        case "late_error":
          if (step.op === "late_success") repair!.resolve(events.slice(6, 7))
          else repair!.reject(new Error("Late repair failure"))
          await flushPromises()
          expect(store.views[id]!.events).toBe(before)
          settled = true
          break
        case "gap":
          store.setHistoryAnchor(id, before![0]!.seq)
          expect(await store.pageHistory(id, "earlier")).toBe(true)
          break
        case "latest":
          expect(await store.pageHistory(id, "latest")).toBe(true)
          break
        case "wait":
        case "jump":
          superseded = reader
          reader = store.pageHistory(id, step.op === "jump" ? "latest" : "later", undefined, () => active)
          await flushPromises()
          expect(store.views[id]!.events).toBe(before)
          expect(store.views[id]!.paging).toBe(true)
          break
        case "reverse":
          active = false
          break
        case "fail":
        case "repair": {
          const success = step.op === "repair" && active
          if (step.op === "fail") repair!.reject(new Error("Repair unavailable"))
          else repair!.resolve(events.slice(6, 7))
          expect(await reader).toBe(success)
          if (superseded) expect(await superseded).toBe(false)
          if (!success) expect(store.views[id]!.events).toBe(before)
          expect(store.views[id]!.paging).toBe(false)
          settled = true
          break
        }
        case "retry":
          repair = undefined
          await store.open(id)
          break
        case "earlier":
        case "later":
        case "fill": {
          const adjacent = step.op === "earlier" ? Number(before![0]!.seq) - 1 : Number(before!.at(-1)!.seq) + 1
          if (step.op === "later") store.setHistoryAnchor(id, "1")
          if (opening.op === "anchored") store.setHistoryAnchor(id, before![0]!.seq)
          expect(await store.pageHistory(id, step.op)).toBe(step.op !== "fill")
          if (step.op !== "fill") expect(store.views[id]!.events.some(e => Number(e.seq) === adjacent)).toBe(true)
          break
        }
        case "idle": break
        default: throw new Error(`Unknown history transition ${step.op}`)
      }
      const reading = step.phase === "tail" || step.phase === "forward"
      if (reading) await flushPromises()
      else {
        controlled = false
        await loading
      }
      const view = store.views[id]!
      expect(view.pageError).toBeUndefined()
      expect(view.snapshotSeq).toBe(String(step.snapshot))
      expect(view.historySeq).toBe(String(step.cursor))
      if (repair) expect(repairReads).toEqual([3])
      expect(!!pending, `outstanding page after ${step.op}`).toBe(reading)
      const gap = ["gap", "waiting", "jumping", "reversed", "failed"].includes(step.phase)
      expect(!!view.hasLater).toBe(gap || step.last < step.cursor)
      if (step.phase === "error") expect(view.error).toContain("incomplete")
      else if (step.phase === "failed") expect(view.error).toBe("Repair unavailable")
      else if (step.phase === "new_error" || step.phase === "retryable") {
        expect(view.error).toBe("Next repair failed")
        expect(subsequentReads).toBe(1)
      } else expect(view.error).toBeNull()
      if (step.phase === "preview") expect(view.events).toEqual(events.slice(2))
      if (step.cursor === 0) continue
      const seqs = view.events.map(event => Number(event.seq))
      expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i))
      expect([seqs[0], seqs.at(-1)]).toEqual([step.first, step.last])
      const rows = projectConversation(view.events, view.snapshot!)
      if (opening.op === "anchored") {
        if (step.first === 1) expect(view.events[1]?.historyPart?.count).toBeGreaterThan(1)
        expect(rows.map(entry => entry.kind)).toEqual(Array.from({ length: seqs.length / 3 }, () => ["input", "message", "turn"]).flat())
        continue
      }
      const message = rows.findIndex(entry => entry.kind === "message")
      expect(message).toBeGreaterThanOrEqual(0)
      expect(rows.slice(message).some(entry => entry.kind === "input")).toBe(false)
      if (seqs[0]! <= 2) expect(rows[0]?.kind).toBe("input")
    }
    // A sampled trace can end while the reader is waiting for event 7.
    if (repair && !settled) {
      active = false
      repair.resolve(events.slice(6, 7))
      await reader
      await superseded
      await flushPromises()
    }
  }
  return { read, replay, online: () => available === events.length }
}
