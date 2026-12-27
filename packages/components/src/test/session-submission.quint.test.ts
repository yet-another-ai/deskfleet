import { flushPromises } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { AgentMethods } from "@deskfleet/protocol/agent"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { useSessionDraft } from "../composables/useSessionDraft.ts"
import { AgentClient } from "../services/agent-client.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { agentSnapshot } from "./agent.ts"

type Id = "a" | "b"
type Slot = { draft: number; preparing: number; pending: number; lost: boolean; starts: number; sent: number }
type Step = { op: string; selected: Id; target: Id; a: Slot; b: Slot }
type Submit = AgentMethods["_deskfleet/input/submit"]["params"]

let pinia: ReturnType<typeof createPinia>
beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.spyOn(AgentClient.prototype, "connect").mockResolvedValue()
})
afterEach(() => disposePinia(pinia))

test("after remount an unresolved input blocks its own draft but not a new one", async () => {
  const receipt = Promise.withResolvers<void>()
  vi.spyOn(AgentClient.prototype, "call").mockImplementation(async method => {
    if (method === "_deskfleet/input/submit") await receipt.promise
  })
  const first = useSessionDraft("a", undefined)
  first.draft.value = "First"
  const sent = first.submitToSession("a", "backlog")
  await flushPromises()
  const next = useSessionDraft("a", undefined)
  const repeated = next.submitToSession("a", "backlog")
  next.draft.value = "Next"
  const queued = next.submitToSession("a", "backlog")
  receipt.resolve()
  expect(await Promise.all([sent, repeated, queued])).toEqual([true, false, true])
  expect(next.draft.value).toBe("")
})

const text = (version: number) => version ? `@source draft ${version}` : ""
function request() {
  return {
    read: Promise.withResolvers<void>(), receipt: Promise.withResolvers<void>(),
    starts: 0, submissions: new Map<string, Submit>(),
  }
}

for (const { file, steps } of quintTraces<Step>("client_session_submission")) {
  test(`Quint Session submission ${file}`, async () => {
    const store = useAgentSessionsStore()
    store.state = "connected"
    const requests = { a: request(), b: request() }
    vi.spyOn(AgentClient.prototype, "call").mockImplementation(async (method, params) => {
      if (method === "initialize" || method === "_deskfleet/command/get") return null
      const { sessionId, operationId } = params as Submit
      const target = requests[sessionId as Id]
      if (method === "_deskfleet/composer/resolve") {
        target.starts++
        await target.read.promise
        return []
      }
      if (method !== "_deskfleet/input/submit") throw new Error(method)
      const previous = target.submissions.get(operationId)
      if (previous) expect(params).toEqual(previous)
      else {
        target.submissions.set(operationId, params as Submit)
        await target.receipt.promise
      }
      return { operationId, sessionId, commandId: "50", inputId: "40" }
    })
    function edit(id: Id, revision: number) {
      store.drafts[id] = text(revision)
      store.draftMentions[id] = [{
        id: String(revision), start: 0, end: 7, token: "@source",
        reference: { kind: "session", originId: "origin", workspaceId: "20", sessionId: "32" },
      }]
    }
    for (const id of ["a", "b"] as const) {
      store.sessions[id] = { ...agentSnapshot().session, id }
      store.views[id] = { snapshot: null, events: [], historySeq: "0", snapshotSeq: "0", loading: true, error: null }
      edit(id, 1)
    }
    let composer = useSessionDraft("a", undefined)
    const failures: string[] = []
    for (const step of steps) {
      const id = step.target
      const target = requests[id]
      if (step.op === "navigate") composer = useSessionDraft(step.selected, undefined)
      else if (step.op === "edit") edit(id, step[id].draft)
      else if (step.op === "send") {
        if (target.starts < step[id].starts) {
          target.read = Promise.withResolvers<void>()
          target.receipt = Promise.withResolvers<void>()
        }
        void composer.submitToSession(id, "backlog").catch(error => { failures.push(error.message) })
      } else if (step.op === "resolve") target.read.resolve()
      else if (step.op === "fail") target.read.reject(new Error("Missing reference"))
      else if (step.op === "ack") target.receipt.resolve()
      else if (step.op === "lose") target.receipt.reject(new Error("Lost reply"))
      else if (step.op === "check") {
        const op = Object.values(store.operations).find(value => value.sessionId === id)!
        await store.checkOperation(op.operationId, { refreshSession: false })
      } else throw new Error(`Unknown submission step ${step.op}`)
      await flushPromises()

      expect(failures.splice(0)).toEqual(step.op === "fail" ? ["Missing reference"] : step.op === "lose" ? ["Lost reply"] : [])
      const selected = step[step.selected]
      const ready = !store.preparingDrafts[step.selected] && composer.canSubmitToSession(step.selected) && composer.canSubmitDraft()
      expect(ready).toBe(!selected.preparing && !!selected.draft && selected.pending !== selected.draft)
      for (const key of ["a", "b"] as const) {
        const s = step[key]
        const pending = Object.values(store.operations).filter(op => op.sessionId === key)
        expect(store.drafts[key]).toBe(text(s.draft))
        expect(!!store.preparingDrafts[key]).toBe(!!s.preparing)
        expect(requests[key].starts).toBe(s.starts)
        expect(requests[key].submissions.size).toBe(s.sent)
        expect(pending).toHaveLength(s.pending ? 1 : 0)
        if (s.pending) {
          expect(!!pending[0]!.error).toBe(s.lost)
          expect(requests[key].submissions.get(pending[0]!.operationId)).toMatchObject({
            sessionId: key, delivery: "backlog", content: [{ type: "text", text: text(s.pending) }],
          })
        }
      }
    }
  })
}
