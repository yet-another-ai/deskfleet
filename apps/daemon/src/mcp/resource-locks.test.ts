import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import { makeTestOperations } from "./test-fixtures.ts"
import { AgentSessionNotFoundError } from "../agent/store.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { RemoteMcp } from "./remote.ts"
import {
  activeResourceLocks, beginResourceLockClaim, isMissingSessionError,
  persistLiveCommittedResourceLocks, persistSessionResourceLocks, restoreResourceLocks,
  sessionCommittedResourceLocks, sessionResourceLocks,
} from "./resource-locks.ts"

const actor = { kind: "user" as const, userId: "alice", deviceId: "dev-1" }

test("resource locks prevent conflicting non-filesystem claims, surface in telemetry, and auto-release when idle or stopped", async t => {
  const turnStateBySession = new Map<string, "running" | "completed">()
  const sessions: AgentSessionRecord[] = []
  const snapshotFor = (id: string): AgentSnapshot => {
    const state = turnStateBySession.get(id)
    return {
      session: sessions.find(s => s.id === id) ?? {
        id, workspaceId: "ws-1", provider: "codex", title: id,
        context: "worktree", lifecycle: "ready", archiveState: "active",
        lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
      },
      runs: [],
      turns: state ? [{ id: `t-${id}`, sessionId: id, state, initialInputId: "in-1", startedAt: "2026-01-01T00:00:00Z" }] : [],
      inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot
  }

  let nextId = 1
  const operations = makeTestOperations({
    terminals: [],
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    catalog: { native: { snapshot: async () => ({ teamId: "team-1", machineId: "m-1", machineName: "host", workspaces: [{ id: "ws-1", worktrees: [] }], sessions: [] }) } },
    agents: {
      journal: {
        list: async () => sessions,
        read: async (id: string) => snapshotFor(id),
        session: async (id: string) => {
          const session = sessions.find(entry => entry.id === id)
          if (!session) throw new AgentSessionNotFoundError(`Agent Session was not found: ${id}`)
          return session
        },
        command: async () => null,
        commit: async (_current: unknown, changes: { session?: AgentSessionRecord }) => {
          if (changes.session) {
            const index = sessions.findIndex(entry => entry.id === changes.session!.id)
            if (index >= 0) sessions[index] = changes.session
          }
          return []
        },
      },
      handle: async (method: string, params: Record<string, unknown>) => {
        if (method === "_deskfleet/session/create") {
          const id = `s-${nextId++}`
          sessions.push({
            id, workspaceId: "ws-1", provider: "codex", title: String(params.title ?? id),
            context: "worktree", lifecycle: "ready", archiveState: "active",
            lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
          })
          return snapshotFor(id)
        }
        if (method === "_deskfleet/input/submit") {
          const id = String(params.sessionId)
          turnStateBySession.set(id, "running")
          return { operationId: params.operationId, sessionId: id }
        }
        if (method === "_deskfleet/session/subscribe") {
          return snapshotFor(String(params.sessionId))
        }
        return { sessionId: params.sessionId }
      },
    },
  })

  const dir = await mkdtemp(join(tmpdir(), "df-locks-mcp-"))
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }
  const call = (operation: string, args: Record<string, unknown> = {}) =>
    remote.handle("remoteMcp", { source: hosted, operation, arguments: args }, actor, target)

  // Promptless idle session does not retain resource locks until work is submitted.
  await call("sessionCreate", {
    requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
    resourceLocks: ["desktop"],
  })
  assert.deepEqual(await activeResourceLocks(operations.agents), [])

  // First active session claims desktop and port:3000 locks.
  await call("sessionCreate", {
    requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
    prompt: "Run GUI task", resourceLocks: ["Desktop", "port:3000"],
  })
  assert.deepEqual(await activeResourceLocks(operations.agents), [
    { lock: "desktop", sessionId: "s-2" },
    { lock: "port:3000", sessionId: "s-2" },
  ])

  // Discovery telemetry surfaces active resource locks.
  const discovered = await remote.handle("remoteMcpDiscover", hosted, actor, target) as { status: { activeResourceLocks: { lock: string }[] } }
  assert.deepEqual(discovered.status.activeResourceLocks.map(l => l.lock), ["desktop", "port:3000"])

  // Second concurrent task claiming desktop on the same machine is blocked.
  await assert.rejects(
    call("sessionCreate", {
      requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
      prompt: "Conflicting GUI task", resourceLocks: ["desktop"],
    }),
    /Resource lock conflict.*desktop \(held by Session s-2\)/,
  )

  // Explicit forceResourceLock overrides the conflict.
  await call("sessionCreate", {
    requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
    prompt: "Forced GUI task", resourceLocks: ["desktop"], forceResourceLock: true,
  })

  // Stopping s-3 releases its lock; completing turns auto-releases remaining locks.
  await call("sessionStop", { requestId: randomUUID(), sessionId: "s-3" })
  turnStateBySession.set("s-2", "completed")
  assert.deepEqual(await activeResourceLocks(operations.agents), [])
})

