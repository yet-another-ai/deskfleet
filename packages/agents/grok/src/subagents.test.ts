import assert from "node:assert/strict"
import test from "node:test"
import { createGrokExtension, GROK_SESSION_NOTIFICATION_METHOD, GROK_SESSION_UPDATE_METHOD, grokSubagentAnnouncement } from "./index.ts"

test("Grok announces a spawned child session through its vendor notification", () => {
  assert.deepEqual(grokSubagentAnnouncement({
    sessionId: "parent",
    update: { sessionUpdate: "subagent_spawned", child_session_id: "child", parent_session_id: "parent" },
  }), { parentSessionId: "parent", childSessionId: "child" })
  for (const method of [GROK_SESSION_NOTIFICATION_METHOD, GROK_SESSION_UPDATE_METHOD]) {
    assert.equal(createGrokExtension().subagentAnnouncements?.[method], grokSubagentAnnouncement)
  }
})

test("Grok ignores vendor notifications that do not announce a new child", () => {
  for (const params of [
    undefined,
    null,
    [],
    {},
    { sessionId: "parent" },
    { sessionId: "parent", update: { sessionUpdate: "response_completed" } },
    { sessionId: "parent", update: { sessionUpdate: "subagent_spawned" } },
    { sessionId: "parent", update: { sessionUpdate: "subagent_spawned", child_session_id: "parent" } },
  ]) assert.equal(grokSubagentAnnouncement(params), undefined)
})
