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

test("assignment quote grounding rejects substring, empty, and unquoted boolean values", async () => {
  const countForm: WorkerQuestion = {
    ticketId: "T1",
    elicitationId: "q2",
    message: "How many retries?",
    requestedSchema: { type: "object", required: ["retries"], properties: { retries: { type: "number" } } },
  }
  const countAssigned = "Allow up to 10 retries on the verifier branch."
  const substring = await answerFromAssignment(async () => ({
    reason: "1 is only a substring of 10",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "up to 10 retries", answers: [{ field: "retries", value: 1 }] }],
  }), {}, countForm, countAssigned, new AbortController().signal)
  assert.equal(substring, undefined)
  const decimalAssigned = "Cap latency at 10.5 ms for the verifier branch."
  const fragment = await answerFromAssignment(async () => ({
    reason: "10 is only a fragment of 10.5",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "Cap latency at 10.5 ms", answers: [{ field: "retries", value: 10 }] }],
  }), {}, countForm, decimalAssigned, new AbortController().signal)
  assert.equal(fragment, undefined)
  const whole = await answerFromAssignment(async () => ({
    reason: "10 is a complete literal",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "up to 10 retries", answers: [{ field: "retries", value: 10 }] }],
  }), {}, countForm, countAssigned, new AbortController().signal)
  assert.deepEqual(whole?.content, { retries: 10 })
  const gluedAssigned = "Use ticket T10 with budget 10ms on the verifier branch."
  const glued = await answerFromAssignment(async () => ({
    reason: "10 is glued inside T10 / 10ms",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "ticket T10 with budget 10ms", answers: [{ field: "retries", value: 10 }] }],
  }), {}, countForm, gluedAssigned, new AbortController().signal)
  assert.equal(glued, undefined)
  const sentenceAssigned = "Allow up to 10. retries on the verifier branch."
  const sentence = await answerFromAssignment(async () => ({
    reason: "sentence-final period still grounds 10",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "up to 10.", answers: [{ field: "retries", value: 10 }] }],
  }), {}, countForm, sentenceAssigned, new AbortController().signal)
  assert.deepEqual(sentence?.content, { retries: 10 })
  const groupedAssigned = "Allow up to 10,000. retries on the verifier branch."
  const groupedFragment = await answerFromAssignment(async () => ({
    reason: "10 is only a fragment of 10,000.",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "up to 10,000.", answers: [{ field: "retries", value: 10 }] }],
  }), {}, countForm, groupedAssigned, new AbortController().signal)
  assert.equal(groupedFragment, undefined)
  const grouped = await answerFromAssignment(async () => ({
    reason: "10,000. grounds 10000",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q2", quote: "up to 10,000.", answers: [{ field: "retries", value: 10000 }] }],
  }), {}, countForm, groupedAssigned, new AbortController().signal)
  assert.deepEqual(grouped?.content, { retries: 10000 })

  const textForm: WorkerQuestion = {
    ticketId: "T1",
    elicitationId: "q3",
    message: "Which label?",
    requestedSchema: { type: "object", required: ["label"], properties: { label: { type: "string" } } },
  }
  const textAssigned = "Use any label for the verifier branch."
  const empty = await answerFromAssignment(async () => ({
    reason: "empty string is not grounded",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q3", quote: "any label", answers: [{ field: "label", value: "" }] }],
  }), {}, textForm, textAssigned, new AbortController().signal)
  assert.equal(empty, undefined)

  const flagForm: WorkerQuestion = {
    ticketId: "T1",
    elicitationId: "q4",
    message: "Enable dry run?",
    requestedSchema: { type: "object", required: ["dryRun"], properties: { dryRun: { type: "boolean" } } },
  }
  const flagAssigned = "Enable dry run when true is written here for the verifier branch."
  const unquoted = await answerFromAssignment(async () => ({
    reason: "boolean is not in the quote",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q4", quote: "Enable dry run", answers: [{ field: "dryRun", value: true }] }],
  }), {}, flagForm, flagAssigned, new AbortController().signal)
  assert.equal(unquoted, undefined)
  const grounded = await answerFromAssignment(async () => ({
    reason: "quote states true",
    actions: [{ kind: "answer_worker_question", ticketId: "T1", elicitationId: "q4", quote: "when true is written", answers: [{ field: "dryRun", value: true }] }],
  }), {}, flagForm, flagAssigned, new AbortController().signal)
  assert.deepEqual(grounded?.content, { dryRun: true })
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
