import { client } from "@deskfleet/client/platform"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import { flushPromises } from "@vue/test-utils"
import { expect, vi } from "vitest"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { agentEvent, agentSnapshot } from "./agent.ts"

export interface SessionProgressStep {
  op: string
  phase: string
  through: number
  cursor: number
  checkpoints: number
  attempts: number
  other: boolean
  failedTail: boolean
}

async function replayOffline(steps: SessionProgressStep[]) {
  const snapshot = agentSnapshot()
  const { session } = snapshot
  session.lastEventSeq = "2"
  const events = [1, 2].map(seq => agentEvent(seq, "acp", {
    sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(seq) } },
  }))
  const checkpoint = Promise.withResolvers<void>()
  const page = Promise.withResolvers<void>()
  const reads: string[] = []
  let through = 1, checkpoints = 0, failPage = false
  const list = vi.fn(async () => [session])
  client.agent.history = {
    available: () => false, list, snapshot: async () => snapshot,
    snapshotWithProgress: async () => {
      const lastEventSeq = String(through)
      if (++checkpoints === 1) await checkpoint.promise
      if (checkpoints > 4) throw new Error("Repeated checkpoint without a new hint or transient failure")
      return { snapshot, lastEventSeq }
    },
    events: async (_id, after, limit) => {
      reads.push(after)
      if (reads.length === 1) await page.promise
      if (failPage) { failPage = false; throw new HttpError(503, "Unavailable") }
      return events.slice(Number(after), Number(after) + limit)
    },
  }
  const store = useAgentSessionsStore()
  const refresh = () => store.refresh(session.id, { background: true })
  const pending: Promise<void>[] = []
  try {
    for (const step of steps) {
      const before = list.mock.calls.length
      switch (step.op) {
        case "open": pending.push(store.open(session.id)); break
        case "publish": through = step.through; break
        case "hint": pending.push(refresh()); break
        case "checkpoint": checkpoint.resolve(); break
        case "page":
          page.resolve()
          await Promise.all(pending)
          break
        case "later": await refresh(); break
        case "failTail":
          failPage = true
          await store.syncMetadata(session.id, () => true)
          break
        case "leave": store.releaseHistory(session.id); break
        case "retryTail":
        case "quiet": await vi.advanceTimersByTimeAsync(30_000); break
        default: throw new Error(`Unknown offline transition ${step.op}`)
      }
      await flushPromises()
      if (step.op === "quiet" || step.op === "retryTail") expect(list).toHaveBeenCalledTimes(before)
      expect(checkpoints).toBe(step.checkpoints)
      expect(reads).toEqual(step.phase === "checkpoint" ? [] : ["0", ...(step.failedTail ? ["1"] : []), ...(step.cursor === 2 ? ["1"] : [])])
      if (step.cursor) {
        const view = store.views[session.id]!
        expect(view).toMatchObject({ historySeq: String(step.cursor), snapshotSeq: "2", error: step.failedTail && step.cursor === 1 ? "Unavailable" : null })
        expect(view.events.map(event => event.seq)).toEqual(events.slice(0, step.cursor).map(event => event.seq))
      }
    }
  } finally {
    checkpoint.resolve()
    page.resolve()
    await Promise.all(pending)
  }
}

async function replayRetry(steps: SessionProgressStep[]) {
  const { session } = agentSnapshot()
  const first = Promise.withResolvers<never>()
  const requests: string[] = []
  client.agent.history = {
    available: () => true, snapshot: async () => agentSnapshot(), events: async () => [],
    list: async options => {
      const id = options?.sessionId
      requests.push(options?.background && id ? id : "unexpected scope")
      if (requests.length === 1) return first.promise
      return [{ ...session, id: id!, lastEventSeq: "2" }]
    },
  }
  const store = useAgentSessionsStore()
  store.sessions[session.id] = { ...session, lastEventSeq: "1" }
  const refresh = (id: string) => store.refresh(id, { background: true })
  let pending: Promise<void> | undefined
  for (const step of steps) {
    switch (step.op) {
      case "request": pending = refresh(session.id); break
      case "other": await refresh("31"); break
      case "fail":
        first.reject(new HttpError(503, "HTTP 503"))
        await pending
        break
      case "fresh": await refresh(session.id); break
      case "timer":
      case "quiet": await vi.advanceTimersByTimeAsync(30_000); break
      default: throw new Error(`Unknown retry transition ${step.op}`)
    }
    expect(requests).toEqual([session.id, ...(step.other ? ["31"] : []), ...(step.attempts === 2 ? [session.id] : [])])
    expect(!!store.sessions["31"]).toBe(step.other)
    expect(store.sessions[session.id]?.lastEventSeq).toBe(String(step.attempts))
    if (step.attempts === 2) expect(store.error).toBeNull()
  }
}

export async function replaySessionProgress(steps: SessionProgressStep[]) {
  vi.useFakeTimers()
  const previous = client.agent.history
  try {
    if (steps[0]!.op === "open") await replayOffline(steps)
    else await replayRetry(steps)
  } finally {
    client.agent.history = previous
  }
}
