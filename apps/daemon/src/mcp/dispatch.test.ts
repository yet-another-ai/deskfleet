import { randomUUID } from "node:crypto"
import type { AgentCommand } from "@deskfleet/protocol/agent"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"
import { dispatchMcp } from "./dispatch.ts"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { dispatchRemoteFileTransfer, RemoteMcpFileEndpoint } from "./files.ts"
import { RemoteMcp } from "./remote.ts"

const actor = { kind: "user" as const, userId: "creator", deviceId: "login" }
const scope = { sessionId: "1", workspaceId: "10" }
const machineScope = { sessionId: "40" }

function fixture() {
  const journalCommands = new Map<string, AgentCommand>()
  const calls: unknown[] = []
  const tasks = [{ id: "a", workspaceId: "10" }, { id: "b", workspaceId: "20" }]
  const sessions = [
    makeTestSessionRecord("1", { workspaceId: "10" }),
    makeTestSessionRecord("2", { workspaceId: "20" }),
    makeTestSessionRecord("40"),
    makeTestSessionRecord("41"),
  ]
  const snapshotFor = (id: string) => makeTestSnapshot(sessions.find(session => session.id === id)!)
  const operations = makeTestOperations({
    agents: {
      requireActive: async (id: string) => snapshotFor(id),
      journal: {
        list: async () => sessions,
        read: async (id: string) => snapshotFor(id),
        session: async (id: string) => sessions.find(session => session.id === id),
        id: async () => String(journalCommands.size + 1), event: () => ({}),
        command: async (id: string) => journalCommands.get(id), commands: async () => [...journalCommands.values()],
        serial: async (_id: string, work: () => Promise<unknown>) => work(),
        commit: async (_session: unknown, change: { command: AgentCommand }) => journalCommands.set(change.command.operationId, change.command),
      },
      handle: async (method: string, params: Record<string, unknown>, ...args: unknown[]) => {
        calls.push([method, params, ...args])
        if (method === "_deskfleet/agent/configuration") {
          return {
            provider: { id: params.provider, name: "Codex" },
            models: { id: "model", currentValue: (params.model as string | undefined) ?? "gpt-5", options: [{ id: "gpt-5", name: "GPT-5" }, { id: "gpt-5-mini", name: "GPT-5 Mini" }] },
            reasoningEfforts: { id: "reasoning_effort", currentValue: "medium", options: [{ id: "low", name: "Low" }, { id: "medium", name: "Medium" }] },
            modes: { id: "mode", currentValue: "agent", options: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }] },
            configOptions: [
              { id: "model", category: "model", name: "Model", type: "select", currentValue: "gpt-5", options: [] },
              { id: "fast_mode", name: "Fast mode", type: "boolean", currentValue: false },
            ],
            promptCapabilities: { image: true },
            commands: [{ name: "help", description: "Help" }],
            skills: [{ id: "s1", name: "skill", description: "Skill", invocation: "/skill" }],
            matrix: { configurations: [], transitions: [], complete: true },
          }
        }
        if (method === "_deskfleet/session/create") return makeTestSnapshot(makeTestSessionRecord("50", { workspaceId: params.workspaceId as string | undefined }))
        if (method === "_deskfleet/session/switch-agent") return makeTestSnapshot(makeTestSessionRecord(String(params.sessionId), { provider: String(params.provider) }))
        if (method === "_deskfleet/session/configure") return { provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null }
        if (method === "_deskfleet/input/submit") return { operationId: params.operationId, commandId: "cmd-1", sessionId: params.sessionId, inputId: "in-1" }
        return "history"
      },
    },
    catalog: {
      native: {
        snapshot: async () => ({
          teamId: "1", machineId: "1", machineName: "host",
          workspaces: [{ id: "10", worktrees: [] }, { id: "20", worktrees: [] }],
          sessions: [
            { id: "100", sessionId: "40", directories: [{ path: "/home/a" }] },
            { id: "101", sessionId: "41", directories: [{ path: "/home/b" }] },
          ],
        }),
      },
      handle: async (request: unknown) => {
        calls.push(["catalog", request])
        return { id: "30", ...(request as { params: Record<string, unknown> }).params }
      },
    },
    providers: { metadata: () => ({ providers: [{ id: "codex", name: "Codex" }] }) },
    handle: async (method: string, ...args: unknown[]) => {
      if (method === "scheduleList") return tasks
      calls.push([method, ...args]); return "accepted"
    },
  })
  return { calls, operations }
}

