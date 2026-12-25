import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { SystemStatus } from "@deskfleet/protocol/system"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { makeTestOperations, makeTestSnapshot } from "./test-fixtures.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { dispatchMcp } from "./dispatch.ts"
import { RemoteMcp } from "./remote.ts"
import { collectMachineRuntimeStatus, enrichSessionRecords, summarizeSessionSnapshot } from "./telemetry.ts"

const sampleSystem: SystemStatus = {
  sampledAt: 1_700_000_000_000,
  cpuUsagePercent: 24.5,
  memoryUsedBytes: 8_000_000_000,
  memoryTotalBytes: 32_000_000_000,
  swapUsedBytes: 0,
  swapTotalBytes: 4_000_000_000,
  cpuModel: "Test CPU",
  logicalCpuCount: 8,
  os: "linux",
  arch: "x64",
  uptimeSeconds: 3600,
  daemonVersion: "0.27.1",
}

const sampleTerminals: TerminalSummary[] = [
  { id: "t1", title: "dev", cwd: "/repo", cols: 80, rows: 24, status: "running" },
  { id: "t2", title: "done", cwd: "/repo", cols: 80, rows: 24, status: "exited", exitCode: 0 },
]

function makeOperations() {
  const sessions: AgentSessionRecord[] = [
    {
      id: "s-busy-dir", workspaceId: "ws-1", provider: "codex", title: "Busy Dir",
      context: "directory", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "5", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:01:00Z",
    },
    {
      id: "s-idle-wt", workspaceId: "ws-1", provider: "claude", title: "Idle WT",
      context: "worktree", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "2", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:01:00Z",
    },
    {
      id: "s-archived", workspaceId: "ws-1", provider: "codex", title: "Archived",
      context: "worktree", lifecycle: "ready", archiveState: "archived",
      lastEventSeq: "10", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:01:00Z",
    },
    {
      id: "s-super", workspaceId: "ws-1", provider: "codex", title: "Super",
      context: "directory", lifecycle: "ready", archiveState: "active", superAgent: true,
      lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:01:00Z",
    },
  ]
  const snapshots = new Map<string, AgentSnapshot>([
    ["s-busy-dir", {
      session: sessions[0]!,
      runs: [{ sessionId: "s-busy-dir", generation: 1, state: "running", startedAt: "2026-01-01T00:00:00Z" }],
      turns: [{ id: "turn-1", sessionId: "s-busy-dir", state: "running", initialInputId: "in-1", startedAt: "2026-01-01T00:00:00Z" }],
      inputs: [{ id: "in-2", sessionId: "s-busy-dir", submissionCommandId: "c1", author: { kind: "user" }, content: [], acceptedSeq: "4", state: "pending", requestedDelivery: "backlog", createdAt: "2026-01-01T00:00:00Z" }],
      permissions: [{ id: "p-1", sessionId: "s-busy-dir", turnId: "turn-1", state: "pending", request: {} as never, createdAt: "2026-01-01T00:00:00Z" }],
      elicitations: [],
      commands: [],
    } as unknown as AgentSnapshot],
    ["s-idle-wt", {
      session: sessions[1]!,
      runs: [{ sessionId: "s-idle-wt", generation: 1, state: "running", startedAt: "2026-01-01T00:00:00Z" }],
      turns: [{ id: "turn-old", sessionId: "s-idle-wt", state: "completed", initialInputId: "in-0", startedAt: "2026-01-01T00:00:00Z" }],
      inputs: [],
      permissions: [],
      elicitations: [],
      commands: [],
    } as unknown as AgentSnapshot],
    ["s-super", makeTestSnapshot(sessions[3]!)],
  ])
  const operations = makeTestOperations({
    systemStatus: async () => sampleSystem,
    terminals: sampleTerminals,
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    catalog: {
      native: {
        snapshot: async () => ({
          teamId: "team-1", machineId: "m-1", machineName: "dev-box",
          workspaces: [{
            id: "ws-1", name: "repo",
            worktrees: [
              { id: "wt-main", workspaceId: "ws-1", directories: [{ path: "/repo" }] },
              { id: "wt-1", workspaceId: "ws-1", sessionId: "s-idle-wt", directories: [{ path: "/wt/s-idle-wt" }] },
            ],
          }],
          sessions: [],
        }),
      },
    },
    agents: {
      requireActive: async (id: string) => snapshots.get(id) ?? makeTestSnapshot(sessions.find(s => s.id === id)!),
      journal: {
        list: async () => sessions,
        read: async (id: string) => snapshots.get(id)!,
      },
    },
  })
  return { operations, sessions, snapshots }
}