test("resource locks survive discovery polls during in-flight submission and transient journal read errors", async t => {
  let failReads = false
  let releaseSubmit!: () => void
  let markSubmitStarted!: () => void
  const inFlightStarted = new Promise<void>(resolve => { markSubmitStarted = resolve })
  const submitGate = new Promise<void>(resolve => { releaseSubmit = resolve })
  const turnStateBySession = new Map<string, "running" | "completed">()
  const sessions: AgentSessionRecord[] = []
  const snapshotFor = (id: string): AgentSnapshot => {
    const state = turnStateBySession.get(id)
    return {
      session: sessions.find(s => s.id === id) ?? {
        id, workspaceId: "ws-1", provider: "codex", title: id,
        context: "worktree", lifecycle: "ready", archiveState: "active",
        lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
      },
      runs: [],
      turns: state ? [{ id: `t-${id}`, sessionId: id, state, initialInputId: "in-1", startedAt: "2026-01-01T00:00:00Z" }] : [],
      inputs: [], permissions: [], elicitations: [], commands: [],
    } as unknown as AgentSnapshot
  }
  const operations = makeTestOperations({
    terminals: [],
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    catalog: { native: { snapshot: async () => ({ teamId: "team-1", machineId: "m-1", machineName: "host", workspaces: [{ id: "ws-1", worktrees: [] }], sessions: [] }) } },
    agents: {
      journal: {
        list: async () => sessions,
        read: async (id: string) => {
          if (failReads) throw new Error("EBUSY transient read failure")
          return snapshotFor(id)
        },
        session: async (id: string) => {
          const session = sessions.find(entry => entry.id === id)
          if (!session) throw new AgentSessionNotFoundError(`Agent Session was not found: ${id}`)
          return session
        },
        command: async () => null,
        commit: async (_current: unknown, changes: { session?: AgentSessionRecord }) => {
          if (changes.session) {
            const index = sessions.findIndex(entry => entry.id === changes.session!.id)
            if (index >= 0) sessions[index] = changes.session
          }
          return []
        },
      },
      handle: async (method: string, params: Record<string, unknown>) => {
        if (method === "_deskfleet/session/create") {
          const id = "s-inflight"
          sessions.push({
            id, workspaceId: "ws-1", provider: "codex", title: id,
            context: "worktree", lifecycle: "ready", archiveState: "active",
            lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
          })
          return snapshotFor(id)
        }
        if (method === "_deskfleet/input/submit") {
          markSubmitStarted()
          await submitGate
          turnStateBySession.set(String(params.sessionId), "running")
          return { operationId: params.operationId, sessionId: String(params.sessionId) }
        }
        if (method === "_deskfleet/session/subscribe") return snapshotFor(String(params.sessionId))
        return { sessionId: params.sessionId }
      },
    },
  })

  const dir = await mkdtemp(join(tmpdir(), "df-locks-race-"))
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }

  const pendingCreate = remote.handle("remoteMcp", {
    source: hosted,
    operation: "sessionCreate",
    arguments: {
      requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
      prompt: "Slow submit", resourceLocks: ["desktop"],
    },
  }, actor, target)
  await inFlightStarted

  // Even before the turn exists in the journal, discovery polling must NOT drop the lock.
  assert.deepEqual(await activeResourceLocks(operations.agents), [{ lock: "desktop", sessionId: "s-inflight" }])
  releaseSubmit()
  await pendingCreate

  // A transient journal read failure must NOT drop an active lock either.
  failReads = true
  assert.deepEqual(await activeResourceLocks(operations.agents), [{ lock: "desktop", sessionId: "s-inflight" }])
  failReads = false
  turnStateBySession.set("s-inflight", "completed")
  assert.deepEqual(await activeResourceLocks(operations.agents), [])

  // Overlapping in-flight claims on the same session keep the lock held when the first claim rolls back.
  const firstClaim = beginResourceLockClaim(operations.agents, "s-inflight", ["desktop"])
  const secondClaim = beginResourceLockClaim(operations.agents, "s-inflight", ["desktop"])
  firstClaim.rollback()
  assert.deepEqual(await activeResourceLocks(operations.agents), [{ lock: "desktop", sessionId: "s-inflight" }])
  turnStateBySession.set("s-inflight", "running")
  secondClaim.commit()
  assert.deepEqual(await activeResourceLocks(operations.agents), [{ lock: "desktop", sessionId: "s-inflight" }])
  turnStateBySession.set("s-inflight", "completed")
  assert.deepEqual(await activeResourceLocks(operations.agents), [])
})

