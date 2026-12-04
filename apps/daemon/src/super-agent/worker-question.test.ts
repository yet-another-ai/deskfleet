import assert from "node:assert/strict"
import { test } from "node:test"
import { canonicalJson } from "../agent/params.ts"
import { deterministicScheduleUuid } from "./schedule.ts"
import { answerFromAssignment, parseWorkerAnswer, type WorkerQuestion } from "./worker-question.ts"

const form: WorkerQuestion = {
  ticketId: "T1",
  elicitationId: "q1",
  message: "Which format?",
  requestedSchema: { type: "object", required: ["format"], properties: { format: { type: "string", enum: ["CSV", "JSON"] } } },
}

test("assignment quotes are validated against the assignment prompt, not the original user message", async () => {
  const assigned = "Export as CSV for the verifier branch only."
  const original = "Use CSV and verify the export. The verifier alone should inspect the ledger."
  const answer = await answerFromAssignment(async () => ({
    reason: "assignment already chose CSV",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q1", quote: "Export as CSV", answers: [{ field: "format", value: "CSV" }] }],
  }), {}, form, assigned, new AbortController().signal)
  assert.deepEqual(answer, { kind: "answer_worker_question", ticketId: "T1", elicitationId: "q1", content: { format: "CSV" } })
  assert.throws(() => parseWorkerAnswer({
    kind: "answer_worker_question", ticketId: "T1", elicitationId: "q1", quote: "Export as CSV", answers: [{ field: "format", value: "CSV" }],
  }, [form], original), /Quote the user's instruction/)
})

test("a malformed assignment answer leaves the form pending instead of throwing", async () => {
  const assigned = "Export as CSV for the verifier branch only."
  const answer = await answerFromAssignment(async () => ({
    reason: "bad payload",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q1", quote: "Export as CSV", answers: [{ field: "format", value: "XML" }] }],
  }), {}, form, assigned, new AbortController().signal)
  assert.equal(answer, undefined)
})

test("assignment answers must place submitted values inside the quoted excerpt", async () => {
  const assigned = "Prefer CSV, though JSON is also available for the verifier branch."
  const invented = await answerFromAssignment(async () => ({
    reason: "quote does not establish JSON",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q1", quote: "Prefer CSV", answers: [{ field: "format", value: "JSON" }] }],
  }), {}, form, assigned, new AbortController().signal)
  assert.equal(invented, undefined)
  const matched = await answerFromAssignment(async () => ({
    reason: "quote establishes CSV",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q1", quote: "Prefer CSV", answers: [{ field: "format", value: "CSV" }] }],
  }), {}, form, assigned, new AbortController().signal)
  assert.deepEqual(matched?.content, { format: "CSV" })
})

test("workspace worker answer operation ids include the answer body so corrections get a fresh id", () => {
  const userId = "user-1"
  const messageId = "msg-1"
  const sessionId = "session-1"
  const elicitationId = "q1"
  const first = deterministicScheduleUuid("workspace-worker-answer", userId, messageId, sessionId, elicitationId, canonicalJson({ format: "CSV" }))
  const retry = deterministicScheduleUuid("workspace-worker-answer", userId, messageId, sessionId, elicitationId, canonicalJson({ format: "CSV" }))
  const corrected = deterministicScheduleUuid("workspace-worker-answer", userId, messageId, sessionId, elicitationId, canonicalJson({ format: "JSON" }))
  assert.equal(first, retry)
  assert.notEqual(first, corrected)
})