test("MCP discovery filters Workspace resources and never exposes provider launch secrets", async () => {
  const { operations } = fixture()
  assert.deepEqual(await dispatchMcp(operations, "catalogList", {}, actor, scope), {
    teamId: "1", machineId: "1", machineName: "host", sessionId: "1", workspaceId: "10",
    workspaces: [{ id: "10", worktrees: [] }], sessions: [],
  })
  assert.partialDeepStrictEqual(await dispatchMcp(operations, "_deskfleet/session/list", {}, actor, scope), [
    { id: "1", workspaceId: "10", runtime: { runState: "idle", busy: false } },
  ])
  assert.deepEqual(await dispatchMcp(operations, "scheduleList", {}, actor, scope), [{ id: "a", workspaceId: "10" }])
  assert.deepEqual(await dispatchMcp(operations, "providerList", {}, actor, scope), { providers: [{ id: "codex", name: "Codex" }] })
})

test("machine-scoped MCP sees and delegates into Workspaces while isolating other machine-scoped Sessions", async () => {
  const { operations, calls } = fixture()
  assert.partialDeepStrictEqual(await dispatchMcp(operations, "catalogList", {}, actor, machineScope), {
    teamId: "1", machineId: "1", machineName: "host", sessionId: "40",
    workspaces: [{ id: "10", worktrees: [] }, { id: "20", worktrees: [] }],
    sessions: [{ id: "100", sessionId: "40", directories: [{ path: "/home/a" }] }],
    runtimeStatus: { activeSessionCount: 4, busySessionCount: 0, activeTerminalCount: 0 },
  })
  const listed = await dispatchMcp(operations, "_deskfleet/session/list", {}, actor, machineScope) as Array<{ id: string; workspaceId?: string; runtime?: { runState: string; busy: boolean } }>
  assert.deepEqual(listed.map(s => ({ id: s.id, ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}), busy: s.runtime?.busy })), [
    { id: "1", workspaceId: "10", busy: false },
    { id: "2", workspaceId: "20", busy: false },
    { id: "40", busy: false },
  ])
  for (const [method, params] of [
    ["_deskfleet/session/subscribe", { sessionId: "41" }],
    ["_deskfleet/session/history", { sessionId: "41", afterSeq: "0" }],
    ["_deskfleet/input/submit", { sessionId: "41", prompt: "intrude" }],
  ] as const) await assert.rejects(dispatchMcp(operations, method, params, actor, machineScope), /outside/)
  assert.equal(await dispatchMcp(operations, "_deskfleet/session/history", { sessionId: "40", afterSeq: "0" }, actor, machineScope), "history")
  assert.equal(await dispatchMcp(operations, "_deskfleet/session/history", { sessionId: "2", afterSeq: "0" }, actor, machineScope), "history")
  assert.equal(await dispatchMcp(operations, "_deskfleet/session/subscribe", { sessionId: "1" }, actor, machineScope), "history")
  await dispatchMcp(operations, "_deskfleet/input/submit", { requestId: randomUUID(), sessionId: "2", prompt: "Delegate into workspace" }, actor, machineScope)
  assert.deepEqual(calls.slice(0, 3), [
    ["_deskfleet/session/history", { sessionId: "40", afterSeq: "0" }, actor],
    ["_deskfleet/session/history", { sessionId: "2", afterSeq: "0" }, actor],
    ["_deskfleet/session/subscribe", { sessionId: "1" }, actor],
  ])
  assert.partialDeepStrictEqual({ ...(calls[3] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "2", operationId: "op", content: [{ type: "text", text: "Delegate into workspace" }], delivery: "backlog",
  })

  const createdWorkspace = await dispatchMcp(operations, "workspaceCreate", {
    name: "New Workspace", directories: [{ path: "/srv/app" }, { path: "/srv/shared" }],
  }, actor, machineScope)
  assert.deepEqual(createdWorkspace, { id: "30", name: "New Workspace", directories: [{ path: "/srv/app" }, { path: "/srv/shared" }] })
  assert.deepEqual(calls[4], ["catalog", { method: "workspaceCreate", params: { name: "New Workspace", directories: [{ path: "/srv/app" }, { path: "/srv/shared" }] } }])

  for (const invalid of [
    { name: "   ", directories: [{ path: "/srv/app" }] },
    { name: "x".repeat(257), directories: [{ path: "/srv/app" }] },
    { name: "bad\0name", directories: [{ path: "/srv/app" }] },
    { name: "Empty dirs", directories: [] },
    { name: "Alias", directories: [{ path: "/srv/app", name: "root" }] },
    { name: "Dupes", directories: [{ path: "/srv/app" }, { path: "/srv/app" }] },
    { name: "Null path", directories: [{ path: "/srv/\0app" }] },
    { name: "Long path", directories: [{ path: "/" + "a".repeat(4096) }] },
    { name: "Extra", directories: [{ path: "/srv/app" }], extra: true },
  ]) await assert.rejects(dispatchMcp(operations, "workspaceCreate", invalid, actor, machineScope))

  await assert.rejects(dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), workspaceId: "999", provider: "codex" }, actor, machineScope), /Unknown Workspace: 999/)
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), workspaceId: "20", provider: "codex", context: "worktree", title: "Scoped child" }, actor, machineScope)
  assert.deepEqual({ ...(calls[5] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    workspaceId: "20", operationId: "op", title: "Scoped child", provider: "codex", context: "worktree", yolo: false,
    origin: { kind: "delegated", sessionId: "40" },
  })
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", title: "Home helper" }, actor, machineScope)
  assert.deepEqual({ ...(calls[6] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    operationId: "op", title: "Home helper", provider: "codex", context: "directory", yolo: false,
    origin: { kind: "delegated", sessionId: "40" },
  })
  await assert.rejects(dispatchMcp(operations, "scheduleCreate", { schedule: { title: "Task" } }, actor, machineScope), /Workspace/)
})

