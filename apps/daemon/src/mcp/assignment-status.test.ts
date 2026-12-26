import { randomUUID } from "node:crypto"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import type { AgentInput } from "@deskfleet/protocol/agent"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { delegationOperationId } from "./delegation.ts"
import { RemoteMcp } from "./remote.ts"
import { makeTestOperations, makeTestSnapshot } from "./test-fixtures.ts"

async function assignment(t: TestContext) {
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
  const commands = new Map([[submitOperationId, command]])
  const service = new RemoteMcp(directory, makeTestOperations({ agents: { journal: {
    read: async () => snapshot, command: async (id: string) => commands.get(id) ?? null,
  } } }))
  t.after(async () => { service.close(); await rm(directory, { recursive: true, force: true }) })
  const params = { operation: "sessionAssignmentStatus", source, arguments: { requestIds: [requestId] } }
  const read = () => service.handle("remoteMcp", params, actor, target)
  await writeRemoteAgentSettings(directory, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  function queue(acceptedSeq: string) {
    const exchangeId = randomUUID()
    const operationId = delegationOperationId({ sessionId }, author, exchangeId, "exchange")
    const receipt = { ...command, operationId, id: randomUUID() }
    commands.set(operationId, receipt)
    const input: AgentInput = {
      id: randomUUID(), sessionId, author, submissionCommandId: receipt.id, state: "pending", acceptedSeq,
      requestedDelivery: "backlog", createdAt: acceptedSeq,
      content: [{ type: "text", text: "reply", _meta: { "deskfleet/sessionExchange": { exchangeId, continueInputId: "input" } } }],
    }
    snapshot.inputs.push(input)
    return { input, receipt }
  }
  return { directory, target, source, actor, sessionId, requestId, command, snapshot, service, params, read, queue }
}

test("the coordinator can see only its own live assignment waits with current consent", async t => {
  const { directory, target, source, actor, sessionId, requestId, command, snapshot, service, params, read } = await assignment(t)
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

test("queued replies do not hide pending input on the assignment's live turn", async t => {
  const { sessionId, requestId, snapshot, read, queue } = await assignment(t)
  const first = snapshot.turns[0]!
  const reply = queue("2")
  snapshot.permissions.push({ id: "permission", sessionId, turnId: first.id, runGeneration: 1, state: "pending", createdAt: "2",
    request: { sessionId, toolCall: { toolCallId: "call" }, options: [] } })
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "needs_you", inputKind: "permission" }])
  first.state = "completed"
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "waiting" }])

  reply.input.state = "delivered"
  reply.input.turnId = "2"
  snapshot.turns.push({ ...first, id: "2", initialInputId: reply.input.id, dispatchCommandId: "second", state: "running" })
  queue("3")
  snapshot.inputs.reverse()
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "needs_you", inputKind: "question" }])
  reply.receipt.isCanonical = false
  assert.deepEqual(await read(), [{ requestId, sessionId, status: "waiting" }])
})