test("live lock persistence re-reads committed locks inside the journal queue", async () => {
  const sessions: AgentSessionRecord[] = [{
    id: "s1", workspaceId: "ws-1", provider: "codex", title: "s1",
    context: "worktree", lifecycle: "ready", archiveState: "active",
    lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  }]
  let chain: Promise<unknown> = Promise.resolve()
  const { agents } = makeTestOperations({
    agents: {
      journal: {
        list: async () => sessions,
        session: async (id: string) => sessions.find(s => s.id === id)!,
        commit: async (_current: unknown, changes: { session?: AgentSessionRecord }) => {
          if (changes.session) {
            const index = sessions.findIndex(entry => entry.id === changes.session!.id)
            if (index >= 0) sessions[index] = changes.session
          }
          return []
        },
        serial: async (_id: string, action: () => Promise<unknown>) => {
          const run = chain.then(() => action())
          chain = run.then(() => undefined, () => undefined)
          return run
        },
      },
    },
  })
  beginResourceLockClaim(agents, "s1", ["desktop"]).commit()
  // Pre-submit style: durable set is live committed ∪ this claim.
  await persistLiveCommittedResourceLocks(agents, "s1", ["usb"])
  assert.deepEqual(sessions[0]?.resourceLocks, ["desktop", "usb"])
  beginResourceLockClaim(agents, "s1", ["usb"]).commit()
  await persistLiveCommittedResourceLocks(agents, "s1")
  assert.deepEqual(sessionCommittedResourceLocks(agents, "s1"), ["desktop", "usb"])
  assert.deepEqual(sessions[0]?.resourceLocks, ["desktop", "usb"])
})

test("committed resource locks persist on the Session record and restore after a WeakMap loss", async () => {
  const sessions: AgentSessionRecord[] = [{
    id: "s-busy", workspaceId: "ws-1", provider: "codex", title: "busy",
    context: "worktree", lifecycle: "ready", archiveState: "active",
    lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    resourceLocks: ["desktop"],
  }]
  const busy = { "s-busy": { busy: true, runState: "running", pendingInputCount: 1, pendingPermissionCount: 0, pendingElicitationCount: 0 } }
  const agentsA = makeTestOperations({
    agents: {
      journal: {
        list: async () => sessions,
        session: async (id: string) => sessions.find(s => s.id === id)!,
        telemetry: async () => busy,
        commit: async (_current: unknown, changes: { session?: AgentSessionRecord }) => {
          if (changes.session) {
            const index = sessions.findIndex(entry => entry.id === changes.session!.id)
            if (index >= 0) sessions[index] = changes.session
          }
          return []
        },
      },
    },
  }).agents
  beginResourceLockClaim(agentsA, "s-busy", ["desktop"]).commit()
  await persistSessionResourceLocks(agentsA.journal, "s-busy", ["desktop"])
  assert.deepEqual(sessions[0]?.resourceLocks, ["desktop"])

  // A new AgentSessions instance has an empty WeakMap; restore rebuilds claims.
  const agentsB = makeTestOperations({
    agents: {
      journal: {
        list: async () => sessions,
        session: async (id: string) => sessions.find(s => s.id === id)!,
        telemetry: async () => busy,
        commit: async (_current: unknown, changes: { session?: AgentSessionRecord }) => {
          if (changes.session) {
            const index = sessions.findIndex(entry => entry.id === changes.session!.id)
            if (index >= 0) sessions[index] = changes.session
          }
          return []
        },
      },
    },
  }).agents
  assert.deepEqual(sessionResourceLocks(agentsB, "s-busy"), [])
  await restoreResourceLocks(agentsB)
  assert.deepEqual(sessionResourceLocks(agentsB, "s-busy"), ["desktop"])
  assert.deepEqual(await activeResourceLocks(agentsB), [{ lock: "desktop", sessionId: "s-busy" }])
})

test("isMissingSessionError matches only session-not-found errors and rejects generic storage/schema errors", () => {
  assert.equal(isMissingSessionError(new AgentSessionNotFoundError()), true)
  assert.equal(isMissingSessionError(new Error("Agent Session was not found")), true)
  assert.equal(isMissingSessionError(new Error("Session 42 was not found on this machine")), true)
  assert.equal(isMissingSessionError(new Error("Session does not exist")), true)
  assert.equal(isMissingSessionError(new Error("Unknown session: s-1")), true)

  assert.equal(isMissingSessionError(new Error("linked command does not exist")), false)
  assert.equal(isMissingSessionError(new Error("SQLite table not found: agent_sessions")), false)
  assert.equal(isMissingSessionError(new Error("WAL file was deleted")), false)
  assert.equal(isMissingSessionError(Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" })), false)
})
