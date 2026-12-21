import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentCommand, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { dispatchMcp } from "./dispatch.ts"
import { RemoteMcp } from "./remote.ts"

const actor = { kind: "user" as const, userId: "alice", deviceId: "dev-1" }

function makeFixture() {
  const calls: unknown[] = []
  const commands = new Map<string, AgentCommand>()
  const sessions: AgentSessionRecord[] = [
    {
      id: "s-dir-busy", workspaceId: "ws-1", provider: "codex", title: "Busy Dir",
      context: "directory", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "3", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "s-wt-1", workspaceId: "ws-1", provider: "codex", title: "WT",
      context: "worktree", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "2", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "s-other-ws", workspaceId: "ws-2", provider: "codex", title: "Other",
      context: "directory", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "s-super", workspaceId: "ws-1", provider: "codex", title: "Coordinator",
      context: "directory", lifecycle: "ready", archiveState: "active", superAgent: true,
      lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
  ]
  const snapshots = new Map<string, AgentSnapshot>([
    ["s-dir-busy", {
      session: sessions[0]!,
      runs: [{ sessionId: "s-dir-busy", generation: 1, state: "running", startedAt: "2026-01-01T00:00:00Z" }],
      turns: [{ id: "t-1", sessionId: "s-dir-busy", state: "running", initialInputId: "in-1", startedAt: "2026-01-01T00:00:00Z" }],
      inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot],
    ["s-wt-1", {
      session: sessions[1]!, runs: [], turns: [], inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot],
    ["s-other-ws", {
      session: sessions[2]!, runs: [], turns: [], inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot],
    ["s-super", {
      session: sessions[3]!, runs: [], turns: [{ id: "t-sup", sessionId: "s-super", state: "running", initialInputId: "in-s", startedAt: "2026-01-01T00:00:00Z" }],
      inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot],
  ])
  const operations = makeTestOperations({
    catalog: {
      native: {
        snapshot: async () => ({
          teamId: "team-1", machineId: "m-1", machineName: "host",
          workspaces: [{ id: "ws-1", name: "Repo 1", worktrees: [] }, { id: "ws-2", name: "Repo 2", worktrees: [] }],
          sessions: [],
        }),
      },
    },
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    agents: {
      requireActive: async (id: string) => snapshots.get(id)!,
      journal: {
        list: async () => sessions,
        read: async (id: string) => snapshots.get(id)!,
        session: async (id: string) => sessions.find(s => s.id === id),
        id: async () => String(commands.size + 1),
        event: () => ({}),
        command: async (id: string) => commands.get(id),
        commands: async () => [...commands.values()],
        serial: async (_id: string, work: () => Promise<unknown>) => work(),
        commit: async (_session: unknown, change: { command: AgentCommand }) => commands.set(change.command.operationId, change.command),
      },
      handle: async (method: string, params: Record<string, unknown>, ...rest: unknown[]) => {
        calls.push([method, params, ...rest])
        if (method === "_deskfleet/session/create") {
          const snap = makeTestSnapshot(makeTestSessionRecord("s-new", {
            workspaceId: params.workspaceId as string | undefined,
            context: (params.context as "directory" | "worktree" | undefined) ?? "directory",
          }))
          snapshots.set("s-new", snap)
          return snap
        }
        if (method === "_deskfleet/session/subscribe") {
          return snapshots.get(String(params.sessionId)) ?? makeTestSnapshot(String(params.sessionId))
        }
        if (method === "_deskfleet/git/branches") return { workspaceId: params.workspaceId, defaultBranch: "main", branches: ["main", "feat/x"] }
        if (method === "_deskfleet/git/status") return { sessionId: params.sessionId, repositories: [{ id: "r1", branch: "main", dirty: true }] }
        if (method === "_deskfleet/git/diff") return { path: params.path, diff: "@@ -1 +1 @@" }
        return {}
      },
    },
  })
  return { operations, calls, commands }
}

test("local and remote Git MCP tools enforce scope, validation, and read permission", async t => {
  const { operations, calls } = makeFixture()
  const wsScope = { sessionId: "s-wt-1", workspaceId: "ws-1" }

  assert.deepEqual(await dispatchMcp(operations, "_deskfleet/git/branches", {}, actor, wsScope), {
    workspaceId: "ws-1", defaultBranch: "main", branches: ["main", "feat/x"],
  })
  await assert.rejects(dispatchMcp(operations, "_deskfleet/git/branches", { workspaceId: "ws-2" }, actor, wsScope), /outside/)
  await assert.rejects(dispatchMcp(operations, "_deskfleet/git/status", { sessionId: "s-other-ws" }, actor, wsScope), /outside/)
  assert.deepEqual(await dispatchMcp(operations, "_deskfleet/git/status", { sessionId: "s-wt-1", mode: "base" }, actor, wsScope), {
    sessionId: "s-wt-1", repositories: [{ id: "r1", branch: "main", dirty: true }],
  })
  await assert.rejects(
    dispatchMcp(operations, "_deskfleet/git/diff", { sessionId: "s-wt-1", repositoryId: "r1", path: "a.ts", kind: "branch" }, actor, wsScope),
    /mode='base'/,
  )
  assert.deepEqual(
    await dispatchMcp(operations, "_deskfleet/git/diff", { sessionId: "s-wt-1", repositoryId: "r1", path: "a.ts", kind: "branch", mode: "base" }, actor, wsScope),
    { path: "a.ts", diff: "@@ -1 +1 @@" },
  )
  await dispatchMcp(operations, "_deskfleet/git/diff", {
    sessionId: "s-wt-1", repositoryId: "r1", path: "a.ts", kind: "unstaged", ignoreWhitespace: true, includeContext: true,
  }, actor, wsScope)
  assert.deepEqual((calls.at(-1) as [string, Record<string, unknown>])[1], {
    sessionId: "s-wt-1", repositoryId: "r1", path: "a.ts", kind: "unstaged", ignoreWhitespace: true, includeContext: true,
  })

  const dir = await mkdtemp(join(tmpdir(), "df-git-mcp-"))
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }

  await assert.rejects(remote.handle("remoteMcp", { source: hosted, operation: "gitBranches", arguments: { workspaceId: "ws-1" } }, actor, target), /does not allow/)
  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  assert.deepEqual(
    await remote.handle("remoteMcp", { source: hosted, operation: "gitBranches", arguments: { workspaceId: "ws-1" } }, actor, target),
    { workspaceId: "ws-1", defaultBranch: "main", branches: ["main", "feat/x"] },
  )
  assert.deepEqual(
    await remote.handle("remoteMcp", { source: hosted, operation: "gitStatus", arguments: { sessionId: "s-wt-1" } }, actor, target),
    { sessionId: "s-wt-1", repositories: [{ id: "r1", branch: "main", dirty: true }] },
  )
  assert.ok(calls.length >= 5)
})

test("concurrent directory conflict guard blocks colliding directory dispatches while permitting worktree or explicit override", async t => {
  const { operations } = makeFixture()
  const dir = await mkdtemp(join(tmpdir(), "df-conflict-mcp-"))
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }

  // Busy directory session s-dir-busy blocks another directory session dispatch on ws-1.
  await assert.rejects(
    remote.handle("remoteMcp", {
      source: hosted, operation: "sessionCreate",
      arguments: { requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "directory", prompt: "Edit files" },
    }, actor, target),
    /already has active directory Session\(s\): s-dir-busy.*worktree/,
  )

  // Promptless idle directory session creation is allowed; dispatching to it later is still guarded by sessionSend.
  const idleDir = await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionCreate",
    arguments: { requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "directory" },
  }, actor, target) as { session: { id: string; context: string } }
  assert.equal(idleDir.session.context, "directory")

  // Worktree context succeeds without conflict.
  const wtCreated = await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionCreate",
    arguments: { requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree", baseBranch: "main" },
  }, actor, target) as { session: { id: string; context: string } }
  assert.equal(wtCreated.session.context, "worktree")

  // Explicit allowConcurrentDirectory=true overrides the guard.
  const forced = await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionCreate",
    arguments: { requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "directory", prompt: "Override edit", allowConcurrentDirectory: true },
  }, actor, target) as { session: { id: string; context: string } }
  assert.equal(forced.session.context, "directory")

  // Unoccupied workspace ws-2 succeeds with directory context.
  const otherWs = await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionCreate",
    arguments: { requestId: randomUUID(), workspaceId: "ws-2", provider: "codex", context: "directory" },
  }, actor, target) as { session: { id: string; workspaceId: string } }
  assert.equal(otherWs.session.workspaceId, "ws-2")

  // Sending a prompt to another directory session on ws-1 while s-dir-busy is running is also blocked.
  const dirSessions = await operations.agents.journal.list()
  ;(dirSessions as AgentSessionRecord[]).push({
    id: "s-dir-idle", workspaceId: "ws-1", provider: "codex", title: "Idle Dir",
    context: "directory", lifecycle: "ready", archiveState: "active",
    lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  })
  const origRead = operations.agents.journal.read
  operations.agents.journal.read = async (id: string) => id === "s-dir-idle"
    ? ({ session: dirSessions.find(s => s.id === "s-dir-idle")!, runs: [], turns: [], inputs: [], permissions: [], elicitations: [], commands: [] } as unknown as AgentSnapshot)
    : origRead(id)
  await assert.rejects(
    remote.handle("remoteMcp", {
      source: hosted, operation: "sessionSend",
      arguments: { requestId: randomUUID(), sessionId: "s-dir-idle", prompt: "Edit files" },
    }, actor, target),
    /already has active directory Session\(s\): s-dir-busy/,
  )
  // Explicit allowConcurrentDirectory=true permits the send.
  await remote.handle("remoteMcp", {
    source: hosted, operation: "sessionSend",
    arguments: { requestId: randomUUID(), sessionId: "s-dir-idle", prompt: "Edit files", allowConcurrentDirectory: true },
  }, actor, target)

  // Non-missing journal read errors fail closed instead of bypassing conflict checks,
  // including storage/schema errors whose text happens to mention "not found", "deleted", or "does not exist".
  for (const error of [
    new Error("SQLITE_BUSY: database is locked"),
    new Error("linked command does not exist"),
    new Error("SQLite table not found: agent_sessions"),
    new Error("WAL file was deleted"),
    Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" }),
  ]) {
    operations.agents.journal.read = async (id: string) => {
      if (id === "s-dir-busy") throw error
      return origRead(id)
    }
    await assert.rejects(
      remote.handle("remoteMcp", {
        source: hosted, operation: "sessionCreate",
        arguments: { requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "directory", prompt: "Should fail closed" },
      }, actor, target),
      error,
    )
  }
})