test("MCP rejects resource IDs and updates outside its issuing Workspace", async () => {
  const { operations, calls } = fixture()
  for (const [method, params] of [
    ["_deskfleet/session/subscribe", { sessionId: "2" }],
    ["_deskfleet/session/subscribe", { sessionId: "40" }],
    ["_deskfleet/session/history", { sessionId: "2", afterSeq: "0" }],
    ["_deskfleet/session/create", { workspaceId: "20", provider: "codex" }],
    ["_deskfleet/input/submit", { sessionId: "2", prompt: "outside" }],
    ["workspaceCreate", { name: "Escape", directories: [{ path: "/srv/escape" }] }],
    ["scheduleCreate", { schedule: { workspaceId: "20" } }],
    ["scheduleDelete", { scheduleId: "b" }],
    ["scheduleRun", { scheduleId: "b" }],
    ["scheduleUpdate", { scheduleId: "a", changes: { workspaceId: "20" } }],
    ["workspaceDelete", { workspaceId: "10" }],
  ] as const) await assert.rejects(dispatchMcp(operations, method, params, actor, scope), /outside|unavailable/)
  assert.deepEqual(calls, [])
  assert.equal(await dispatchMcp(operations, "scheduleUpdate", { scheduleId: "a", changes: { enabled: false } }, actor, scope), "accepted")
  assert.deepEqual(calls[0], ["scheduleUpdate", { scheduleId: "a", changes: { enabled: false } }, actor])
  await dispatchMcp(operations, "scheduleCreate", { schedule: { title: "Review changes" } }, actor, scope)
  assert.deepEqual(calls[1], ["scheduleCreate", { schedule: { title: "Review changes", workspaceId: "10" } }, actor])
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", context: "worktree", title: "Child", prompt: "Start work", configuration: { model: "gpt-5" } }, actor, scope)
  assert.equal((calls[2] as unknown[])[0], "_deskfleet/session/create")
  assert.deepEqual({ ...(calls[2] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    workspaceId: "10", operationId: "op", title: "Child", provider: "codex", context: "worktree", yolo: false,
    origin: { kind: "delegated", sessionId: "1" }, model: "gpt-5",
  })
  assert.equal((calls[3] as unknown[])[0], "_deskfleet/input/submit")
  assert.partialDeepStrictEqual({ ...(calls[3] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "50", operationId: "op", content: [{ type: "text", text: "Start work" }], delivery: "backlog",
  })
  assert.deepEqual(calls[4], ["_deskfleet/session/subscribe", { sessionId: "50" }, actor])
  await dispatchMcp(operations, "_deskfleet/input/submit", { requestId: randomUUID(), sessionId: "1", prompt: "Follow up", delivery: "steer", turnId: "turn-1" }, actor, scope)
  assert.partialDeepStrictEqual({ ...(calls[5] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "1", operationId: "op", content: [{ type: "text", text: "Follow up" }], delivery: "steer", turnId: "turn-1",
  })
})

test("an archived issuing Session cannot use a retained MCP grant", async () => {
  const { operations, calls } = fixture()
  operations.agents.requireActive = async () => { throw new Error("Session is archived") }
  await assert.rejects(dispatchMcp(operations, "scheduleRun", { scheduleId: "a" }, actor, scope), /archived/)
  assert.deepEqual(calls, [])
})

test("cross-machine tools bind the initiating Session and actor while the target is explicit", async () => {
  const { operations } = fixture()
  const requests: unknown[] = []
  const remote = async (request: unknown) => { requests.push(request); return "remote" }
  assert.equal(await dispatchMcp(operations, "remoteMcp/session", { machineId: "target", sessionId: "remote-session" }, actor, scope, remote), "remote")
  assert.equal(await dispatchMcp(operations, "remoteMcp/workspaceCreate", { machineId: "target", name: "Remote repo", directories: [{ path: "/srv/repo" }] }, actor, scope, remote), "remote")
  assert.deepEqual(requests, [
    { userId: "creator", deviceId: "login", sessionId: "1", operation: "session", machineId: "target", arguments: { sessionId: "remote-session" } },
    { userId: "creator", deviceId: "login", sessionId: "1", operation: "workspaceCreate", machineId: "target", arguments: { name: "Remote repo", directories: [{ path: "/srv/repo" }] } },
  ])
  await assert.rejects(dispatchMcp(operations, "remoteMcp/workspaceCreate", { machineId: "target", name: "Dupes", directories: [{ path: "/a" }, { path: "/a" }] }, actor, scope, remote), /unique/)
  await assert.rejects(dispatchMcp(operations, "remoteMcp/session", { sessionId: "remote-session" }, actor, scope, remote), /target machine/)
  operations.agents.requireActive = async () => { throw new Error("Session is archived") }
  await assert.rejects(dispatchMcp(operations, "remoteMcp/machines", {}, actor, scope, remote), /archived/)
  assert.equal(requests.length, 2)
})

test("cross-machine file tools reuse FilesService and FileTransferManager with live read/operate authorization", async t => {
  const { operations } = fixture()
  const root = await mkdtemp(join(tmpdir(), "df-mcp-files-"))
  const localDir = join(root, "local"), remoteDir = join(root, "remote"), downloadDir = join(root, "download"), settingsDir = join(root, "settings")
  await Promise.all([mkdir(join(localDir, "saves", "empty"), { recursive: true }), mkdir(remoteDir), mkdir(downloadDir), mkdir(settingsDir)])
  const payload = Buffer.from(Array.from({ length: 200_003 }, (_, index) => index % 251))
  await writeFile(join(localDir, "saves", "world.sav"), payload)
  await writeFile(join(localDir, "profile.lua"), "return { name = 'Lemon' }\n")

  const targetService = new RemoteMcp(settingsDir, operations)
  t.after(async () => { targetService.close(); await rm(root, { recursive: true, force: true }) })
  const delegatedActor = { ...actor, sourceMachine: { id: "source", originId: "origin" } }
  const remote = (request: { sessionId: string; operation: string; arguments: Record<string, unknown> }) =>
    targetService.handle("remoteMcp", {
      source: { teamId: "team", machineId: "source", sessionId: request.sessionId },
      operation: request.operation,
      arguments: request.arguments,
    }, delegatedActor, { teamId: "team", machineId: "target" })
  const files = {
    transfer: (operation: "fileUpload" | "fileDownload" | "fileCopy", args: Record<string, unknown>, signal?: AbortSignal) =>
      dispatchRemoteFileTransfer(operation, args, machineId => new RemoteMcpFileEndpoint((call, payload) =>
        remote({ sessionId: scope.sessionId, operation: call, arguments: payload, machineId } as never)), signal),
  }
  const transfer = (method: string, args: Record<string, unknown>) =>
    dispatchMcp(operations, method, args, actor, scope, remote, undefined, undefined, { signal: new AbortController().signal, files })

  // Read-only access permits listing, stat, and downloading, but rejects uploading.
  await writeRemoteAgentSettings(settingsDir, { allowRead: true, allowOperate: false })
  await assert.rejects(
    transfer("remoteMcp/fileUpload", { machineId: "target", sourcePath: join(localDir, "profile.lua"), destinationDirectory: remoteDir }),
    /operate/,
  )
  assert.deepEqual(await readdir(remoteDir), [])

  // Operate access permits uploading files and directories with conflict policies.
  await writeRemoteAgentSettings(settingsDir, { allowRead: false, allowOperate: true })
  const uploadedFile = await transfer("remoteMcp/fileUpload", {
    machineId: "target", sourcePath: join(localDir, "profile.lua"), destinationDirectory: remoteDir,
  }) as { name: string; kind: string; transferredBytes: number; skipped: boolean }
  assert.equal(uploadedFile.name, "profile.lua")
  assert.equal(uploadedFile.kind, "file")
  assert.equal(uploadedFile.skipped, false)

  await assert.rejects(
    transfer("remoteMcp/fileUpload", { machineId: "target", sourcePath: join(localDir, "profile.lua"), destinationDirectory: remoteDir, conflict: "ask" }),
    /already exists/,
  )
  const skippedFile = await transfer("remoteMcp/fileUpload", {
    machineId: "target", sourcePath: join(localDir, "profile.lua"), destinationDirectory: remoteDir, conflict: "skip",
  }) as { skipped: boolean }
  assert.equal(skippedFile.skipped, true)

  const uploadedFolder = await transfer("remoteMcp/fileUpload", {
    machineId: "target", sourcePath: join(localDir, "saves"), destinationDirectory: remoteDir, conflict: "replace",
  }) as { name: string; kind: string; transferredBytes: number }
  assert.equal(uploadedFolder.name, "saves")
  assert.equal(uploadedFolder.kind, "directory")
  assert.equal(uploadedFolder.transferredBytes, payload.byteLength)

  // Listing and stat work under read or operate permission.
  await writeRemoteAgentSettings(settingsDir, { allowRead: true, allowOperate: false })
  const listed = await dispatchMcp(operations, "remoteMcp/files", { machineId: "target", path: remoteDir }, actor, scope, remote) as { entries: { name: string; kind: string }[] }
  assert.deepEqual(listed.entries.map(entry => ({ name: entry.name, kind: entry.kind })), [
    { name: "saves", kind: "directory" },
    { name: "profile.lua", kind: "file" },
  ])
  const statted = await dispatchMcp(operations, "remoteMcp/files", { machineId: "target", operation: "stat", path: join(remoteDir, "saves", "world.sav") }, actor, scope, remote) as { size: number }
  assert.equal(statted.size, payload.byteLength)

  // Downloading copies the remote folder back into the local destination directory.
  const downloaded = await transfer("remoteMcp/fileDownload", {
    machineId: "target", sourcePath: join(remoteDir, "saves"), destinationDirectory: downloadDir,
  }) as { transferredBytes: number; skipped: boolean }
  assert.equal(downloaded.transferredBytes, payload.byteLength)
  assert.equal(downloaded.skipped, false)
  assert.deepEqual(await readFile(join(downloadDir, "saves", "world.sav")), payload)
  assert.deepEqual(await readdir(join(downloadDir, "saves", "empty")), [])
})

test("a Workspace-bound BYOA Super Agent Session keeps cross-Workspace MCP delegation", async () => {
  const { calls, operations } = fixture()
  const superScope = { sessionId: "90", workspaceId: "10", superAgent: true }
  const superSession = makeTestSessionRecord("90", { workspaceId: "10", superAgent: true })
  const list = await operations.agents.journal.list()
  list.push(superSession)

  assert.partialDeepStrictEqual(await dispatchMcp(operations, "catalogList", {}, actor, superScope), {
    teamId: "1", machineId: "1", machineName: "host", sessionId: "90", workspaceId: "10",
    workspaces: [{ id: "10", worktrees: [] }, { id: "20", worktrees: [] }], sessions: [],
    runtimeStatus: { activeSessionCount: 5, busySessionCount: 0, activeTerminalCount: 0 },
  })
  assert.deepEqual(
    ((await dispatchMcp(operations, "_deskfleet/session/list", {}, actor, superScope)) as { id: string }[]).map(s => s.id),
    ["1", "2", "90"],
  )
  assert.deepEqual(
    await dispatchMcp(operations, "workspaceCreate", { name: "New repo", directories: [{ path: "/srv/new" }] }, actor, superScope),
    { id: "30", name: "New repo", directories: [{ path: "/srv/new" }] },
  )
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), workspaceId: "20", provider: "codex", context: "directory" }, actor, superScope)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].workspaceId, "20")
  await assert.rejects(dispatchMcp(operations, "catalogList", {}, actor, { sessionId: "1", workspaceId: "10", superAgent: true }), /scope/)
})

