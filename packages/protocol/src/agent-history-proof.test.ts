import assert from "node:assert/strict"
import test from "node:test"
import type { AgentEvent } from "./agent.ts"
import { conversationDigest, digestHistoryPages, MAX_VERIFIED_HISTORY_EVENTS } from "./agent-history-proof.ts"

function chunk(seq: number, text: string): AgentEvent {
  return {
    sessionId: "7", seq: String(seq), kind: "acp", createdAt: "2026-12-01T00:00:00Z",
    payload: { sessionId: "provider", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
  }
}

test("history proofs ignore object key order and cover earlier batches and event metadata", async () => {
  const events = Array.from({ length: 201 }, (_, index) => chunk(index + 1, "hello\n世界"))
  const digest = await conversationDigest("7", events)
  assert.ok(digest)
  const reordered = JSON.parse(JSON.stringify(events, (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).reverse())
  }))
  assert.equal(await conversationDigest("7", reordered), digest)
  events[0] = chunk(1, "modified")
  assert.notEqual(await conversationDigest("7", events), digest)
  events[0] = { ...chunk(1, "hello\n世界"), turnId: "99" }
  assert.notEqual(await conversationDigest("7", events), digest)
})

test("range proofs cover the exact interval, even above the safe integer limit", async () => {
  const after = 9_007_199_254_740_993n
  const events = Array.from({ length: 201 }, (_, i) => ({ ...chunk(i, "cached"), seq: String(after + BigInt(i + 1)) }))
  const digest = await conversationDigest("7", events, String(after))
  assert.ok(digest)
  assert.equal(await conversationDigest("7", events, String(after + 1n)), undefined)
  assert.equal(await conversationDigest("7", events), undefined)
  events[200] = { ...events[200]!, turnId: "different" }
  assert.notEqual(await conversationDigest("7", events, String(after)), digest)
})

test("without a range cursor only a bounded contiguous prefix starting at one is eligible for resume", async () => {
  const first = chunk(1, "first")
  assert.equal(await conversationDigest("7", []), undefined)
  assert.equal(await conversationDigest("7", [first, first]), undefined)
  assert.equal(await conversationDigest("7", [first, chunk(3, "gap")]), undefined)
  assert.equal(await conversationDigest("8", [first]), undefined)
  assert.equal(await digestHistoryPages("7", 2, () => [first]), undefined)
  assert.equal(await digestHistoryPages("7", MAX_VERIFIED_HISTORY_EVENTS + 1, () => assert.fail("unexpected read")), undefined)
})

test("verification stops reading as soon as the cache byte budget is exhausted", async () => {
  const text = "x".repeat(85_000)
  const digest = await digestHistoryPages("7", 201, (offset, count) => {
    assert.equal(offset, 0)
    return Array.from({ length: count }, (_, index) => chunk(index + 1, text))
  })
  assert.equal(digest, undefined)
})

test("a client without Web Crypto can still request full history", async t => {
  t.mock.getter(globalThis, "crypto", () => undefined)
  assert.equal(await conversationDigest("7", [chunk(1, "cached")]), undefined)
})
