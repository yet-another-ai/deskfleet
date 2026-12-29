import { flushPromises } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import type { AgentMethods } from "@deskfleet/protocol/agent"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { useSessionDraft } from "../composables/useSessionDraft.ts"
import { bytesToBase64, type ComposerAttachment } from "../services/composer-attachments.ts"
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

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
const DRAFT_ID = "550e8400-e29b-41d4-a716-446655440010"
const DRAFT_URI = `file:///tmp/session-attachments/.drafts/${DRAFT_ID}/photo.png`

function draftImage(uri = DRAFT_URI): Extract<ComposerAttachment, { kind: "local_file" }> {
  return {
    id: DRAFT_ID,
    kind: "local_file",
    name: "photo.png",
    mimeType: "image/png",
    size: PNG_BYTES.byteLength,
    bytes: PNG_BYTES,
    uploadedUri: uri,
    uploadedTargetKey: "local:",
    attachmentGrant: "draft-grant",
  }
}

test("submitToSession invalidates only .drafts uploads on failure while keeping session-scoped uploads intact", async () => {
  const store = useAgentSessionsStore()
  store.state = "connected"
  vi.spyOn(AgentClient.prototype, "call").mockRejectedValueOnce(new Error("Disconnected"))
  const draftItem = draftImage()
  const sessionItem: Extract<ComposerAttachment, { kind: "local_file" }> = {
    ...draftImage("file:///tmp/session-attachments/a/notes.png"),
    id: "session-file-1",
    name: "notes.png",
    attachmentGrant: "session-grant",
  }
  store.drafts.a = "Retry both"
  store.draftAttachments.a = [draftItem, sessionItem]
  const composer = useSessionDraft("a", { kind: "local" })
  await expect(composer.submitToSession("a", "backlog")).rejects.toThrow("Disconnected")
  expect(draftItem.uploadedUri).toBeUndefined()
  expect(draftItem.attachmentGrant).toBeUndefined()
  expect(sessionItem.uploadedUri).toBe("file:///tmp/session-attachments/a/notes.png")
})