test("MCP session creation inherits YOLO from YOLO parents, allows opt-down, and blocks non-YOLO escalation", async () => {
  const { calls, operations } = fixture()
  const yoloScope = { sessionId: "95", workspaceId: "10" }
  const list = await operations.agents.journal.list()
  ;(list as unknown as Record<string, unknown>[]).push({ id: "95", workspaceId: "10", yolo: true })

  // Non-YOLO parent cannot escalate locally or remotely, and omits yolo when false or unset.
  await assert.rejects(
    dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", yolo: true }, actor, scope),
    /Only a YOLO Session/,
  )
  const remoteRequests: unknown[] = []
  const remote = async (request: unknown) => { remoteRequests.push(request); return "remote" }
  await assert.rejects(
    dispatchMcp(operations, "remoteMcp/sessionCreate", { requestId: randomUUID(), machineId: "target", provider: "codex", yolo: true }, actor, scope, remote),
    /Only a YOLO Session/,
  )
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", yolo: false }, actor, scope)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].yolo, false)
  await dispatchMcp(operations, "remoteMcp/sessionCreate", { requestId: randomUUID(), machineId: "target", provider: "codex" }, actor, scope, remote)
  assert.partialDeepStrictEqual(remoteRequests.at(-1), {
    userId: "creator", deviceId: "login", sessionId: "1", operation: "sessionCreate", machineId: "target",
    arguments: { provider: "codex" },
  })

  // YOLO parent propagates yolo: true by default locally and remotely.
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", context: "worktree" }, actor, yoloScope)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].yolo, true)
  await dispatchMcp(operations, "remoteMcp/sessionCreate", { requestId: randomUUID(), machineId: "target", provider: "codex" }, actor, yoloScope, remote)
  assert.partialDeepStrictEqual(remoteRequests.at(-1), {
    userId: "creator", deviceId: "login", sessionId: "95", operation: "sessionCreate", machineId: "target",
    arguments: { provider: "codex", yolo: true },
  })

  // YOLO parent can explicitly opt down with yolo: false locally and remotely.
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", yolo: false }, actor, yoloScope)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].yolo, false)
  await dispatchMcp(operations, "remoteMcp/sessionCreate", { requestId: randomUUID(), machineId: "target", provider: "codex", yolo: false }, actor, yoloScope, remote)
  assert.partialDeepStrictEqual(remoteRequests.at(-1), {
    userId: "creator", deviceId: "login", sessionId: "95", operation: "sessionCreate", machineId: "target",
    arguments: { provider: "codex" },
  })
})

