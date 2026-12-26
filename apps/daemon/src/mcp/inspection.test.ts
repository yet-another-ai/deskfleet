import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { dispatchMcp } from "./dispatch.ts"
import { RemoteMcp } from "./remote.ts"

const actor = { kind: "user" as const, userId: "alice", deviceId: "dev-1" }

test("remote read-only file list/read, schedules, workspace update/delete, and provider probe/usage work with live permissions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "df-inspect-mcp-"))
  const textFile = join(dir, "sample.txt")
  const binFile = join(dir, "sample.bin")
  await writeFile(textFile, "line1\nline2\nline3\nline4\n")
  await writeFile(binFile, Buffer.from([0x00, 0x01, 0x02]))

  const calls: unknown[] = []
  const schedules = [{ id: "sch-1", workspaceId: "10", title: "Nightly" }, { id: "sch-2", workspaceId: "20", title: "Weekly" }]
  const superSnap = makeTestSnapshot(makeTestSessionRecord("s-super", { workspaceId: "10", superAgent: true }))
  const operations = makeTestOperations({
    catalog: {
      native: { snapshot: async () => ({ teamId: "team-1", machineId: "m-1", machineName: "host", workspaces: [{ id: "10", worktrees: [] }], sessions: [] }) },
      handle: async (request: unknown) => { calls.push(["catalog", request]); return { updated: true } },
    },
    providers: {
      metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }),
      get: (id: string) => ({ id, template: "codex", name: "Codex" }),
    },
    setup: {
      probe: async (config: { id: string }) => ({ status: "ready", provider: config.id }),
    },
    agents: {
      requireActive: async () => superSnap,
      journal: { list: async () => [], read: async () => superSnap },
      handle: async (method: string, params: Record<string, unknown>) => {
        calls.push([method, params])
        if (method === "_deskfleet/agent/usage") return [{ label: "5h", remainingPercent: 85 }]
        return {}
      },
    },
    handle: async (method: string, params: unknown) => {
      calls.push([method, params])
      if (method === "scheduleList") return schedules
      return { ok: true, method, params }
    },
  })

  const remote = new RemoteMcp(dir, operations)
  t.after(async () => { remote.close(); await rm(dir, { recursive: true, force: true }) })
  const hosted = { kind: "superAgent" as const, teamId: "team-1", sessionId: "cloud-1" }
  const target = { teamId: "team-1", machineId: "m-1" }
  const call = (operation: string, args: Record<string, unknown> = {}) =>
    remote.handle("remoteMcp", { source: hosted, operation, arguments: args }, actor, target)

  await assert.rejects(call("fileList", { path: dir }), /does not allow/)
  await assert.rejects(call("schedules"), /does not allow/)

  await writeRemoteAgentSettings(dir, { allowRead: false, allowOperate: false, allowSuperAgent: true })

  // File list and bounded text read
  const listed = await call("fileList", { path: dir }) as { entries: { name: string }[] }
  assert.ok(listed.entries.some(e => e.name === "sample.txt"))
  const read = await call("fileReadText", { path: textFile, startLine: 2, maxLines: 2 }) as { text: string; startLine: number; endLine: number; truncated: boolean }
  assert.equal(read.text, "line2\nline3")
  assert.equal(read.startLine, 2)
  assert.equal(read.endLine, 3)
  assert.equal(read.truncated, true)
  await assert.rejects(call("fileReadText", { path: binFile }), /Binary/)

  // Remote schedules
  assert.deepEqual(await call("schedules", { workspaceId: "10" }), [{ id: "sch-1", workspaceId: "10", title: "Nightly" }])
  const schedule = {
    title: "Check", prompt: "Run", enabled: true, target: { kind: "new", provider: "codex", context: "worktree" },
    trigger: { kind: "weekly", time: "09:00", timeZone: "Asia/Shanghai", weekdays: [1, 2, 3, 4, 5] },
  }
  const operationId = crypto.randomUUID()
  for (let attempt = 0; attempt < 2; attempt++) {
    await call("scheduleCreate", { workspaceId: "10", schedule, operationId })
    assert.deepEqual(calls.at(-1), ["scheduleCreate", { schedule: { ...schedule, workspaceId: "10" }, operationId }])
  }
  for (const operation of ["scheduleUpdate", "scheduleRun", "scheduleDelete"]) {
    const input = { operationId: crypto.randomUUID(), scheduleId: "sch-1", ...(operation === "scheduleUpdate" && { changes: { enabled: false } }) }
    await call(operation, input)
    assert.deepEqual(calls.at(-1), [operation, input])
  }
  await assert.rejects(call("scheduleRun", { scheduleId: "sch-1" }), /operationId/)

  // Workspace update/delete
  assert.deepEqual(await call("workspaceUpdate", { workspaceId: "10", name: "Renamed", directories: [{ path: "/repo" }] }), { updated: true })
  assert.partialDeepStrictEqual(await call("workspaceDelete", { workspaceId: "10" }), { ok: true, method: "workspaceDelete" })

  // Provider probe and usage (remote + local)
  assert.deepEqual(await call("providerProbe", { provider: "codex" }), { status: "ready", provider: "codex" })
  assert.deepEqual(await call("agentUsage", { provider: "codex" }), [{ label: "5h", remainingPercent: 85 }])

  const localScope = { sessionId: "s-super", workspaceId: "10", superAgent: true }
  assert.deepEqual(await dispatchMcp(operations, "providerProbe", { provider: "codex" }, actor, localScope), { status: "ready", provider: "codex" })
  assert.deepEqual(await dispatchMcp(operations, "_deskfleet/agent/usage", { provider: "codex" }, actor, localScope), [{ label: "5h", remainingPercent: 85 }])
  assert.deepEqual(await dispatchMcp(operations, "workspaceUpdate", { workspaceId: "10", name: "LocalRenamed", directories: [{ path: "/repo" }] }, actor, localScope), { updated: true })

  // Large file paging past 256 KiB reads later lines and reports accurate totalLines.
  const largePath = join(dir, "large.log")
  const totalLines = 5_000
  const lines = Array.from({ length: totalLines }, (_, idx) => `line-${idx + 1}-${"x".repeat(60)}`)
  await writeFile(largePath, lines.join("\n"))
  const tailRead = await call("fileReadText", { path: largePath, startLine: 4_998, maxLines: 5 }) as {
    startLine: number; endLine: number; totalLines: number; truncated: boolean; text: string
  }
  assert.equal(tailRead.startLine, 4_998)
  assert.equal(tailRead.endLine, 5_000)
  assert.equal(tailRead.totalLines, totalLines)
  assert.equal(tailRead.truncated, false)
  assert.match(tailRead.text, /^line-4998-/)
  assert.match(tailRead.text, /line-5000-/)
})
