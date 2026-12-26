import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentEvent } from "@deskfleet/protocol/agent"
import { expect } from "vitest"
import { flushPromises } from "@vue/test-utils"
import type { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { projectConversation } from "../services/agent-conversation.ts"

interface Step {
  op: string
  phase: string
  available: number
  cursor: number
  snapshot: number
  first: number
  detached: boolean
}

// Normal renderer tests need no Quint installation. Preflight generates a
// fresh directory and checks its contents before starting this suite.
export function historyTraces(directory = process.env.DESKFLEET_HISTORY_TRACES) {
  if (!directory) return []
  return readdirSync(directory).filter(file => file.endsWith(".itf.json")).map(file => {
    const { states } = JSON.parse(readFileSync(join(directory, file), "utf8"), (_, value) =>
      value?.["#bigint"] === undefined ? value : Number(value["#bigint"]))
    const steps = states.map((state: { r: Step }) => state.r) as Step[]
    if (steps.length < 2 || steps[0]?.op !== "init") throw new Error(`Invalid history trace ${file}`)
    return { file, steps: steps.slice(1) }
  })
}

// Only transport and persisted data are fixtures. Each pending page is
// delivered at the corresponding model transition, including empty replies.
export function historyPeer(steps: Step[], events: AgentEvent[]) {
  const opening = steps[0]!
  let available = opening.available
  let controlled = opening.op === "open" && available > 0
  let pending: { end: number; tail: boolean; resolve: (events: AgentEvent[]) => void } | undefined
  function read(after: string, limit: number, tail = false): Promise<AgentEvent[]> {
    const end = Number(after) + limit
    if (pending || end > available) throw new Error(`Unexpected page (${after}, ${end}] through ${available}`)
    if (controlled) return new Promise(resolve => { pending = { end, tail, resolve } })
    const page = events.slice(Number(after), end)
    return Promise.resolve(tail && opening.op === "long" ? page.slice(-2) : page)
  }

  async function replay(store: ReturnType<typeof useAgentSessionsStore>) {
    const id = "30"
    let loading: Promise<void> | undefined
    for (const step of steps) {
      const before = store.views[id]?.events
      switch (step.op) {
        case "open":
        case "long":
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
        case "earlier":
        case "later":
        case "fill": {
          const adjacent = step.op === "earlier" ? Number(before![0]!.seq) - 1 : Number(before!.at(-1)!.seq) + 1
          if (step.op === "later") store.setHistoryAnchor(id, "1")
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
      expect(!!pending, `outstanding page after ${step.op}`).toBe(reading)
      expect(!!view.hasLater).toBe(step.detached)
      if (step.phase === "error") expect(view.error).toContain("incomplete")
      else expect(view.error).toBeNull()
      if (step.phase === "preview") expect(view.events).toEqual(events.slice(2))
      if (step.phase !== "ready") continue
      const seqs = view.events.map(event => Number(event.seq))
      expect(seqs).toEqual(seqs.map((_, i) => seqs[0]! + i))
      if (!step.detached) expect(seqs.at(-1)).toBe(step.cursor)
      if (step.snapshot === 5 || step.detached) expect(seqs[0]).toBe(step.first)
      const rows = projectConversation(view.events, view.snapshot!)
      const message = rows.findIndex(entry => entry.kind === "message")
      expect(message).toBeGreaterThanOrEqual(0)
      expect(rows.slice(message).some(entry => entry.kind === "input")).toBe(false)
      if (seqs[0]! <= 2) expect(rows[0]?.kind).toBe("input")
    }
  }
  return { read, replay, online: () => available === events.length }
}
