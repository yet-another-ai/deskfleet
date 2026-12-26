import { expect } from "vitest"
import { client } from "@deskfleet/client/platform"
import type { AgentSignalingApi } from "@deskfleet/client/agent"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { agentSnapshot } from "./agent.ts"

export interface InventoryStep {
  op: string
  reply: number
  row: number
  other: boolean
  archived: boolean
}

type Rows = Awaited<ReturnType<NonNullable<AgentSignalingApi["history"]>["list"]>>

export async function replayInventory(steps: InventoryStep[]) {
  const { session } = agentSnapshot()
  const other = { ...session, id: "31" }
  const versions: Rows = [
    { ...session, lastEventSeq: "1", title: "Starting", working: true },
    { ...session, lastEventSeq: "1", title: "Renamed", working: "permission" },
    { ...session, lastEventSeq: "2", title: "Updated", working: "question" },
  ]
  const pending = new Map<string, { promise: Promise<Rows>; resolve(rows: Rows): void; done: Promise<void> }>()
  const previous = client.agent.history
  client.agent.history = {
    available: () => false, snapshot: async () => agentSnapshot(), events: async () => [],
    list: options => pending.get(options?.sessionId ?? "all")!.promise,
  }
  try {
    const store = useAgentSessionsStore()
    for (const step of steps) {
      const key = step.op === "all" || step.op === "full" ? "all" : session.id
      if (step.op === "all" || step.op === "one") {
        const request = { ...Promise.withResolvers<Rows>(), done: Promise.resolve() }
        pending.set(key, request)
        request.done = store.refresh(key === "all" ? undefined : key)
      } else if (step.op === "full" || step.op === "scoped") {
        const request = pending.get(key)!
        pending.delete(key)
        const rows: Rows = step.reply ? [versions[step.reply - 1]!] : []
        if (key === "all") rows.push(other)
        request.resolve(rows)
        await request.done
      } else if (step.op === "archive") {
        store.applyArchiveState(session.id, "archived", store.sessions[session.id]!.lastEventSeq)
      } else throw new Error(`Unknown inventory operation ${step.op}`)

      const row = store.sessions[session.id]
      expect(store.error).toBeNull()
      expect(!!store.sessions[other.id]).toBe(step.other)
      if (step.row) {
        const { title, lastEventSeq } = versions[step.row - 1]!
        expect(row).toMatchObject({ title, lastEventSeq, archiveState: step.archived ? "archived" : "active" })
      } else expect(row).toBeUndefined()
      expect(store.isWorking(session.id)).toBe(step.archived ? false : [false, "working", "permission", "question"][step.row])
    }
  } finally {
    // Bounded samples may end with either or both lanes still reading.
    for (const request of pending.values()) request.resolve([])
    await Promise.all([...pending.values()].map(request => request.done))
    client.agent.history = previous
  }
}
