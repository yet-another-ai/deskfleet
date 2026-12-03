import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { MachineOperations } from "../machine/operations.ts"
import { dispatchMcp } from "./dispatch.ts"

const human: AgentActor = { kind: "user", userId: "member", deviceId: "login" }
const scope = { sessionId: "owner", superAgent: true }
const text = "Use fixture β. Remove the prior constraint."
const request = { action: "revise", userRequest: text, trustedUserRequestHash: "model-supplied" }

test("Team objective revisions inherit proof only from an exact human input in the current BYOA turn", async () => {
  const input = { id: "1", turnId: "current", author: human, content: [{ type: "text", text }] }
  function operations(selected: unknown, initialInputId = "1") {
    return { agents: { requireActive: async () => ({
      session: { id: "owner", superAgent: true }, turns: [{ id: "current", state: "running", initialInputId }], inputs: [selected],
    }) } } as unknown as MachineOperations
  }

  const invoke = (ops: MachineOperations, args = request, actor = human) =>
    dispatchMcp(ops, "remoteMcp/teamObjective", args, actor, scope, async message => message.arguments)
  assert.deepEqual(await invoke(operations(input)), {
    action: "revise", userRequest: text, trustedUserRequestHash: createHash("sha256").update(text).digest("hex"),
  })
  assert.deepEqual(await invoke(operations(input), { ...request, action: "advance" }), { action: "advance", userRequest: text })
  for (const stale of [
    { ...input, author: { ...human, via: "super_agent_mcp" } },
    { ...input, author: { ...human, userId: "other" } },
    { ...input, id: "previous-input", turnId: "previous" },
    { ...input, content: [{ type: "text", text, _meta: { "deskfleet/followUpOrigin": "automatic" } }] },
    { ...input, content: [{ type: "text", text: "Other facts" }] },
  ]) {
    await assert.rejects(invoke(operations(stale)), /originating human input/)
  }
})