interface CreationStep {
  op: string
  phase: string
  target: "directory" | "worktree"
  receipt: string
  replayed: boolean
  assigned: string
  prompt: string
  creates: number
  submits: number
  source: string
  moved: string
  route: string
  draftUpload: string
  error: boolean
}
for (const { file, steps } of quintTraces<CreationStep>("client_session_creation")) {
  test(`Quint Session creation ${file}`, async () => {
    const store = useAgentSessionsStore()
    const composer = useSessionDraft("new", { kind: "local" })
    composer.draft.value = "original"
    composer.attachments.value = [draftImage()]
    let creation = Promise.withResolvers<void>()
    const registration = Promise.withResolvers<void>()
    const navigation = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>()
    const lookup = Promise.withResolvers<void>()
    let checkReceipt = false
    let lookupStarted = false
    let target: CreationStep["target"] = "directory"
    let receipt = "none"
    let replays = 0
    type Create = AgentMethods["_deskfleet/session/create"]["params"]
    const requests = new Map<string, Create>()
    const snapshot = (id: string) => {
      const result = agentSnapshot()
      result.session = { ...result.session, id, provider: "test", context: id === "a" ? "directory" : "worktree" }
      return result
    }
    const options = {
      machineId: "machine",
      create: async (title: string) => (await store.create("20", title, target, "test")).session,
      afterCreate: vi.fn(() => registration.promise),
      onTransition: vi.fn(() => navigation.promise),
    }
    store.state = "connected"
    const submit = vi.spyOn(store, "submit")
    vi.spyOn(AgentClient.prototype, "call").mockImplementation(async (method, params) => {
      if (method === "initialize") return null
      if (method === "_deskfleet/session/create") {
        const request = params as Create
        const previous = requests.get(request.operationId)
        if (previous) { replays++; expect(request).toEqual(previous) }
        else requests.set(request.operationId, request)
        const id = request.operationId === requests.keys().next().value ? "a" : "b"
        await creation.promise
        return snapshot(id)
      }
      if (method === "_deskfleet/session/subscribe") {
        await creation.promise
        return snapshot((params as AgentMethods["_deskfleet/session/subscribe"]["params"]).sessionId)
      }
      if (method === "_deskfleet/session/history") return []
      const { operationId } = params as Submit
      const result = { commandId: "cmd", operationId, sessionId: target === "directory" ? "a" : "b", inputId: "40" }
      if (method === "_deskfleet/command/get") {
        if (requests.has(operationId)) {
          if (receipt === "unknown") return null
          return { operationId, status: receipt, result: receipt === "completed" ? { kind: "session_snapshot", sessionId: "a" } : undefined }
        }
        if (checkReceipt) return { operationId, status: "completed", result }
        lookupStarted = true
        await lookup.promise
        throw new HttpError(503, "target machine is unavailable", undefined, "machine_offline")
      }
      if (method !== "_deskfleet/input/submit") throw new Error(method)
      await delivery.promise
      return result
    })
    const attempts: Promise<unknown>[] = []
    try {
      for (const step of steps) {
        switch (step.op) {
          case "send": attempts.push(composer.createAndSubmit(options).catch(error => error)); break
          case "lost": receipt = step.receipt; creation.reject(new Error("Lost create response")); break
          case "retarget": target = step.target; break
          case "retry":
            creation = Promise.withResolvers<void>()
            attempts.push(composer.createAndSubmit(options).catch(error => error))
            break
          case "edit": composer.draft.value = "newer"; break
          case "created": creation.resolve(); break
          case "register": registration.resolve(); break
          case "arrive": navigation.resolve(); break
          case "abort": navigation.reject(new Error("Navigation failed")); break
          case "lookup":
            await store.open(step.assigned)
            expect(lookupStarted).toBe(true)
            break
          case "offline": lookup.resolve(); break
          case "confirm": {
            checkReceipt = true
            const [op] = Object.values(store.operations)
            await store.checkOperation(op!.operationId, { refreshSession: false })
            expect(store.operations).toEqual({})
            break
          }
          case "ack": delivery.resolve(); break
          case "fail": delivery.reject(new Error("Delivery failed")); break
          default: throw new Error(step.op)
        }
        await flushPromises()
        expect(requests.size).toBe(step.creates)
        expect(replays).toBe(step.replayed ? 1 : 0)
        if (step.assigned) {
          expect(options.afterCreate).toHaveBeenCalledWith(step.assigned, step.prompt)
          expect([...requests.values()].at(-1)?.context).toBe(step.target)
        }
        expect(options.onTransition).toHaveBeenCalledTimes(step.route === "idle" ? 0 : 1)
        expect(submit).toHaveBeenCalledTimes(step.submits)
        if (step.submits) {
          expect(submit.mock.calls[0]?.[0]).toBe(step.assigned)
          expect(submit.mock.calls[0]?.[4]).toBe(step.prompt)
        }
        expect(composer.draft.value).toBe(step.source)
        expect(store.drafts[step.assigned] ?? "").toBe(step.moved)
        const pending = Object.values(store.operations)
        if (step.assigned) expect(pending.some(op => op.method === "_deskfleet/session/create")).toBe(false)
        expect(pending.find(op => op.method === "_deskfleet/input/submit")?.error).toBe(step.error ? "Delivery failed" : undefined)
        const optimistic = store.optimisticInputs[step.assigned]
        if (step.phase === "pending" && optimistic) {
          expect(optimistic.content).toEqual([
            { type: "image", mimeType: "image/png", data: bytesToBase64(PNG_BYTES) },
            { type: "text", text: step.prompt },
          ])
        }
        if (step.draftUpload === "invalidated") {
          const restored = store.draftAttachments[step.assigned]?.[0] as Extract<ComposerAttachment, { kind: "local_file" }> | undefined
          expect(restored).toBeDefined()
          expect(restored?.uploadedUri).toBeUndefined()
          expect(restored?.attachmentGrant).toBeUndefined()
        } else if (step.phase === "done") {
          expect(store.draftAttachments[step.assigned] ?? []).toEqual([])
        }
      }
    } finally {
      creation.resolve(); registration.resolve(); navigation.resolve(); delivery.resolve(); lookup.resolve()
      await Promise.all(attempts)
    }
  })
}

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