test("summarizeSessionSnapshot and enrichSessionRecords expose live run state, counts, and worktree paths", async () => {
  const { operations, sessions, snapshots } = makeOperations()
  const summary = summarizeSessionSnapshot(snapshots.get("s-busy-dir")!, ["/repo"])
  assert.deepEqual(summary, {
    runState: "running",
    busy: true,
    activeTurnId: "turn-1",
    pendingInputCount: 1,
    pendingPermissionCount: 1,
    pendingElicitationCount: 0,
    worktreePaths: ["/repo"],
  })

  const enriched = await enrichSessionRecords(operations, sessions, { includeWorktreePaths: true })
  assert.equal(enriched[0]!.runtime?.busy, true)
  assert.equal(enriched[0]!.runtime?.activeTurnId, "turn-1")
  assert.equal(enriched[1]!.runtime?.busy, false)
  assert.deepEqual(enriched[1]!.runtime?.worktreePaths, ["/wt/s-idle-wt"])
  assert.equal(enriched[2]!.runtime?.runState, "archived")
})

test("telemetry batches active sessions without fetching historical inputs and tolerates a deleted session", async () => {
  const { operations, sessions, snapshots } = makeOperations()
  const pages: string[][] = []
  operations.agents.journal.read = async () => assert.fail("telemetry must not hydrate snapshots")
  operations.agents.journal.telemetry = async ids => {
    pages.push(ids)
    return { "s-busy-dir": summarizeSessionSnapshot(snapshots.get("s-busy-dir")!) }
  }
  const records = await enrichSessionRecords(operations, sessions)
  assert.deepEqual(pages, [["s-busy-dir", "s-idle-wt", "s-super"]])
  assert.equal(records[0]!.runtime?.activeTurnId, "turn-1")
  assert.equal(records[1]!.runtime, undefined)
  assert.equal(records[2]!.runtime?.runState, "archived")
})

test("collectMachineRuntimeStatus aggregates system metrics, terminals, and busy directory workspaces", async () => {
  const { operations } = makeOperations()
  const status = await collectMachineRuntimeStatus(operations, { includeTerminals: true })
  assert.ok(status)
  assert.equal(status.system?.os, "linux")
  assert.equal(status.activeSessionCount, 3)
  assert.equal(status.busySessionCount, 1)
  assert.equal(status.activeTurnCount, 1)
  assert.equal(status.pendingInputCount, 1)
  assert.equal(status.pendingPermissionCount, 1)
  assert.deepEqual(status.activeDirectoryWorkspaces, ["ws-1"])
  assert.equal(status.activeTerminalCount, 1)
  assert.equal(status.terminals?.length, 2)
})

test("remoteMcpDiscover hides status when denied and exposes status when authorized", async t => {
  const dir = await mkdtemp(join(tmpdir(), "df-telemetry-"))
  const { operations } = makeOperations()
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const user = { kind: "user" as const, userId: "u1", deviceId: "d1" }
  const target = { teamId: "team-1", machineId: "m-1" }

  const denied = await remote.handle("remoteMcpDiscover", hosted, user, target) as Record<string, unknown>
  assert.equal(denied.allowRead, false)
  assert.equal("status" in denied, false)

  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  const allowed = await remote.handle("remoteMcpDiscover", hosted, user, target) as { status: { activeTurnCount: number; activeDirectoryWorkspaces: string[]; system: SystemStatus } }
  assert.equal(allowed.status.activeTurnCount, 1)
  assert.deepEqual(allowed.status.activeDirectoryWorkspaces, ["ws-1"])
  assert.equal(allowed.status.system.cpuUsagePercent, 24.5)

  const machine = await remote.handle("remoteMcp", { source: hosted, operation: "machine", arguments: {} }, user, target) as { runtimeStatus: { terminals: TerminalSummary[] } }
  assert.equal(machine.runtimeStatus.terminals.length, 2)

  const localContext = await dispatchMcp(operations, "catalogList", {}, user, { sessionId: "s-super", workspaceId: "ws-1", superAgent: true }) as { runtimeStatus: { activeTurnCount: number } }
  assert.equal(localContext.runtimeStatus.activeTurnCount, 1)
})

test("telemetry propagates non-missing journal and catalog read failures instead of fabricating empty counts", async () => {
  const { operations, sessions } = makeOperations()
  for (const error of [
    new Error("SQLITE_BUSY: database is locked"),
    new Error("linked command does not exist"),
    new Error("SQLite table not found: agent_sessions"),
  ]) {
    operations.agents.journal.telemetry = async () => { throw error }
    await assert.rejects(enrichSessionRecords(operations, [sessions[0]!]), error)
    await assert.rejects(collectMachineRuntimeStatus(operations), error)
  }

  const { operations: ops2 } = makeOperations()
  ops2.agents.journal.list = async () => { throw new Error("journal list failed") }
  await assert.rejects(collectMachineRuntimeStatus(ops2), /journal list failed/)
})
