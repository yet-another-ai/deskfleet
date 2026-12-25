import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import type { AgentEvent } from "./agent.ts"
import { historyContentPage } from "./agent-history-content.ts"
import { isSubagentNotification } from "./agent-session-scope.ts"

// PostgreSQL reads these same cases after JSONB storage has reordered keys.
const long = "x".repeat(32767) + "🌱" + "y".repeat(32768)
const fixtures = JSON.parse(readFileSync(new URL("../../../proto/fixtures/agent-history-pages.json", import.meta.url), "utf8")
  .replaceAll("@long@", long).replaceAll("@prefix@", "t".repeat(1023))
  .replaceAll("@wide@", "🌱".repeat(512))) as (Pick<AgentEvent, "kind" | "payload"> & { name: string; body: string; title?: string })[]

for (const { name, kind, payload, body, title } of fixtures) {
  test("viewer body pages match the offline reader for " + name, () => {
    const event = { kind, payload, sessionId: "1", seq: "1", createdAt: "2026-12-25T00:00:00Z" }
    const count = Math.ceil(body.length / 32768)
    let offset = 0
    for (let index = 0; index < count; index++) {
      const page = historyContentPage(event, index)
      assert.deepEqual(page.historyPart, { index, count, ...(kind === "permission" && { requiresSnapshot: true }) })
      const update = "update" in page.payload ? page.payload.update : undefined
      assert.equal(update && "title" in update ? update.title : undefined, title)
      if (kind === "permission") {
        assert.equal(page.kind, "acp")
        assert.ok("update" in page.payload)
        assert.equal(page.payload.sessionId, "provider")
        assert.ok(isSubagentNotification(page.payload))
      }
      const content = "content" in page.payload ? page.payload.content
        : "update" in page.payload && "content" in page.payload.update ? page.payload.update.content : undefined
      const block = Array.isArray(content) ? content[0] : content
      const text = block?.type === "content" ? block.content : block
      assert.ok(text?.type === "text")
      const end = (index + 1) * 32768
      const last = body.charCodeAt(end - 1)
      const expected = body.slice(offset, last >= 0xd800 && last <= 0xdbff ? end - 1 : end)
      assert.ok(text.text === expected, "unexpected body at page " + index)
      offset += expected.length
    }
    assert.equal(offset, body.length)
  })
}
