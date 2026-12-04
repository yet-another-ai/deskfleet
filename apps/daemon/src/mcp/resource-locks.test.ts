import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { MachineOperations } from "../machine/operations.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { RemoteMcp } from "./remote.ts"
import { activeResourceLocks } from "./resource-locks.ts"

const actor = { kind: "user" as const, userId: "alice", deviceId: "dev-1" }

test("resource locks prevent conflicting non-filesystem claims, surface in telemetry, and auto-release when idle or stopped", async t => {
  let turnState: "running" | "completed" = "running"
  const sessions: AgentSessionRecord[] = [
    {
      id: "s-1", workspaceId: "ws-1", provider: "codex", title: "GUI task",
      context: "worktree", lifecycle: "ready", archiveState: "active",
      lastEventSeq: "1", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    },
  ]
  const snapshotFor = (id: string): AgentSnapshot => ({
    session: sessions.find(s => s.id === id) ?? { ...sessions[0]!, id },
    runs: [],
    turns: [{ id: "t-1", sessionId: id, state: turnState, initialInputId: "in-1", startedAt: "2026-01-01T00:00:00Z" }],
    inputs: [], permissions: [], elicitations: [], commands: [],
  }) as unknown as AgentSnapshot

  let nextId = 1
  const operations = {
    terminals: { list: () => [] },
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    catalog: { native: { snapshot: async () => ({ teamId: "team-1", machineId: "m-1", machineName: "host", workspaces: [{ id: "ws-1" }], sessions: [] }) } },
    agents: {
      journal: {
        list: async () => sessions,
        read: async (id: string) => snapshotFor(id),
        command: async () => null,
      },
      handle: async (method: string, params: Record<string, unknown>) => {
        if (method === "_deskfleet/session/create") {
          const id = `s-${nextId++}`
          if (!sessions.some(s => s.id === id)) {
            sessions.push({ ...sessions[0]!, id, title: String(params.title ?? id) })
          }
          return snapshotFor(id)
        }
        return { sessionId: params.sessionId }
      },
    },
  } as unknown as MachineOperations

  const dir = await mkdtemp(join(tmpdir(), "df-locks-mcp-"))
  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }
  const call = (operation: string, args: Record<string, unknown> = {}) =>
    remote.handle("remoteMcp", { source: hosted, operation, arguments: args }, actor, target)

  // First session claims desktop and port:3000 locks.
  await call("sessionCreate", {
    requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
    resourceLocks: ["Desktop", "port:3000"],
  })
  assert.deepEqual(await activeResourceLocks(operations.agents), [
    { lock: "desktop", sessionId: "s-1" },
    { lock: "port:3000", sessionId: "s-1" },
  ])

  // Discovery telemetry surfaces active resource locks.
  const discovered = await remote.handle("remoteMcpDiscover", hosted, actor, target) as { status: { activeResourceLocks: { lock: string }[] } }
  assert.deepEqual(discovered.status.activeResourceLocks.map(l => l.lock), ["desktop", "port:3000"])

  // Second concurrent task claiming desktop on the same machine is blocked.
  await assert.rejects(
    call("sessionCreate", {
      requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
      resourceLocks: ["desktop"],
    }),
    /Resource lock conflict.*desktop \(held by Session s-1\)/,
  )

  // Explicit forceResourceLock overrides the conflict.
  await call("sessionCreate", {
    requestId: randomUUID(), workspaceId: "ws-1", provider: "codex", context: "worktree",
    resourceLocks: ["desktop"], forceResourceLock: true,
  })

  // Stopping s-2 releases its lock; completing turns auto-releases remaining locks.
  await call("sessionStop", { requestId: randomUUID(), sessionId: "s-2" })
  turnState = "completed"
  assert.deepEqual(await activeResourceLocks(operations.agents), [])
})
