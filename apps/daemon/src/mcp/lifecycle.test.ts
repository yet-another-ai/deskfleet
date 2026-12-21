import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import { makeTestOperations } from "./test-fixtures.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { dispatchMcp } from "./dispatch.ts"
import { RemoteMcp } from "./remote.ts"

const actor = { kind: "user" as const, userId: "alice", deviceId: "dev-1" }

function makeFixture() {
  const calls: [string, Record<string, unknown>, unknown][] = []
  const sessions: AgentSessionRecord[] = [
    {
      id: "s-coord", workspaceId: "ws-1", provider: "codex", title: "Coord",
      context: "directory", lifecycle: "ready", archiveState: "active", superAgent: true,
      lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "s-worker", workspaceId: "ws-1", provider: "codex", title: "Worker",
      context: "worktree", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "5", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "s-idle", workspaceId: "ws-2", provider: "codex", title: "Idle",
      context: "worktree", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "2", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
  ]
  const snapshots = new Map<string, AgentSnapshot>([
    ["s-coord", { session: sessions[0]!, runs: [], turns: [], inputs: [], permissions: [], elicitations: [], commands: [] } as unknown as AgentSnapshot],
    ["s-worker", {
      session: sessions[1]!, runs: [],
      turns: [{ id: "turn-active", sessionId: "s-worker", state: "running", initialInputId: "in-1", startedAt: "2026-01-01T00:00:00Z" }],
      inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot],
    ["s-idle", { session: sessions[2]!, runs: [], turns: [], inputs: [], permissions: [], elicitations: [], commands: [] } as unknown as AgentSnapshot],
  ])
  const operations = makeTestOperations({
    catalog: { native: { snapshot: async () => ({ teamId: "team-1", machineId: "m-1", machineName: "host", workspaces: [{ id: "ws-1", worktrees: [] }, { id: "ws-2", worktrees: [] }], sessions: [] }) } },
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    agents: {
      requireActive: async (id: string) => snapshots.get(id)!,
      journal: { list: async () => sessions, read: async (id: string) => snapshots.get(id)! },
      handle: async (method: string, params: Record<string, unknown>, sender: unknown) => {
        calls.push([method, params, sender])
        return { method, sessionId: params.sessionId, ...(params.turnId ? { turnId: params.turnId } : {}), ...(params.context ? { context: params.context } : {}) }
      },
    },
  })
  return { operations, calls }
}

test("local session lifecycle MCP tools enforce self-protection, delegation scope, and auto-resolve active turn", async () => {
  const { operations, calls } = makeFixture()
  const scope = { sessionId: "s-coord", workspaceId: "ws-1", superAgent: true }

  await assert.rejects(
    dispatchMcp(operations, "_deskfleet/session/archive", { requestId: randomUUID(), sessionId: "s-coord" }, actor, scope),
    /cannot cancel, stop, archive, restore, or delete itself/,
  )
  await assert.rejects(
    dispatchMcp(operations, "_deskfleet/turn/cancel", { requestId: randomUUID(), sessionId: "s-idle" }, actor, scope),
    /no active turn/,
  )

  const cancelled = await dispatchMcp(operations, "_deskfleet/turn/cancel", { requestId: randomUUID(), sessionId: "s-worker" }, actor, scope) as { turnId: string }
  assert.equal(cancelled.turnId, "turn-active")
  assert.deepEqual(calls[0]![2], { ...actor, via: "super_agent_mcp" })

  await dispatchMcp(operations, "_deskfleet/session/stop", { requestId: randomUUID(), sessionId: "s-worker" }, actor, scope)
  await dispatchMcp(operations, "_deskfleet/session/archive", { requestId: randomUUID(), sessionId: "s-worker" }, actor, scope)
  await dispatchMcp(operations, "_deskfleet/session/restore", { requestId: randomUUID(), sessionId: "s-worker" }, actor, scope)
  const forked = await dispatchMcp(operations, "_deskfleet/session/fork", { requestId: randomUUID(), sessionId: "s-idle", title: "Branch B" }, actor, scope) as { context: string }
  assert.equal(forked.context, "worktree")
  await dispatchMcp(operations, "_deskfleet/session/delete", { requestId: randomUUID(), sessionId: "s-idle" }, actor, scope)

  assert.deepEqual(calls.map(c => c[0]), [
    "_deskfleet/turn/cancel",
    "_deskfleet/session/stop",
    "_deskfleet/session/archive",
    "_deskfleet/session/restore",
    "_deskfleet/session/fork",
    "_deskfleet/session/delete",
  ])
})

test("remote session lifecycle MCP tools require allowSessions consent", async t => {
  const { operations } = makeFixture()
  const dir = await mkdtemp(join(tmpdir(), "df-lifecycle-mcp-"))
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }

  for (const op of ["sessionCancel", "sessionStop", "sessionArchive", "sessionRestore", "sessionFork", "sessionDelete"]) {
    await assert.rejects(
      remote.handle("remoteMcp", { source: hosted, operation: op, arguments: { requestId: randomUUID(), sessionId: "s-worker" } }, actor, target),
      /start or message Sessions/,
    )
  }

  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  const cancelled = await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionCancel", arguments: { requestId: randomUUID(), sessionId: "s-worker" },
  }, actor, target) as { turnId: string }
  assert.equal(cancelled.turnId, "turn-active")
  const archived = await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionArchive", arguments: { requestId: randomUUID(), sessionId: "s-worker" },
  }, actor, target) as { method: string }
  assert.equal(archived.method, "_deskfleet/session/archive")
})

test("forwarded lifecycle tools validate the advertised target and normalize retry IDs", async () => {
  const { operations } = makeFixture()
  const scope = { sessionId: "s-coord", workspaceId: "ws-1", superAgent: true }
  const requestId = randomUUID()
  const args = { machineId: "m-2", sessionId: "s-worker", requestId: requestId.toUpperCase() }
  const forward = (overrides: Record<string, unknown>) =>
    dispatchMcp(operations, "remoteMcp/sessionStop", { ...args, ...overrides }, actor, scope, async request => request.arguments)
  assert.deepEqual(await forward({}), { requestId, sessionId: args.sessionId })
  await assert.rejects(forward({ requestId: "invalid" }))
  await assert.rejects(forward({ sessionId: "  " }))
  await assert.rejects(forward({ operationId: requestId }))
})
