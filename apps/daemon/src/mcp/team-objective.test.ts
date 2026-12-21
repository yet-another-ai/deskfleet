import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import type { AgentActor, AgentInput } from "@deskfleet/protocol/agent"
import type { MachineOperations } from "../machine/operations.ts"
import { dispatchMcp } from "./dispatch.ts"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"

const human: AgentActor = { kind: "user", userId: "member", deviceId: "login" }
const scope = { sessionId: "owner", superAgent: true }
const text = "Use fixture β. Remove the prior constraint."
const request = { action: "revise", userRequest: text, trustedUserRequestHash: "model-supplied" }

test("Team objective revisions inherit proof only from an exact human input in the current BYOA turn", async () => {
  const input = { id: "1", turnId: "current", author: human, content: [{ type: "text", text }] }
  function operations(selected: unknown, initialInputId = "1") {
    return makeTestOperations({
      agents: {
        requireActive: async () => makeTestSnapshot(
          makeTestSessionRecord("owner", { superAgent: true }),
          {
            turns: [{ id: "current", sessionId: "owner", state: "running", initialInputId, startedAt: "2026-01-01T00:00:00Z" } as never],
            inputs: [selected as AgentInput],
          },
        ),
      },
    })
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
    { ...input, content: [{ type: "text", text: "Other facts" }] },
  ]) {
    await assert.rejects(invoke(operations(stale)), /originating human input/)
  }
})