test("opt-in local cross-workspace delegation lets Workspace Sessions delegate across local Workspaces without exposing machine-scoped Sessions or workspace creation", async () => {
  const { calls, operations } = fixture()
  let enabled = false
  const allowCrossWorkspace = () => enabled

  // Disabled by default: sibling Workspace stays blocked.
  await assert.rejects(
    dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), workspaceId: "20", provider: "codex" }, actor, scope, undefined, allowCrossWorkspace),
    /outside/,
  )

  // Live opt-in opens sibling Workspace discovery and Session delegation.
  enabled = true
  assert.deepEqual(await dispatchMcp(operations, "catalogList", {}, actor, scope, undefined, allowCrossWorkspace), {
    teamId: "1", machineId: "1", machineName: "host", sessionId: "1", workspaceId: "10",
    workspaces: [{ id: "10", worktrees: [] }, { id: "20", worktrees: [] }], sessions: [],
  })
  assert.deepEqual(
    ((await dispatchMcp(operations, "_deskfleet/session/list", {}, actor, scope, undefined, allowCrossWorkspace)) as { id: string }[]).map(s => s.id),
    ["1", "2"],
  )
  assert.equal(await dispatchMcp(operations, "_deskfleet/session/subscribe", { sessionId: "2" }, actor, scope, undefined, allowCrossWorkspace), "history")
  await dispatchMcp(operations, "_deskfleet/input/submit", { requestId: randomUUID(), sessionId: "2", prompt: "Build consumer" }, actor, scope, undefined, allowCrossWorkspace)
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), workspaceId: "20", provider: "codex", context: "worktree" }, actor, scope, undefined, allowCrossWorkspace)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].workspaceId, "20")
  // Omitting workspaceId still defaults to the issuing Session's own Workspace.
  await dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), provider: "codex", context: "worktree" }, actor, scope, undefined, allowCrossWorkspace)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].workspaceId, "10")

  // Machine-scoped Sessions and local Workspace creation remain isolated.
  await assert.rejects(dispatchMcp(operations, "_deskfleet/session/subscribe", { sessionId: "40" }, actor, scope, undefined, allowCrossWorkspace), /outside/)
  await assert.rejects(dispatchMcp(operations, "workspaceCreate", { name: "Blocked", directories: [{ path: "/srv/blocked" }] }, actor, scope, undefined, allowCrossWorkspace), /outside/)
  await assert.rejects(dispatchMcp(operations, "_deskfleet/session/create", { requestId: randomUUID(), workspaceId: "999", provider: "codex" }, actor, scope, undefined, allowCrossWorkspace), /Unknown Workspace: 999/)
})

