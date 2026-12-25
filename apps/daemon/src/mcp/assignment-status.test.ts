import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { delegationOperationId } from "./delegation.ts"
import { RemoteMcp } from "./remote.ts"
import { makeTestOperations, makeTestSnapshot } from "./test-fixtures.ts"

test("the coordinator can see only its own live assignment waits with current consent", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-assignment-"))
  const target = { teamId: "team", machineId: "machine" }
  const source = { teamId: "team", sessionId: "owner", kind: "superAgent" as const }
  const actor = { kind: "user" as const, userId: "user", deviceId: "login" }
  const author = { ...actor, via: "super_agent_mcp" as const }
  const sessionId = "worker"
  const requestId = randomUUID()
  const submitOperationId = delegationOperationId(source, actor, requestId, "submit")
  const command = { id: "command", method: "_deskfleet/input/submit", operationId: submitOperationId, isCanonical: true, actor: author, sessionId }
  const snapshot = makeTestSnapshot(sessionId, {
    inputs: [{ id: "input", sessionId, author, submissionCommandId: command.id, state: "delivered", turnId: "1",
      acceptedSeq: "1", requestedDelivery: "backlog", createdAt: "1",
      content: [{ type: "text", text: "private", _meta: { "deskfleet/delegation": { requestId, source, submitOperationId } } }] }],
    turns: [{ id: "1", sessionId, initialInputId: "input", dispatchCommandId: "dispatch", runGeneration: 1, state: "running", startedAt: "1" }],
    elicitations: [{ id: "question", sessionId, runGeneration: 1, turnId: "2", state: "pending", createdAt: "1",
      request: { sessionId, mode: "form", message: "private question", requestedSchema: { type: "object", properties: {} } } }],
  })
  const service = new RemoteMcp(directory, makeTestOperations({ agents: { journal: {
    read: async () => snapshot, command: async (id: string) => id === submitOperationId ? command : null,
  } } }))
  t.after(async () => { service.close(); await rm(directory, { recursive: true, force: true }) })
  const params = { operation: "sessionAssignmentStatus", source, arguments: { requestIds: [requestId] } }
  const read = () => service.handle("remoteMcp", params, actor, target)
  await writeRemoteAgentSettings(directory, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "working" }])
  snapshot.elicitations[0]!.turnId = "1"
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "needs_you", inputKind: "question" }])
  snapshot.permissions.push({ id: "permission", sessionId, turnId: "1", runGeneration: 1, state: "pending", createdAt: "2",
    request: { sessionId, toolCall: { toolCallId: "call" }, options: [] } })
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "needs_you", inputKind: "permission" }])
  snapshot.turns[0]!.state = "completed"
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "waiting" }])
  assert.deepEqual(await service.handle("remoteMcp", params, { ...actor, userId: "other" }, target), [])
  assert.deepEqual(await service.handle("remoteMcp", { ...params, source: { ...source, sessionId: "other" } }, actor, target), [])
  command.isCanonical = false
  assert.deepEqual(await read(), [])
  await writeRemoteAgentSettings(directory, { allowRead: true, allowOperate: true, allowSuperAgent: false })
  await assert.rejects(read(), /withdrawn/)
})
