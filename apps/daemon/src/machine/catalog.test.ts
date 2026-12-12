import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { promisify } from "node:util"
import { openInMemoryCatalog } from "@deskfleet/native"
import { randomUUID } from "node:crypto"
import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import type { ManagedWorkspaceSession } from "@deskfleet/protocol/catalog"
import { machineCaller } from "../fixtures/machine-caller.ts"
import { BackendAgent } from "../../../../scripts/fixtures/backend-agent.ts"
import { readDaemonDiscovery } from "../control/discovery.ts"
import { parseControlRequest, validateControlParams } from "../control/request.ts"
import { startDaemon } from "../daemon.ts"

const exec = promisify(execFile)

test("workspace creation owns a main worktree and ordered anonymous directories across restart", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-catalog-"))
  const controlDirectory = join(directory, "local # catalog")
  const frontend = join(directory, "frontend")
  const backend = join(directory, "backend")
  await Promise.all([mkdir(frontend), mkdir(backend)])
  let daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), controlDirectory, permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  context.after(async () => {
    await daemon.close()
    await rm(directory, { recursive: true, force: true })
  })
  const call = machineCaller(daemon.registrations.current.operations)
  const initial = await call("catalogList", {})
  assert.match(initial.machineId, /^[1-9][0-9]*$/u)
  assert.deepEqual(initial.workspaces, [])
  const notification = new Promise<void>(resolve => {
    const unsubscribe = daemon.registrations.current.catalog.onChange(() => { unsubscribe(); resolve() })
  })
  const bindings = [{ path: frontend }, { path: backend }]
  const workspace = await call("workspaceCreate", { name: "storefront", directories: bindings })
  await notification
  assert.equal(workspace.worktrees.length, 1)
  const main = workspace.worktrees[0]!
  assert.equal(main.sessionId, undefined)
  assert.equal(main.workspaceId, workspace.id)
  assert.deepEqual(main.directories, bindings)
  assert.deepEqual((await call("catalogList", {})).workspaces, [workspace])

  await assert.rejects(call("workspaceUpdate", {
    workspaceId: workspace.id, name: "not saved", directories: [{ path: join(directory, "missing") }],
  }), /Cannot access directory/u)
  assert.deepEqual((await call("catalogList", {})).workspaces, [workspace])
  const file = join(directory, "file.txt")
  await writeFile(file, "not a directory")
  await assert.rejects(call("workspaceCreate", { name: "invalid", directories: [{ path: file }] }), /Not a directory/u)
  await assert.rejects(call("workspaceCreate", { name: "relative", directories: [{ path: "somewhere" }] }), /absolute path/u)
  const updated = await call("workspaceUpdate", { workspaceId: workspace.id, name: "shop", directories: bindings.toReversed() })
  assert.equal(updated.worktrees[0]!.id, main.id)
  assert.deepEqual(updated.worktrees[0]!.directories, bindings.toReversed())
  const terminal = await call("terminalDial", { mode: "create", terminalId: "catalog-shell", cols: 100, rows: 30, cwd: updated.worktrees[0]!.directories[0]!.path })
  assert.equal(terminal.cwd, backend)
  await call("terminalHangup", { terminalId: terminal.id })

  await daemon.close()
  daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), controlDirectory, permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  const reopened = machineCaller(daemon.registrations.current.operations)
  assert.deepEqual(await reopened("catalogList", {}), { ...initial, workspaces: [updated] })
  await reopened("workspaceDelete", { workspaceId: workspace.id })
  assert.deepEqual((await reopened("catalogList", {})).workspaces, [])
  assert.ok((await stat(frontend)).isDirectory())
  await assert.rejects(reopened("workspaceUpdate", { workspaceId: "9007199254740993", name: "missing", directories: bindings }), /not found|Not found|does not exist/u)
})

test("session lifecycle creates isolated Git worktrees and removes them without deleting main directories", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-session-catalog-"))
  const checkout = join(directory, "checkout")
  await mkdir(checkout)
  await exec("git", ["init", "-q", checkout])
  await writeFile(join(checkout, "README.md"), "source")
  await exec("git", ["-C", checkout, "add", "."])
  await exec("git", ["-C", checkout, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"])
  let daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), controlDirectory: join(directory, "daemon"), permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  let call = machineCaller(daemon.registrations.current.operations)
  context.after(async () => { await daemon.close(); await rm(directory, { recursive: true, force: true }) })
  const workspace = await call("workspaceCreate", { name: "project", directories: [{ path: checkout }] })
  const session = await daemon.registrations.current.catalog.handle({ method: "workspaceSessionCreate", params: { workspaceId: workspace.id } }) as ManagedWorkspaceSession
  assert.equal(session.worktree.sessionId, session.id)
  const isolated = session.worktree.directories[0]!.path
  assert.notEqual(isolated, checkout)
  assert.equal(await readFile(join(isolated, "README.md"), "utf8"), "source")
  await writeFile(join(isolated, "README.md"), "session change")
  assert.equal(await readFile(join(checkout, "README.md"), "utf8"), "source")
  await assert.rejects(call("workspaceDelete", { workspaceId: workspace.id }))
  assert.equal((await call("catalogList", {})).workspaces[0]!.worktrees.length, 2)
  await daemon.close()
  daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), controlDirectory: join(directory, "daemon"), permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  call = machineCaller(daemon.registrations.current.operations)
  await daemon.registrations.current.catalog.handle({ method: "workspaceSessionDestroy", params: { sessionId: session.id } })
  await assert.rejects(stat(isolated), { code: "ENOENT" })
  assert.deepEqual((await call("catalogList", {})).workspaces, [workspace])
  assert.equal(await readFile(join(checkout, "README.md"), "utf8"), "source")
})