test("MCP provider configuration discovery enforces Workspace scope and strips matrix/composer noise", async () => {
  const { calls, operations } = fixture()
  const config = await dispatchMcp(operations, "_deskfleet/agent/configuration", {
    provider: "codex",
    configuration: { model: "gpt-5-mini", configValues: { fast_mode: true } },
  }, actor, scope)
  assert.deepEqual(config, {
    provider: { id: "codex", name: "Codex" },
    models: { id: "model", currentValue: "gpt-5-mini", options: [{ id: "gpt-5", name: "GPT-5" }, { id: "gpt-5-mini", name: "GPT-5 Mini" }] },
    reasoningEfforts: { id: "reasoning_effort", currentValue: "medium", options: [{ id: "low", name: "Low" }, { id: "medium", name: "Medium" }] },
    modes: { id: "mode", currentValue: "agent", options: [{ id: "agent", name: "Agent" }, { id: "plan", name: "Plan" }] },
    configOptions: [{ id: "fast_mode", name: "Fast mode", type: "boolean", currentValue: false }],
    promptCapabilities: { image: true },
  })
  assert.deepEqual(calls[0], ["_deskfleet/agent/configuration", {
    provider: "codex", workspaceId: "10", model: "gpt-5-mini", configValues: { fast_mode: true }, cache: true, includeMatrix: false,
  }, actor])

  await assert.rejects(dispatchMcp(operations, "_deskfleet/agent/configuration", { provider: "codex", workspaceId: "20" }, actor, scope), /outside/)
  await dispatchMcp(operations, "_deskfleet/agent/configuration", { provider: "codex", workspaceId: "20" }, actor, scope, undefined, () => true)
  assert.equal((calls.at(-1) as [string, Record<string, unknown>])[1].workspaceId, "20")
  await assert.rejects(dispatchMcp(operations, "_deskfleet/agent/configuration", { provider: "codex", workspaceId: "999" }, actor, machineScope), /Unknown Workspace: 999/)
  await dispatchMcp(operations, "_deskfleet/agent/configuration", { provider: "codex" }, actor, machineScope)
  assert.equal("workspaceId" in (calls.at(-1) as [string, Record<string, unknown>])[1], false)

  const remoteRequests: unknown[] = []
  const remote = async (request: unknown) => { remoteRequests.push(request); return "remote-config" }
  assert.equal(await dispatchMcp(operations, "remoteMcp/providerConfiguration", {
    machineId: "target", provider: "codex", workspaceId: "20", configuration: { model: "gpt-5" },
  }, actor, scope, remote), "remote-config")
  assert.partialDeepStrictEqual(remoteRequests, [{
    userId: "creator", deviceId: "login", sessionId: "1", operation: "providerConfiguration", machineId: "target",
    arguments: { provider: "codex", workspaceId: "20", configuration: { model: "gpt-5" } },
  }])
})

