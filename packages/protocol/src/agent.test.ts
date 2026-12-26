import assert from "node:assert/strict"
import test from "node:test"
import { autoApprovePermission, type AgentPermission } from "./agent.ts"

test("YOLO leaves manual approvals pending on arrival and when enabled later", () => {
  const permission: AgentPermission = {
    id: "1", sessionId: "2", runGeneration: 1, state: "pending", createdAt: "now",
    request: {
      sessionId: "provider", toolCall: { toolCallId: "repair" },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow once" }],
      _meta: { "deskfleet/requireManualApproval": true },
    },
  }
  assert.equal(autoApprovePermission(permission, "now"), undefined)
  assert.equal(autoApprovePermission(permission, "later", { decisionCommandId: "3" }), undefined)
  assert.equal(permission.state, "pending")

  const ordinary = { ...permission, request: { ...permission.request, _meta: {} } }
  assert.equal(autoApprovePermission(ordinary, "now")?.optionId, "allow")
})
