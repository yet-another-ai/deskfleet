import assert from "node:assert/strict"
import test from "node:test"
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk/unstable"
import { answerFactualForm } from "./factual-form.ts"

const evidence = { sessionId: "source", title: "Storage", prRef: { owner: "example", repo: "storage", number: 1 }, compatibleObjective: true, summary: "The storage timeout was caused by lock.ts." }
const form = {
  mode: "form", sessionId: "provider-session", message: "What caused the storage timeout?",
  requestedSchema: { type: "object", required: ["details"], properties: { details: { type: "string" } } },
} satisfies CreateElicitationRequest

test("only an eligible factual form can consume an authorized matching report", () => {
  assert.deepEqual(answerFactualForm(form, [evidence]), { action: "accept", content: { details: evidence.summary } })
  for (const request of [
    { ...form, message: "What is your desired storage timeout?" },
    { ...form, message: "Which storage design should we implement?" },
    { ...form, message: "What is the storage password?" },
    { ...form, _meta: { deskfleet: { cursorPlan: "Approve plan" } } },
    { ...form, requestedSchema: { ...form.requestedSchema, properties: { details: { type: "string", _meta: { codex: { isSecret: true } } } } } },
    { ...form, requestedSchema: { ...form.requestedSchema, properties: { details: { type: "string", enum: ["unrelated", "choices"] } } } },
    { mode: "url", sessionId: "provider-session", message: form.message, url: "https://example.com", elicitationId: "consent" },
  ] satisfies CreateElicitationRequest[]) {
    assert.equal(answerFactualForm(request, [evidence]), undefined)
  }
  assert.equal(answerFactualForm(form, []), undefined)
  assert.equal(answerFactualForm(form, [evidence, evidence]), undefined)
  assert.equal(answerFactualForm(form, [{ ...evidence, summary: "A different topic." }]), undefined)
})
