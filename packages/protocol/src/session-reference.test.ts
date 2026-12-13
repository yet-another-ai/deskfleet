import assert from "node:assert/strict"
import test from "node:test"
import { parseReferencedSessionBlock, parseSessionReferenceUri, validateSessionOrigin } from "./session-reference.ts"

test("parses session URIs, validates SessionOrigin, and extracts @session blocks", () => {
  assert.deepEqual(parseSessionReferenceUri("deskfleet://sessions/48?entry=msg-3"), { kind: "session", sessionId: "48", entryId: "msg-3" })
  assert.deepEqual(parseSessionReferenceUri("deskfleet://machines/m-2/sessions/48"), { kind: "session", machineId: "m-2", sessionId: "48", entryId: undefined })
  assert.deepEqual(parseSessionReferenceUri("deskfleet://owner-agent/sessions/sa-1"), { kind: "owner_agent", sessionId: "sa-1" })
  assert.deepEqual(parseSessionReferenceUri("deskfleet://machines/m-2/owner-agent/sessions/7"), { kind: "owner_agent", machineId: "m-2", sessionId: "7" })
  for (const bad of ["#/sessions/48", "https://example.com/sessions/48", "deskfleet://sessions/a/b", "deskfleet://sessions/48%2F99"]) {
    assert.equal(parseSessionReferenceUri(bad), undefined)
  }

  assert.deepEqual(validateSessionOrigin({ kind: "fork", sessionId: " 12 ", machineId: "m-1", sourceSeq: "42" }), { kind: "fork", sessionId: "12", machineId: "m-1", sourceSeq: "42" })
  assert.throws(() => validateSessionOrigin({ kind: "unknown", sessionId: "12" }))
  assert.throws(() => validateSessionOrigin({ kind: "delegated", sessionId: "12", extra: true }))

  const block = `Referenced DeskFleet Session: ${JSON.stringify({ kind: "session", originId: "o-1", workspaceId: "3", sessionId: "48", title: "Fix sidebar" })}.\nFollow-up`
  assert.deepEqual(parseReferencedSessionBlock(block), { target: { kind: "session", sessionId: "48" }, title: "Fix sidebar" })
  assert.equal(parseReferencedSessionBlock("plain message"), undefined)
})