test("MCP session create and send support configurable Agent provider, model, and configValues", async () => {
  const { calls, operations } = fixture()
  await dispatchMcp(operations, "_deskfleet/session/create", {
    requestId: randomUUID(),
    provider: "codex",
    configuration: { model: "gpt-5", reasoningEffort: "high", mode: "plan", configValues: { fast_mode: true } },
  }, actor, scope)
  assert.deepEqual({ ...(calls[0] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    workspaceId: "10", operationId: "op", provider: "codex", context: "directory", yolo: false,
    origin: { kind: "delegated", sessionId: "1" },
    model: "gpt-5", reasoningEffort: "high", mode: "plan", configValues: { fast_mode: true },
  })

  await dispatchMcp(operations, "_deskfleet/input/submit", {
    requestId: randomUUID(),
    sessionId: "1",
    prompt: "Switch and run",
    provider: "claude-code",
    configuration: { model: "claude-sonnet", reasoningEffort: "high", mode: "agent", configValues: { fast_mode: false } },
  }, actor, scope)
  assert.equal((calls[1] as unknown[])[0], "_deskfleet/session/switch-agent")
  assert.deepEqual({ ...(calls[1] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "1", operationId: "op", provider: "claude-code",
  })
  assert.equal((calls[2] as unknown[])[0], "_deskfleet/session/configure")
  assert.deepEqual({ ...(calls[2] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "1", operationId: "op", model: "claude-sonnet", reasoningEffort: "high", mode: "agent", configValues: { fast_mode: false },
  })
  assert.equal((calls[3] as unknown[])[0], "_deskfleet/input/submit")
  assert.partialDeepStrictEqual({ ...(calls[3] as [string, Record<string, unknown>])[1], operationId: "op" }, {
    sessionId: "1", operationId: "op", content: [{ type: "text", text: "Switch and run" }], delivery: "backlog",
  })

  // Empty configuration object does not trigger a configure command.
  const beforeEmpty = calls.length
  await dispatchMcp(operations, "_deskfleet/input/submit", {
    requestId: randomUUID(),
    sessionId: "1", prompt: "No config change", configuration: {},
  }, actor, scope)
  assert.equal(calls.length, beforeEmpty + 1)
  assert.equal((calls.at(-1) as unknown[])[0], "_deskfleet/input/submit")

  // Steering cannot switch Agent or change configuration.
  await assert.rejects(dispatchMcp(operations, "_deskfleet/input/submit", {
    requestId: randomUUID(),
    sessionId: "1", prompt: "Steer", delivery: "steer", provider: "claude-code",
  }, actor, scope), /backlog delivery/)
  await assert.rejects(dispatchMcp(operations, "_deskfleet/input/submit", {
    requestId: randomUUID(),
    sessionId: "1", prompt: "Steer", delivery: "steer", configuration: { model: "gpt-5" },
  }, actor, scope), /backlog delivery/)

  const remoteRequests: unknown[] = []
  const remote = async (request: unknown) => { remoteRequests.push(request); return "remote-sent" }
  await assert.rejects(dispatchMcp(operations, "remoteMcp/sessionSend", {
    requestId: randomUUID(),
    machineId: "target", sessionId: "remote-1", prompt: "Steer", delivery: "steer", configuration: { model: "gpt-5" },
  }, actor, scope, remote), /backlog delivery/)
  await dispatchMcp(operations, "remoteMcp/sessionSend", {
    requestId: randomUUID(),
    machineId: "target", sessionId: "remote-1", prompt: "Run remotely", provider: "claude-code", configuration: { model: "claude-sonnet" },
  }, actor, scope, remote)
  assert.partialDeepStrictEqual(remoteRequests, [{
    userId: "creator", deviceId: "login", sessionId: "1", operation: "sessionSend", machineId: "target",
    arguments: { sessionId: "remote-1", prompt: "Run remotely", provider: "claude-code", configuration: { model: "claude-sonnet" } },
  }])
})