test("catalog operations require local authentication and exclusive daemon ownership", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-catalog-auth-"))
  const daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name), controlDirectory: directory, permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  context.after(async () => {
    await daemon.close()
    await rm(directory, { recursive: true, force: true })
  })
  const discovery = await readDaemonDiscovery(directory)
  const socket = connect(discovery.endpoint)
  context.after(() => socket.destroy())
  await once(socket, "connect")
  const response = once(socket, "data")
  socket.write(JSON.stringify({ id: 1, method: "workspaceCreate", params: { name: "unauthenticated", directories: [{ path: directory }] } }) + "\n")
  const [data] = await response
  assert.match(JSON.parse(String(data)).error, /Authenticate/u)
  socket.destroy()
  const call = machineCaller(daemon.registrations.current.operations)
  const workspace = await call("workspaceCreate", { name: "retained", directories: [{ path: directory }] })
  await assert.rejects(startDaemon(0, { agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name), controlDirectory: directory, permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null }), /already running/u)
  assert.deepEqual((await call("catalogList", {})).workspaces, [workspace])
})

test("catalog requests require paths and bigint IDs, and expose no manual Worktree operations", () => {
  assert.deepEqual(validateControlParams("workspaceDelete", { workspaceId: "9007199254740993" }), { workspaceId: "9007199254740993" })
  for (const id of [9007199254740993, "0", "-1", "1.5", "9223372036854775808", "other"]) {
    assert.throws(() => validateControlParams("workspaceDelete", { workspaceId: id }), /resource ID/u)
  }
  assert.throws(() => validateControlParams("workspaceCreate", { name: "project", directories: [] }), /at least one/u)
  assert.throws(() => validateControlParams("workspaceCreate", { name: "project", directories: [{ name: "root", path: "/a" }] }), /only paths/u)
  assert.throws(() => validateControlParams("workspaceCreate", { name: "project", directories: [{ path: "/a" }, { path: "/a" }] }), /unique/u)
  for (const method of ["worktreeCreate", "worktreeUpdate", "worktreeDelete"]) {
    assert.throws(() => parseControlRequest({ id: 1, method, params: {} }), /Unknown local daemon operation/u)
  }
})

test("a Session Worktree terminal starts in the Worktree and ends when its Session is destroyed", async context => {
  const directory = await mkdtemp(join(tmpdir(), "df-worktree-terminal-"))
  const controlDirectory = join(directory, "daemon")
  const repository = join(directory, "repository")
  await mkdir(repository)
  await exec("git", ["init", repository])
  await writeFile(join(repository, "README.md"), "fixture\n")
  await exec("git", ["-C", repository, "add", "."])
  await exec("git", ["-C", repository, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture"])
  const daemon = await startDaemon(0, { agentQuotas: new TestAgentQuotas(), openCatalog: (_path, name) => openInMemoryCatalog(name), controlDirectory, agentProvider: new BackendAgent(), permissionPlatform: "darwin" as const, requestScreenCaptureAccess: async () => null, requestAccessibilityAccess: async () => null, requestFullDiskAccess: async () => null })
  const machine = daemon.registrations.current
  const call = machineCaller(machine.operations)
  context.after(async () => {
    await daemon.close()
    await rm(directory, { recursive: true, force: true })
  })
  const workspace = await call("workspaceCreate", { name: "repo", directories: [{ path: repository }] })
  const provider = await machine.providers.create({ template: "codex", name: "Fixture Agent", env: {} })
  const actor = { kind: "user" as const, userId: "alice", deviceId: "login" }
  const { session } = await machine.operations.handle("_deskfleet/session/create", {
    workspaceId: workspace.id, provider: provider.id, operationId: randomUUID(), context: "worktree",
  }, actor) as AgentSnapshot
  const worktree = await machine.catalog.sessionWorktree(session.id)
  assert.ok(worktree)
  await assert.rejects(call("terminalDial", { mode: "create", terminalId: "main-shell", cols: 80, rows: 24, worktreeId: workspace.worktrees[0]!.id }), /Session worktree is unavailable/u)
  const owned = await call("terminalDial", { mode: "create", terminalId: "session-shell", cols: 80, rows: 24, worktreeId: worktree.id })
  assert.equal(owned.worktreeId, worktree.id)
  assert.equal(owned.cwd, worktree.directories[0]!.path)
  const machineShell = await call("terminalDial", { mode: "create", terminalId: "machine-shell", cols: 80, rows: 24, cwd: repository })
  await machine.operations.handle("_deskfleet/session/delete", { operationId: randomUUID(), sessionId: session.id }, actor)
  assert.deepEqual((await call("terminalList", {})).map(terminal => terminal.id), [machineShell.id])
})
