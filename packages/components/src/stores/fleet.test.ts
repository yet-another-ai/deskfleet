import { client as platformClient, configureClient, getClient } from "@deskfleet/client/platform"
import type { CatalogSnapshot } from "@deskfleet/client/catalog"
import type { LocalEnrollment } from "@deskfleet/client/central"
import { remoteMachineClient } from "@deskfleet/client/remote"
import { createPinia, getActivePinia, setActivePinia } from "pinia"
import { flushPromises } from "@vue/test-utils"
import { computed, createApp } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { catalogFixture, sessionId, sessionWorktreeId, mainWorktreeId, workspaceId } from "../test/catalog.ts"
import { createMachinePreview, machinePreviewKey } from "../services/machine-preview.ts"
import { useWorkspaceAgentMode } from "../services/workspace-agent-navigation.ts"
import { useFleetStore } from "./fleet.ts"
import { useAgentSessionsStore } from "./agent-sessions.ts"
import { usePinnedSessionsStore } from "./pinned-sessions.ts"
import { useProvidersStore } from "./providers.ts"
import { useTerminalsStore } from "./terminals.ts"
import { agentSnapshot } from "../test/agent.ts"
import { mockSuperAgentApi } from "../test/super-agent.ts"
import { fakeCentral, machineFixture } from "../test/central.ts"
import { accountSessionKey, createAccountSession, type AccountSession } from "../composables/useAccountSession.ts"
import { captureAnalyticsContext, trackEvent } from "../services/analytics.ts"
import { quintTraces } from "../../../../scripts/quint-traces.ts"

vi.mock("../services/analytics.ts", () => { const trackEvent = vi.fn(); return { trackEvent, captureAnalyticsContext: vi.fn(() => trackEvent) } })

const stores: ReturnType<typeof useFleetStore>[] = []
const accounts: AccountSession[] = []
const originalClient = getClient()
let changed: () => void
beforeEach(() => {
  vi.mocked(trackEvent).mockClear()
  setActivePinia(createPinia())
  vi.spyOn(platformClient.catalog, "onChanged").mockImplementation(listener => { changed = listener; return () => {} })
  vi.spyOn(platformClient.catalog, "list").mockResolvedValue(catalogFixture())
})
afterEach(() => {
  for (const store of stores.splice(0)) store.$dispose()
  for (const account of accounts.splice(0)) account.dispose()
  configureClient(originalClient)
  vi.restoreAllMocks()
  vi.useRealTimers()
})
function setup() { const store = useFleetStore(); stores.push(store); return store }

test.each(["cache", "network"])("bounded sidebar preview cannot grant writes or repopulate an empty baseline when %s wins", async first => {
  const cached = { workspaces: [{ id: workspaceId, name: "Preview", worktrees: [] }],
    sessions: [{ ...agentSnapshot().session, workspaceId, title: "From disk" }] }
  const gate = Promise.withResolvers<typeof cached>()
  const projection = createMachinePreview("account", "team", "machine")
  projection.read = () => gate.promise
  const app = createApp({}).provide(machinePreviewKey, projection).use(getActivePinia()!)
  const fleet = app.runWithContext(setup)
  const agents = useAgentSessionsStore()
  if (first === "cache") {
    gate.resolve(cached)
    await flushPromises()
    expect(fleet.findWorkspace(workspaceId)?.workspace.name).toBe("Preview")
    expect(fleet.findSession("30")?.session.title).toBe("From disk")
    expect(fleet.catalog).toBeNull()
    expect(fleet.canManageCatalog).toBe(false)
    expect(agents.sessions["30"]).toBeUndefined()
    expect(agents.views).toEqual({})
  }
  vi.mocked(platformClient.catalog.list).mockResolvedValue({ ...catalogFixture(), workspaces: [], sessionIds: [] })
  const previous = platformClient.agent.history
  platformClient.agent.history = { available: () => false, list: async () => [], events: async () => [], snapshot: async () => agentSnapshot() }
  try {
    await Promise.all([fleet.refreshLocalCatalog(), agents.refresh()])
    gate.resolve(cached)
    await flushPromises()
    expect(fleet.findWorkspace(workspaceId)).toBeNull()
    expect(fleet.findSession("30")).toBeNull()
  } finally { platformClient.agent.history = previous }
})

const localEnrollment = (): LocalEnrollment => ({
  configured: true, connected: true, revoked: false,
  serverUrl: "https://fleet.example", teamId: "team-1", machineId: "central-machine",
  identity: { originId: "local-origin", machineId: "1" }, machineName: "This computer",
})
async function setupAccount(targetId: string, enrollment?: LocalEnrollment) {
  configureClient({ ...getClient(), target: { id: targetId, local: false } })
  const fake = fakeCentral({ enrollment })
  const account = createAccountSession(fake.central)
  accounts.push(account)
  await vi.waitFor(() => expect(account.ready.value).toBe(true))
  const app = createApp({}).provide(accountSessionKey, account).use(getActivePinia()!)
  return { store: app.runWithContext(setup), account, fake }
}

test.each([
  { targetId: "central-machine", local: true },
  { targetId: "remote-machine", local: false },
  { targetId: "1", local: false },
])("identifies $targetId as local=$local using this client's central registration", async ({ targetId, local }) => {
  const { store } = await setupAccount(targetId, localEnrollment())
  expect(store.findMachine(targetId)?.local).toBe(local)
})

test("a browser account without a hosted daemon has no local machine", async () => {
  configureClient({ ...getClient(), platform: "web" })
  const { store } = await setupAccount("central-machine")
  expect(store.machines[0]?.local).toBe(false)
})

test("local identity follows enrollment refreshes and is independent of daemon presence", async () => {
  const { store, account, fake } = await setupAccount("central-machine", { ...localEnrollment(), configured: false })
  const machine = () => store.findMachine("central-machine")!
  expect(machine().local).toBe(false)

  fake.state.enrollment = localEnrollment()
  await account.refreshMachines()
  expect(machine().local).toBe(true)

  fake.state.enrollment.connected = false
  await account.refreshMachines()
  expect(machine().local).toBe(true)

  fake.state.enrollment.revoked = true
  await account.refreshMachines()
  expect(machine().local).toBe(false)

  fake.state.enrollment = { ...localEnrollment(), serverUrl: "https://another.example" }
  await account.refreshMachines()
  expect(machine().local).toBe(false)

  fake.state.enrollment = localEnrollment()
  await account.refreshMachines()
  expect(machine().local).toBe(true)
})

test("maps configured directories onto the workspace and exposes only Session-owned worktrees", async () => {
  const store = setup()
  expect(store.machines).toHaveLength(1)
  expect(store.machines[0]?.local).toBe(true)
  expect(store.newSessionTarget?.workspace).toBeUndefined()
  await store.refreshLocalCatalog()
  expect(store.catalogIdentity).toEqual({ teamId: "1", machineId: "9007199254740999" })
  expect(store.machines[0]!.id).toBe("local-daemon")
  const workspace = store.findWorkspace(workspaceId)!.workspace
  expect(workspace.name).toBe("storefront")
  expect(workspace.directories.map(({ path }) => path)).toEqual(["/code/web", "/code/api"])
  expect(workspace.directories[0]!.git).toBeUndefined()
  expect(workspace).not.toHaveProperty("worktrees")
  expect(store.newSessionTarget!.workspace!.id).toBe(workspaceId)
  expect(store.findWorktree(mainWorktreeId)).toBeNull()
  expect(workspace.sessions).toHaveLength(1)
  const session = workspace.sessions[0]!
  expect(session.id).toBe(sessionId)
  expect(session).not.toHaveProperty("title")
  expect(session).not.toHaveProperty("provider")
  expect(session.worktree!.id).toBe(sessionWorktreeId)
  expect(session.worktree).not.toHaveProperty("sessions")
  expect(store.findSession(sessionId)?.session).toBe(session)
  expect(store.findWorktree(sessionWorktreeId)?.session).toBe(session)
})

test("findWorktree resolves machine-scoped Session worktrees", async () => {
  const store = setup()
  const snapshot = catalogFixture()
  snapshot.workspaces = []
  snapshot.sessions = [{ id: "41", sessionId: "40", directories: [{ path: "/home/demo" }] }]
  vi.mocked(platformClient.catalog.list).mockResolvedValue(snapshot)
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions["40"] = { ...agentSnapshot().session, id: "40", workspaceId: undefined, title: "Home chat", context: "directory", archiveState: "active" }
  const location = store.findWorktree("41")
  expect(location?.workspace).toBeUndefined()
  expect(location?.session.id).toBe("40")
  expect(location?.worktree.directories.map(({ path }) => path)).toEqual(["/home/demo"])
  expect(store.findSession("40")?.worktree?.id).toBe("41")
})

test("terminal ownership follows live changes and survives catalog refreshes", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const terminals = useTerminalsStore()
  terminals.sessions = [
    { id: "machine-terminal", title: "shell", cwd: "/code/web", cols: 80, rows: 24, status: "running" },
    { id: "session-terminal", title: "shell", cwd: "/worktrees/api/session", cols: 80, rows: 24, status: "running", worktreeId: sessionWorktreeId },
  ]
  expect(store.machines[0]!.terminals.map(terminal => terminal.id)).toEqual(["machine-terminal"])
  expect(store.findTerminal("machine-terminal")?.worktree).toBeUndefined()
  const session = store.findSession(sessionId)!
  expect(store.findTerminal("session-terminal")?.session).toBe(session.session)
  expect(store.findTerminal("session-terminal")?.worktree).toBe(session.worktree)

  terminals.sessions[1]!.title = "build"
  expect(store.findTerminal("session-terminal")?.terminal.title).toBe("build")
  vi.mocked(platformClient.catalog.list).mockResolvedValueOnce(catalogFixture())
  await store.refreshLocalCatalog()
  expect(store.findWorktree(sessionWorktreeId)?.worktree.terminals.map(terminal => terminal.id)).toEqual(["session-terminal"])

  terminals.sessions[0]!.worktreeId = sessionWorktreeId
  expect(store.machines[0]!.terminals).toEqual([])
  expect(store.findTerminal("machine-terminal")?.worktree?.id).toBe(sessionWorktreeId)
  delete terminals.sessions[1]!.worktreeId
  expect(store.machines[0]!.terminals.map(terminal => terminal.id)).toEqual(["session-terminal"])
  expect(store.findTerminal("session-terminal")?.session).toBeUndefined()

  terminals.sessions = []
  expect(store.findTerminal("machine-terminal")).toBeNull()
  expect(store.findTerminal("session-terminal")).toBeNull()
  expect(store.findWorktree(sessionWorktreeId)?.worktree.terminals).toEqual([])
})

test("terminal updates reach their owners without rebuilding the Session tree", async () => {
  const store = setup()
  const snapshot = catalogFixture()
  snapshot.sessions = [{ id: "41", sessionId: "40", directories: [{ path: "/home/demo" }] }]
  vi.mocked(platformClient.catalog.list).mockResolvedValue(snapshot)
  await store.refreshLocalCatalog()
  const terminals = useTerminalsStore()
  const machines = store.machines
  const workspaceSession = store.findSession(sessionId)!
  const machineSession = store.findSession("40")!
  const ids = computed(() => [
    machines[0]!.terminals.map(shell => shell.id),
    workspaceSession.worktree!.terminals.map(shell => shell.id),
    machineSession.worktree!.terminals.map(shell => shell.id),
  ])
  const owner = computed(() => store.findTerminal("shell")?.session)
  expect(ids.value).toEqual([[], [], []])
  expect(owner.value).toBeUndefined()

  const shell = { id: "shell", title: "shell", cwd: "/home/demo", cols: 80, rows: 24, status: "running" as const }
  terminals.sessions.push(shell)
  expect(store.machines).toBe(machines)
  expect(ids.value).toEqual([["shell"], [], []])
  expect(store.findTerminal(shell.id)?.machine).toBe(machines[0])
  terminals.sessions[0] = { ...shell, worktreeId: sessionWorktreeId }
  expect(owner.value).toBe(workspaceSession.session)
  expect(ids.value).toEqual([[], ["shell"], []])
  terminals.sessions[0] = { ...shell, worktreeId: sessionWorktreeId, cols: 100 }
  expect(store.findSession(sessionId)).toBe(workspaceSession)
  expect(store.findWorktree(sessionWorktreeId)?.worktree).toBe(workspaceSession.worktree)
  terminals.sessions[0]!.worktreeId = "41"
  expect(owner.value).toBe(machineSession.session)
  expect(ids.value).toEqual([[], [], ["shell"]])
  terminals.sessions[0]!.worktreeId = "missing"
  expect(store.findTerminal(shell.id)).toBeNull()
  expect(ids.value).toEqual([[], [], []])
  terminals.sessions = []
  expect(store.machines).toBe(machines)
  expect(store.findSession("40")).toBe(machineSession)
})

test("machine and workspace session summaries follow shared completion and read markers", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, lastCompletedSeq: "7" }
  agents.sessions["40"] = { ...agentSnapshot().session, id: "40", workspaceId: undefined, lastCompletedSeq: "11", lastReadSeq: "8" }
  expect(store.findSession(sessionId)?.session.lastCompletedSeq).toBe("7")
  expect(store.findSession("40")?.session).toMatchObject({ lastCompletedSeq: "11", lastReadSeq: "8" })
  agents.sessions[sessionId]!.lastReadSeq = "7"
  agents.sessions["40"]!.lastReadSeq = "11"
  expect(store.findSession(sessionId)?.session.lastReadSeq).toBe("7")
  expect(store.findSession("40")?.session.lastReadSeq).toBe("11")
})

test("building a large fleet reads terminal ownership once and reuses it across session updates", async () => {
  const store = setup()
  const snapshot = catalogFixture()
  const sessionCount = 60
  snapshot.workspaces[0]!.worktrees.push(...Array.from({ length: sessionCount }, (_, index) => ({
    id: `worktree-${index}`, sessionId: `session-${index}`, workspaceId, directories: [{ path: `/worktrees/${index}` }],
  })))
  vi.mocked(platformClient.catalog.list).mockResolvedValue(snapshot)
  await store.refreshLocalCatalog()
  const terminals = useTerminalsStore()
  let ownershipReads = 0
  terminals.sessions = Array.from({ length: 240 }, (_, index) => ({
    id: `terminal-${index}`, title: "shell", cwd: "/code/web", cols: 80, rows: 24, status: "running",
    get worktreeId() { ownershipReads++; return `worktree-${index % sessionCount}` },
  }))
  const agents = useAgentSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, title: "Before" }

  const workspace = store.findWorkspace(workspaceId)!.workspace
  expect(workspace.sessions).toHaveLength(sessionCount + 1)
  expect(workspace.sessions[1]!.worktree!.terminals.map(terminal => terminal.id)).toEqual([
    "terminal-0", "terminal-60", "terminal-120", "terminal-180",
  ])
  // A bounded linear scan catches the previous Session × Terminal traversal
  // without relying on wall-clock thresholds or Vue's exact getter call count.
  expect(ownershipReads).toBeLessThanOrEqual(terminals.sessions.length * 2)
  const initialReads = ownershipReads
  agents.sessions[sessionId] = { ...agents.sessions[sessionId]!, title: "After" }
  expect(store.findSession(sessionId)?.session.title).toBe("After")
  expect(ownershipReads).toBe(initialReads)

  const machines = store.machines
  agents.sessions[sessionId]!.lastEventSeq = "99"
  expect(store.machines).toBe(machines)
})

test("metadata-only sessions follow workspace ownership changes and removal", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions.chat = { ...agentSnapshot().session, id: "chat", workspaceId, title: "Chat" }
  expect(store.findSession("chat")?.workspace?.id).toBe(workspaceId)

  delete agents.sessions.chat.workspaceId
  expect(store.findSession("chat")?.workspace).toBeUndefined()
  expect(store.machines[0]!.sessions.map(session => session.id)).toEqual(["chat"])
  expect(store.findWorkspace(workspaceId)!.workspace.sessions.map(session => session.id)).not.toContain("chat")

  agents.sessions.chat.workspaceId = workspaceId
  expect(store.findSession("chat")?.workspace?.id).toBe(workspaceId)
  expect(store.machines[0]!.sessions).toEqual([])
  delete agents.sessions.chat
  expect(store.findSession("chat")).toBeNull()
})

test("workspace creation selects its configured directories without exposing an empty main worktree", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const paths = [{ path: "/code/new" }]
  const created = { id: "20", name: "new workspace", worktrees: [{ id: "21", workspaceId: "20", directories: paths }] }
  const create = vi.spyOn(platformClient.catalog, "createWorkspace").mockResolvedValue(created)
  await store.createWorkspace("new workspace", paths)
  expect(create).toHaveBeenCalledWith("new workspace", paths)
  expect(store.newSessionTarget!.workspace!.id).toBe("20")
  expect(store.newSessionTarget!.workspace!.directories.map(({ path }) => ({ path }))).toEqual(paths)
  expect(store.newSessionTarget!.workspace!.sessions).toEqual([])
  expect(store.findWorktree("21")).toBeNull()
  expect(trackEvent).toHaveBeenCalledExactlyOnceWith("workspace_created", { directory_count: 1 })
})

test("failed workspace creation does not record a successful creation", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  vi.spyOn(platformClient.catalog, "createWorkspace").mockRejectedValue(new Error("Directory is unavailable"))
  await expect(store.createWorkspace("Private workspace", [{ path: "/private/project" }])).rejects.toThrow("Directory is unavailable")
  expect(trackEvent).not.toHaveBeenCalled()
})

test("a lost creation reply is recovered by live paths on retry without creating again", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const paths = [{ path: "C:\\code\\new" }]
  const create = vi.spyOn(platformClient.catalog, "createWorkspace").mockRejectedValueOnce(new Error("Reply lost"))
  await expect(store.createWorkspace("New", paths)).rejects.toThrow("Reply lost")
  const snapshot = catalogFixture()
  snapshot.workspaces.push({ id: "20", name: "New", worktrees: [{ id: "21", directories: [{ path: "c:/code/new/" }] }] })
  const list = vi.spyOn(platformClient.catalog, "list").mockResolvedValueOnce(snapshot)
  const recovered = await store.createWorkspace("New", paths)
  expect(list).toHaveBeenLastCalledWith({ live: true })
  expect(create).toHaveBeenCalledOnce()
  expect(recovered.id).toBe("20")
  expect(store.newSessionTarget!.workspace!.id).toBe("20")
})

test("workspace completion uses the context captured before its request", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const captured = vi.fn()
  vi.mocked(captureAnalyticsContext).mockReturnValueOnce(captured)
  const response = Promise.withResolvers<Awaited<ReturnType<typeof platformClient.catalog.createWorkspace>>>()
  vi.spyOn(platformClient.catalog, "createWorkspace").mockReturnValueOnce(response.promise)
  const operation = store.createWorkspace("Private workspace", [{ path: "/private/project" }])
  response.resolve({ id: "20", name: "Private workspace", worktrees: [] })
  await operation
  expect(trackEvent).not.toHaveBeenCalled()
  expect(captured).toHaveBeenCalledExactlyOnceWith("workspace_created", { directory_count: 1 })
})

test("workspace updates replace configured directories and retain Session paths; disconnection keeps the catalog read-only", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const updated = catalogFixture().workspaces[0]!
  updated.name = "renamed"
  updated.worktrees[0]!.directories.reverse()
  const update = vi.spyOn(platformClient.catalog, "updateWorkspace").mockResolvedValue(updated)
  const paths = [{ path: "/code/api" }, { path: "/code/web" }]
  await store.updateWorkspace(workspaceId, "renamed", paths)
  expect(update).toHaveBeenCalledWith(workspaceId, "renamed", paths)
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("renamed")
  expect(store.findWorkspace(workspaceId)?.workspace.directories.map(({ path }) => path)).toEqual(paths.map(({ path }) => path))
  expect(store.findWorktree(mainWorktreeId)).toBeNull()
  expect(store.findSession(sessionId)?.worktree?.directories.map(({ path }) => path)).toEqual(["/worktrees/api/session"])
  expect(store.newSessionTarget!.workspace!.id).toBe(workspaceId)
  vi.mocked(platformClient.catalog.list).mockRejectedValueOnce(new Error("Daemon disconnected"))
  await store.refreshLocalCatalog()
  expect(store.catalogError).toBe("Daemon disconnected")
  expect(store.canManageCatalog).toBe(false)
  expect(store.findWorkspace(workspaceId)?.workspace.directories.map(({ path }) => path)).toEqual(paths.map(({ path }) => path))
  await expect(store.updateWorkspace(workspaceId, "retry", paths)).rejects.toThrow("Daemon disconnected")
  expect(update).toHaveBeenCalledTimes(1)
})

test("Session removal keeps the workspace selected and workspace deletion reconciles the selection", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const updated = catalogFixture()
  updated.workspaces[0]!.worktrees = [updated.workspaces[0]!.worktrees[0]!]
  vi.mocked(platformClient.catalog.list).mockImplementation(async () => structuredClone(updated))
  changed()
  await vi.waitFor(() => expect(store.findWorktree(sessionWorktreeId)).toBeNull())
  expect(store.findSession(sessionId)).toBeNull()
  expect(store.newSessionTarget!.workspace!.id).toBe(workspaceId)
  updated.workspaces.push({ id: "20", name: "second", worktrees: [{ id: "21", workspaceId: "20", directories: [{ path: "/code/second" }] }] })
  await store.refreshLocalCatalog()
  store.targetWorkspace(null)
  expect(store.newSessionTarget?.workspace).toBeUndefined()
  await store.refreshLocalCatalog()
  expect(store.newSessionTarget?.workspace).toBeUndefined()
  store.targetWorkspace("20")
  expect(store.newSessionTarget!.workspace!.id).toBe("20")
  const remove = vi.spyOn(platformClient.catalog, "deleteWorkspace").mockResolvedValue()
  await store.deleteWorkspace("20")
  expect(store.newSessionTarget!.workspace!.id).toBe(workspaceId)
  await store.deleteWorkspace(workspaceId)
  expect(remove).toHaveBeenCalledWith(workspaceId)
  expect(store.newSessionTarget?.workspace).toBeUndefined()
  expect(store.newSessionTarget?.machine.id).toBe("local-daemon")
})

test("deleting a workspace can remove its active and archived sessions first", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, archiveState: "active" }
  agents.sessions.archived = { ...agentSnapshot().session, id: "archived", workspaceId, archiveState: "archived", title: "Old chat" }
  const order: string[] = []
  vi.spyOn(agents, "remove").mockImplementation(async id => { order.push(id) })
  vi.spyOn(platformClient.catalog, "deleteWorkspace").mockImplementation(async () => {
    order.push("workspace")
    if (order.filter(step => step === "workspace").length === 1) throw new Error(`workspace ${workspaceId} still has active sessions`)
  })
  await store.deleteWorkspace(workspaceId, { deleteSessions: true })
  expect(order).toEqual(["workspace", sessionId, "archived", "workspace"])
  expect(store.findWorkspace(workspaceId)).toBeNull()
})

test("deleting workspace sessions unpins them so the sidebar cannot open removed Sessions", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  const pins = usePinnedSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, archiveState: "active", title: "Pinned chat" }
  pins.pin(store.targetId, sessionId, "Pinned chat")
  expect(pins.isPinned(store.targetId, sessionId)).toBe(true)
  vi.spyOn(agents, "remove").mockImplementation(async id => { delete agents.sessions[id] })
  vi.spyOn(platformClient.catalog, "deleteWorkspace")
    .mockRejectedValueOnce(new Error(`workspace ${workspaceId} still has active sessions`))
    .mockResolvedValueOnce()
  await store.deleteWorkspace(workspaceId, { deleteSessions: true })
  expect(pins.isPinned(store.targetId, sessionId)).toBe(false)
  expect(store.findWorkspace(workspaceId)).toBeNull()
})

test("a session deletion failure leaves the workspace in place", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  const pins = usePinnedSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, archiveState: "active", title: "Pinned chat" }
  pins.pin(store.targetId, sessionId, "Pinned chat")
  vi.spyOn(agents, "remove").mockRejectedValue(new Error("Worktree cleanup failed"))
  const remove = vi.spyOn(platformClient.catalog, "deleteWorkspace").mockRejectedValueOnce(new Error(`workspace ${workspaceId} still has active sessions`))
  await expect(store.deleteWorkspace(workspaceId, { deleteSessions: true })).rejects.toThrow("Worktree cleanup failed")
  expect(remove).toHaveBeenCalledTimes(1)
  expect(store.findWorkspace(workspaceId)?.workspace.id).toBe(workspaceId)
  expect(pins.isPinned(store.targetId, sessionId)).toBe(true)
})

test("a workspace deletion rejected for another reason does not remove its sessions", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, archiveState: "archived" }
  const removeSession = vi.spyOn(agents, "remove").mockResolvedValue()
  vi.spyOn(platformClient.catalog, "deleteWorkspace").mockRejectedValue(new Error("Remove this Workspace's scheduled tasks before deleting it"))
  await expect(store.deleteWorkspace(workspaceId, { deleteSessions: true })).rejects.toThrow("scheduled tasks")
  expect(removeSession).not.toHaveBeenCalled()
  expect(store.findWorkspace(workspaceId)?.workspace.id).toBe(workspaceId)
})

test("catalog notifications reconcile a selected workspace removed by another client", async () => {
  const store = setup()
  const snapshot = catalogFixture()
  snapshot.workspaces.push({ id: "20", name: "second", worktrees: [{ id: "21", workspaceId: "20", directories: [{ path: "/code/second" }] }] })
  vi.mocked(platformClient.catalog.list).mockResolvedValue(snapshot)
  await store.refreshLocalCatalog()
  store.targetWorkspace("20")
  vi.mocked(platformClient.catalog.list).mockResolvedValue(catalogFixture())
  changed()
  await vi.waitFor(() => expect(store.newSessionTarget!.workspace!.id).toBe(workspaceId))
  expect(store.findWorkspace("20")).toBeNull()
})


test("merges durable titles and keeps failed provisioning visible without fabricating a Worktree", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions = {
    [sessionId]: { ...agentSnapshot().session, id: sessionId, workspaceId, title: "A real title" },
    "failed": { ...agentSnapshot().session, id: "failed", workspaceId, lifecycle: "provision_failed", title: "Could not create context" },
  }
  await vi.waitFor(() => expect(store.findSession(sessionId)?.session.title).toBe("A real title"))
  expect(store.findSession("failed")?.session.title).toBe("Could not create context")
  expect(store.findSession("failed")?.worktree).toBeUndefined()
  await store.refreshLocalCatalog()
  expect(store.findSession(sessionId)?.session.title).toBe("A real title")
  expect(store.findSession("failed")).not.toBeNull()
  delete agents.sessions["failed"]
  await vi.waitFor(() => expect(store.findSession("failed")).toBeNull())
})

test("Session titles, context and archive state follow agent metadata without a catalog refresh", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  agents.sessions[sessionId] = { ...agentSnapshot().session, id: sessionId, workspaceId, title: "Initial title", context: "worktree", archiveState: "active" }
  expect(store.findSession(sessionId)?.session).toMatchObject({ title: "Initial title", context: "worktree", archiveState: "active" })

  Object.assign(agents.sessions[sessionId]!, { title: "Updated title", archiveState: "archived" })
  expect(store.findSession(sessionId)?.session).toMatchObject({ title: "Updated title", context: "worktree", archiveState: "archived" })
  expect(store.findSession(sessionId)?.worktree?.id).toBe(sessionWorktreeId)
  agents.sessions[sessionId]!.archiveState = "active"
  expect(store.findSession(sessionId)?.session.archiveState).toBe("active")
  expect(platformClient.catalog.list).toHaveBeenCalledOnce()
})

test("resolves provider identity only from successful snapshots and keeps it through refresh failures", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  agents.sessions = { [sessionId]: { ...agentSnapshot().session, id: sessionId, workspaceId, provider: "work-codex" } }
  await vi.waitFor(() => expect(store.findSession(sessionId)?.session.providerUnavailable).toBe(false))
  expect(store.findSession(sessionId)?.session.provider).toBeUndefined()
  const list = vi.spyOn(platformClient.providers, "list").mockResolvedValue({ revision: "test-settings", shellEnvironmentDefault: true, templates: [], providers: [
    { id: "work-codex", template: "codex", name: "Work Codex", icon: "deepseek", env: {} },
  ] })
  await providers.refresh()
  await vi.waitFor(() => expect(store.findSession(sessionId)?.session.provider).toBe("Work Codex"))
  expect(store.findSession(sessionId)?.session).toMatchObject({ providerIcon: "deepseek", providerTemplate: "codex", providerUnavailable: false })
  providers.providers[0]!.name = "Renamed Codex"
  providers.providers[0]!.icon = "openai"
  expect(store.findSession(sessionId)?.session).toMatchObject({ provider: "Renamed Codex", providerIcon: "openai" })
  list.mockRejectedValueOnce(new Error("Disconnected"))
  await providers.refresh()
  await store.refreshLocalCatalog()
  expect(store.findSession(sessionId)?.session).toMatchObject({ provider: "Renamed Codex", providerIcon: "openai", providerTemplate: "codex", providerUnavailable: false })
  list.mockResolvedValue({ revision: "test-settings-removed", shellEnvironmentDefault: true, templates: [], providers: [] })
  await providers.refresh()
  await vi.waitFor(() => expect(store.findSession(sessionId)?.session.providerUnavailable).toBe(true))
  expect(store.findSession(sessionId)?.session.provider).toBeUndefined()
  expect(store.findSession(sessionId)?.session.providerIcon).toBeUndefined()
})


function pendingCatalog() {
  let resolve!: (snapshot: CatalogSnapshot) => void
  const promise = new Promise<CatalogSnapshot>(done => { resolve = done })
  return { promise, resolve }
}

function remoteFleet() {
  const machine = machineFixture("remote", "team-1", "Remote")
  const { central, state, emit } = fakeCentral({ machines: [machine] })
  const read = vi.fn(async (): Promise<CatalogSnapshot> => ({ ...catalogFixture(), inventoryRevision: "10" }))
  central.catalog = async () => ({ snapshot: await read(), machineId: machine.id, lastObservedAt: "now" })
  central.sessions = vi.fn(async () => [])
  const remote = remoteMachineClient(getClient(), central, machine)
  configureClient(remote.api)
  return { store: setup(), read, remote, machine, state, emit, central, rpc: vi.mocked(central.rpc), sessions: vi.mocked(central.sessions) }
}

test("focus publishes remote summaries before inventory and shares the provider read", async ({ onTestFinished }) => {
  const { store, read, remote, sessions, rpc } = remoteFleet()
  onTestFinished(remote.dispose)
  const agents = useAgentSessionsStore()
  agents.sessions["90"] = { ...agentSnapshot().session, id: "90" }
  const hold = pendingCatalog()
  read.mockReturnValueOnce(hold.promise)
  rpc.mockResolvedValue([])
  sessions.mockResolvedValue([agentSnapshot()])
  store.refreshViews()
  store.refreshViews()
  await flushPromises()
  expect(agents.sessions["30"]).toBeDefined()
  expect(agents.sessions["90"]).toBeDefined()
  expect(read).toHaveBeenCalledOnce()
  expect(sessions).toHaveBeenCalledOnce()
  hold.resolve(catalogFixture())
  await flushPromises()
  expect(agents.sessions["90"]).toBeUndefined()
  expect(read).toHaveBeenCalledOnce()
})

test("a provider inventory burst shares one catalog and bounds each unscoped reconciliation", async ({ onTestFinished }) => {
  const { store, read, remote, machine, emit, rpc, sessions, central } = remoteFleet()
  onTestFinished(remote.dispose)
  await store.refreshLocal()
  const providers = useProvidersStore()
  // The missing row needs deletion corroboration from the very same inventory.
  const agents = useAgentSessionsStore()
  agents.sessions["90"] = { ...agentSnapshot().session, id: "90" }
  const roster = vi.mocked(central.machines)
  roster.mockClear()
  read.mockClear()
  rpc.mockResolvedValue([])
  central.catalog = async () => ({ machineId: machine.id, lastObservedAt: "now", snapshot: await read(),
    providers: { revision: "new", providers: [{ id: "codex", name: "New Agent", template: "codex" }] } })
  for (let i = 0; i < 100; i++) emit({ type: "catalogChanged", teamId: machine.teamId, machineId: machine.id })
  await flushPromises()
  expect(providers.providers[0]?.name).toBe("New Agent")
  expect(agents.sessions["90"]).toBeUndefined()
  expect(read).toHaveBeenCalledOnce()
  expect(roster).not.toHaveBeenCalled()
  expect(sessions).toHaveBeenCalledOnce()
  expect(rpc.mock.calls.map(args => args[2]).sort()).toEqual(["_deskfleet/session/list", "terminalList"])
})

test("a single Session notification through the machine adapter skips catalog, terminal and archive reads", async ({ onTestFinished }) => {
  const { store, read, remote, machine, emit, rpc, sessions } = remoteFleet()
  onTestFinished(remote.dispose)
  const snapshot = agentSnapshot()
  sessions.mockResolvedValue([snapshot])
  emit({ type: "catalogChanged", teamId: machine.teamId, machineId: machine.id, sessionId: snapshot.session.id })
  await vi.waitFor(() => expect(useAgentSessionsStore().sessions[snapshot.session.id]?.title).toBe(snapshot.session.title))
  expect(sessions).toHaveBeenCalledExactlyOnceWith(machine.teamId, machine.id, snapshot.session.id)
  expect(rpc).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
  expect(store.catalog).toBeNull()
  sessions.mockClear()
  sessions.mockResolvedValue([{ ...snapshot, session: { ...snapshot.session, title: "Renamed", lastEventSeq: "1" } }])
  for (let i = 0; i < 100; i++) emit({ type: "catalogChanged", teamId: machine.teamId, machineId: machine.id, sessionId: snapshot.session.id })
  await flushPromises()
  expect(useAgentSessionsStore().sessions[snapshot.session.id]?.title).toBe("Renamed")
  expect(sessions).toHaveBeenCalledExactlyOnceWith(machine.teamId, machine.id, snapshot.session.id)
  expect(rpc).not.toHaveBeenCalled()
  expect(read).not.toHaveBeenCalled()
})

interface WorkspaceStep {
  op: string
  revision: number
  project: number
  visible: number
  selected: "home" | "machine" | "project"
}

for (const { file, steps } of quintTraces<WorkspaceStep>("client_workspace_catalog")) {
  test(`Quint workspace catalog ${file}`, async ({ onTestFinished }) => {
    vi.useFakeTimers()
    const { store, read, rpc, remote } = remoteFleet()
    onTestFinished(remote.dispose)
    const id = "20"
    const directories = (version: number) => [{ path: `/code/${version}` }]
    const project = (version: number) => ({
      id, name: `Project ${version}`, worktrees: [{ id: "21", workspaceId: id, directories: directories(version) }],
    })
    const inventory = (revision: number, version: number) => {
      const snapshot = catalogFixture()
      if (version) snapshot.workspaces.push(project(version))
      return { ...snapshot, inventoryRevision: String(revision) }
    }
    read.mockResolvedValueOnce(inventory(1, 0))
    await store.refreshLocal()
    let creation: (() => Promise<unknown>) | undefined
    let loading: ((failed: boolean) => Promise<void>) | undefined
    for (const step of steps) {
      const { revision, op, visible, selected } = step
      const inventoryRevision = String(revision)
      switch (op) {
        case "create": {
          const value = { ...project(revision), inventoryRevision }
          const reply = Promise.withResolvers<typeof value>()
          rpc.mockReturnValueOnce(reply.promise)
          const creating = store.createWorkspace(value.name, directories(revision))
          creation = () => { reply.resolve(value); return creating }
          break
        }
        case "receipt": await creation!(); break
        case "choose": store.targetWorkspace(null); break
        case "rename": {
          const value = project(revision)
          rpc.mockResolvedValueOnce({ ...value, inventoryRevision })
          await store.updateWorkspace(id, value.name, directories(revision))
          break
        }
        case "delete":
          rpc.mockResolvedValueOnce({ inventoryRevision })
          await store.deleteWorkspace(id)
          break
        case "peer": break // Only a subsequent inventory can reveal the peer's rename.
        case "read": {
          const reply = Promise.withResolvers<CatalogSnapshot>()
          const captured = inventory(revision, step.project)
          read.mockReturnValueOnce(reply.promise)
          const refreshing = store.refreshLocalCatalog({ background: true })
          loading = failed => {
            if (failed) reply.reject(new Error("Read timed out"))
            else reply.resolve(captured)
            return refreshing
          }
          break
        }
        case "fail":
          read.mockResolvedValueOnce(inventory(revision, step.project))
          await loading!(true)
          break
        case "reply": await loading!(false); break
        default: throw new Error(`Unknown catalog transition ${op}`)
      }
      const row = store.findWorkspace(id)?.workspace
      expect(store.catalogError, op).toBeNull()
      expect(store.canManageCatalog, op).toBe(true)
      expect(row?.name, op).toBe(visible ? project(visible).name : undefined)
      expect(row?.directories.map(d => d.path), op).toEqual(visible ? [directories(visible)[0]!.path] : undefined)
      expect(store.newSessionTarget?.workspace?.id, op).toBe(selected === "project" ? id : selected === "home" ? workspaceId : undefined)
    }
  })
}

test("a direct creation preserves a newer target and only a fresh read failure disables writes", async () => {
  vi.useFakeTimers()
  const store = setup()
  await store.refreshLocalCatalog()
  const old = Promise.withResolvers<CatalogSnapshot>()
  const list = vi.mocked(platformClient.catalog.list).mockReturnValueOnce(old.promise)
    .mockRejectedValueOnce(new Error("Daemon disconnected"))
  const loading = store.refreshLocalCatalog({ background: true })
  const created = { id: "20", name: "Created", worktrees: [] }
  vi.spyOn(platformClient.catalog, "createWorkspace").mockResolvedValueOnce(created)
  const creating = store.createWorkspace(created.name, [{ path: "/code/new" }])
  store.targetWorkspace(null)
  await creating
  old.reject(new Error("Previous read timed out"))
  await loading
  expect(list).toHaveBeenCalledTimes(3)
  expect(store.catalogError).toBe("Daemon disconnected")
  expect(store.canManageCatalog).toBe(false)
  expect(store.findWorkspace(created.id)?.workspace.name).toBe(created.name)
  expect(store.newSessionTarget?.workspace).toBeUndefined()
})

test("late catalog responses cannot undo confirmed remote creation, rename or deletion", async ({ onTestFinished }) => {
  const { store, read, rpc, remote } = remoteFleet()
  onTestFinished(remote.dispose)
  await store.refreshLocal()
  const old = pendingCatalog()
  read.mockReturnValueOnce(old.promise)
  const loading = store.refreshLocalCatalog()
  const rename = { ...catalogFixture().workspaces[0]!, name: "Renamed", inventoryRevision: "11" }
  const created = { id: "20", name: "Created", worktrees: [], inventoryRevision: "12" }
  rpc.mockResolvedValueOnce(rename).mockResolvedValueOnce(created)
  await store.updateWorkspace(workspaceId, rename.name, [{ path: "/code/web" }])
  await store.createWorkspace(created.name, [{ path: "/code/new" }])
  old.resolve({ ...catalogFixture(), inventoryRevision: "10" })
  await loading
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe(rename.name)
  expect(store.newSessionTarget?.workspace?.id).toBe(created.id)

  const beforeDelete = pendingCatalog()
  read.mockReturnValueOnce(beforeDelete.promise)
  const deleting = store.refreshLocalCatalog()
  rpc.mockResolvedValueOnce({ inventoryRevision: "14" })
  await store.deleteWorkspace(created.id)
  beforeDelete.resolve({ ...catalogFixture(), inventoryRevision: "13", workspaces: [rename, created] })
  await deleting
  expect(store.findWorkspace(created.id)).toBeNull()

  // Newer inventories remain authoritative, and an older replica cannot undo them.
  read.mockResolvedValueOnce({ ...catalogFixture(), inventoryRevision: "15" })
  await store.refreshLocalCatalog()
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("storefront")
  read.mockResolvedValueOnce({ ...catalogFixture(), inventoryRevision: "13", workspaces: [rename, created] })
  await store.refreshLocalCatalog()
  expect(store.findWorkspace(created.id)).toBeNull()
  expect(store.catalog?.inventoryRevision).toBe("15")
})

test("a delayed write reply cannot replace a newer confirmed write to the same Workspace", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  const original = catalogFixture().workspaces[0]!
  const old = Promise.withResolvers<typeof original & { inventoryRevision: string }>()
  vi.spyOn(platformClient.catalog, "updateWorkspace").mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ ...original, name: "Latest", inventoryRevision: "9007199254740993" })
  const first = store.updateWorkspace(workspaceId, "First", [{ path: "/code/web" }])
  await store.updateWorkspace(workspaceId, "Latest", [{ path: "/code/web" }])
  old.resolve({ ...original, name: "First", inventoryRevision: "9007199254740992" })
  await first
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("Latest")
})

test("each completed catalog read advances the visible inventory during a continuous burst", async () => {
  const store = setup()
  const reads = Array.from({ length: 6 }, pendingCatalog)
  for (const read of reads) vi.mocked(platformClient.catalog.list).mockReturnValueOnce(read.promise)
  const loading = store.refreshLocalCatalog()
  for (const [index, read] of reads.entries()) {
    if (index < reads.length - 1) changed()
    const snapshot = catalogFixture()
    snapshot.workspaces[0]!.name = String(index)
    read.resolve({ ...snapshot, inventoryRevision: String(index + 1) })
    await read.promise
    expect(store.findWorkspace(workspaceId)?.workspace.name).toBe(String(index))
  }
  await loading
  expect(platformClient.catalog.list).toHaveBeenCalledTimes(6)
})

test("the first inventory remains readable before a migrated registration republishes", async () => {
  const store = setup()
  vi.mocked(platformClient.catalog.list).mockResolvedValueOnce({ ...catalogFixture(), inventoryRevision: "-1" })
  await store.refreshLocalCatalog()
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("storefront")
})

test("a catalog notification during a failed read still refreshes the inventory", async () => {
  const store = setup()
  const pending = Promise.withResolvers<CatalogSnapshot>()
  const list = vi.mocked(platformClient.catalog.list).mockReturnValueOnce(pending.promise)
  const loading = store.refreshLocalCatalog()
  changed()
  pending.reject(new Error("Catalog temporarily unavailable"))
  await loading
  expect(list).toHaveBeenCalledTimes(2)
  expect(store.findSession(sessionId)).not.toBeNull()
  expect(store.catalogError).toBeNull()
  expect(store.catalogReady).toBe(true)
})

test("a transient catalog read failure recovers without a presence or catalog notification", async ({ onTestFinished }) => {
  vi.useFakeTimers()
  const { store, remote, read, emit, machine, state } = remoteFleet()
  onTestFinished(remote.dispose)
  await store.refreshLocal()
  expect(store.canManageCatalog).toBe(true)
  read.mockRejectedValueOnce(new Error("Read timed out"))
  await store.refreshLocalCatalog({ background: true })
  expect(store.catalogError).toBe("Read timed out")
  expect(store.localDesktopTarget.online).toBe(true)
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("storefront")
  expect(store.canManageCatalog).toBe(false)
  await vi.advanceTimersByTimeAsync(500)
  expect(read).toHaveBeenCalledTimes(3)
  expect(store.catalogError).toBeNull()
  expect(store.canManageCatalog).toBe(true)

  emit({ type: "connection", connected: false })
  expect(store.canManageCatalog).toBe(false)
  await store.refreshLocalCatalog()
  expect(store.canManageCatalog).toBe(false)
  remote.updateMachine(machine, true)
  expect(store.canManageCatalog).toBe(false)
  await store.waitForCatalogRefresh()
  expect(store.canManageCatalog).toBe(true)
  emit({ type: "presence", teamId: machine.teamId, machineId: machine.id, online: false })
  expect(store.canManageCatalog).toBe(false)
  await store.refreshLocal()
  expect(store.localDesktopTarget.online).toBe(false)
  expect(store.canManageCatalog).toBe(false)
  state.machines.length = 0
  remote.updateMachine(machine)
  await store.refreshLocal()
  expect(store.localDesktopTarget.error).toMatch(/no longer available/u)
  await expect(store.deleteWorkspace(workspaceId)).rejects.toThrow()
})

test("catalog retries are bounded and stop on disposal", async () => {
  vi.useFakeTimers()
  const store = setup()
  const list = vi.mocked(platformClient.catalog.list).mockRejectedValue(new Error("Catalog temporarily unavailable"))
  await store.refreshLocalCatalog()
  expect(list).toHaveBeenCalledOnce()
  expect(store.catalogError).toBe("Catalog temporarily unavailable")
  expect(store.catalogReady).toBe(false)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(list).toHaveBeenCalledTimes(5)
  list.mockResolvedValueOnce(catalogFixture())
  await store.refreshLocalCatalog()
  await store.refreshLocalCatalog()
  store.$dispose()
  await vi.advanceTimersByTimeAsync(30_000)
  expect(list).toHaveBeenCalledTimes(7)
})

test("a transient desktop target failure after catalog apply recovers without locking writes", async ({ onTestFinished }) => {
  vi.useFakeTimers()
  const { store, remote, read, machine } = remoteFleet()
  onTestFinished(remote.dispose)
  await store.refreshLocal()
  expect(store.canManageCatalog).toBe(true)

  // Reproduce refreshViews ordering: catalog applies first and resets retries,
  // then the concurrent presence read fails without a follow-up notification.
  const hold = pendingCatalog()
  read.mockReturnValueOnce(hold.promise)
  const pendingTarget = Promise.withResolvers<never>()
  const desktop = vi.spyOn(getClient().desktop, "target").mockReturnValueOnce(pendingTarget.promise)
  const presence = store.refreshLocalDesktop({ background: true })
  const inventory = store.refreshLocalCatalog({ background: true })
  hold.resolve({ ...catalogFixture(), inventoryRevision: "11", machineName: "Remote" })
  await inventory
  expect(store.catalogReady).toBe(true)
  expect(store.localDesktopTarget.error).toBeUndefined()
  expect(store.canManageCatalog).toBe(true)
  pendingTarget.reject(new Error("Roster temporarily unavailable"))
  await presence
  expect(store.localDesktopTarget.online).toBe(true)
  expect(store.localDesktopTarget.error).toMatch(/Roster temporarily unavailable/u)
  expect(store.canManageCatalog).toBe(false)

  desktop.mockResolvedValue({ id: machine.id, name: "Remote", online: true, desktop: false })
  await vi.advanceTimersByTimeAsync(500)
  await flushPromises()
  expect(store.localDesktopTarget.error).toBeUndefined()
  expect(store.canManageCatalog).toBe(true)
})

test("desktop target failures keep capped retries while the machine stays online", async ({ onTestFinished }) => {
  vi.useFakeTimers()
  const { store, remote, machine } = remoteFleet()
  onTestFinished(remote.dispose)
  await store.refreshLocal()
  const desktop = vi.spyOn(getClient().desktop, "target").mockRejectedValue(new Error("Presence admission aborted"))
  await store.refreshLocalDesktop({ background: true })
  expect(store.localDesktopTarget.online).toBe(true)
  expect(store.canManageCatalog).toBe(false)
  await vi.advanceTimersByTimeAsync(30_000)
  // One initial attempt plus more than the previous hard stop of four retries.
  expect(desktop.mock.calls.length).toBeGreaterThan(5)
  desktop.mockResolvedValue({ id: machine.id, name: "Remote", online: true, desktop: false })
  await vi.advanceTimersByTimeAsync(4_000)
  await flushPromises()
  expect(store.localDesktopTarget.error).toBeUndefined()
  expect(store.canManageCatalog).toBe(true)
})

test("a recovered pending refresh keeps a remote machine online", async () => {
  configureClient({ ...getClient(), target: { id: "remote-machine", local: false } })
  const store = setup()
  store.localDesktopTarget.online = true
  const pending = Promise.withResolvers<CatalogSnapshot>()
  const list = vi.mocked(platformClient.catalog.list).mockReturnValueOnce(pending.promise)
  const loading = store.refreshLocalCatalog()
  const notified = store.refreshLocalCatalog()
  pending.reject(new Error("Catalog temporarily unavailable"))
  await Promise.all([loading, notified])
  expect(list).toHaveBeenCalledTimes(2)
  expect(store.localDesktopTarget.online).toBe(true)
  expect(store.catalogError).toBeNull()
  expect(store.canManageCatalog).toBe(true)
})

test("catalog notifications keep the loaded workspace and title stable while a background request is pending", async () => {
  const store = setup()
  const initial = pendingCatalog()
  vi.mocked(platformClient.catalog.list).mockReturnValueOnce(initial.promise)
  const loading = store.refreshLocalCatalog()
  expect(store.catalogLoading).toBe(true)
  expect(store.findWorkspace(workspaceId)).toBeNull()
  initial.resolve(catalogFixture())
  await loading
  const workspace = store.findWorkspace(workspaceId)!.workspace
  expect(store.catalogLoading).toBe(false)
  const background = pendingCatalog()
  vi.mocked(platformClient.catalog.list).mockReturnValueOnce(background.promise)
  changed()
  expect(store.catalogLoading).toBe(false)
  expect(store.findWorkspace(workspaceId)!.workspace).toBe(workspace)
  expect(store.newSessionTarget!.workspace!.id).toBe(workspaceId)
  const updated = catalogFixture()
  updated.workspaces[0]!.name = "Updated by another client"
  background.resolve(updated)
  await vi.waitFor(() => expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("Updated by another client"))
  expect(store.catalogLoading).toBe(false)
})

test("background failure and recovery retain visible content without hiding the error or enabling writes early", async () => {
  const store = setup()
  await store.refreshLocalCatalog()
  vi.mocked(platformClient.catalog.list).mockRejectedValueOnce(new Error("Connection lost"))
  await store.refreshLocalCatalog()
  expect(store.catalogError).toBe("Connection lost")
  expect(store.canManageCatalog).toBe(false)
  const recovery = pendingCatalog()
  vi.mocked(platformClient.catalog.list).mockReturnValueOnce(recovery.promise)
  const refreshing = store.refreshLocalCatalog()
  expect(store.catalogLoading).toBe(false)
  expect(store.catalogError).toBe("Connection lost")
  expect(store.canManageCatalog).toBe(false)
  expect(store.findWorkspace(workspaceId)?.workspace.name).toBe("storefront")
  recovery.resolve(catalogFixture())
  await refreshing
  expect(store.catalogError).toBeNull()
  expect(store.canManageCatalog).toBe(true)
})

test("selecting a different machine starts with its own initial loading state and no previous workspace", async () => {
  const first = setup()
  await first.refreshLocalCatalog()
  const host = getClient()
  configureClient({ ...host, target: { id: "another-machine", local: false } })
  try {
    setActivePinia(createPinia())
    const next = setup()
    const initial = pendingCatalog()
    vi.mocked(platformClient.catalog.list).mockReturnValueOnce(initial.promise)
    const loading = next.refreshLocalCatalog()
    expect(next.targetId).toBe("another-machine")
    expect(next.catalogLoading).toBe(true)
    expect(next.catalogIdentity).toBeNull()
    expect(next.findWorkspace(workspaceId)).toBeNull()
    expect(first.findWorkspace(workspaceId)?.workspace.name).toBe("storefront")
    initial.resolve({ teamId: "2", machineId: "3", machineName: "another", workspaces: [], sessions: [], sessionIds: [] })
    await loading
    expect(next.catalogLoading).toBe(false)
    expect(next.catalogIdentity).toEqual({ teamId: "2", machineId: "3" })
  } finally { configureClient(host) }
})

test("explicit session workspaceId maps to its project while standalone sessions stay under the machine", async () => {
  const store = setup()
  const agents = useAgentSessionsStore()
  const session = agentSnapshot().session
  agents.sessions = {
    [sessionId]: { ...session, id: sessionId, workspaceId },
    loose: { ...session, id: "loose", workspaceId: undefined },
    premapped: { ...session, id: "premapped", workspaceId },
  }
  await store.refreshLocalCatalog()
  expect(store.machines[0]!.sessions.map(item => item.id)).toEqual(["loose"])
  expect(store.findSession(sessionId)?.workspace?.id).toBe(workspaceId)
  expect(store.findSession(sessionId)?.session.title).toBe(session.title)
  expect(store.findSession("premapped")?.workspace?.id).toBe(workspaceId)
})

test("a personal history link keeps its worktree and restores the original machine location in classic mode", async () => {
  const mode = useWorkspaceAgentMode()
  const catalog = catalogFixture()
  catalog.sessions.push({ id: "legacy-tree", sessionId: "legacy", directories: [{ path: "/code/web" }] })
  vi.mocked(platformClient.catalog.list).mockResolvedValue(catalog)
  const history = vi.fn(async () => ({ links: { legacy: workspaceId } }))
  configureClient({ ...getClient(), superAgent: mockSuperAgentApi({ history }) })
  try {
    const store = setup()
    useAgentSessionsStore().sessions.legacy = { ...agentSnapshot().session, id: "legacy", workspaceId: undefined }
    await store.refreshLocalCatalog()
    expect(history).not.toHaveBeenCalled()
    expect(store.findSession("legacy")?.workspace).toBeUndefined()
    mode.value = true
    await vi.waitFor(() => expect(store.findSession("legacy")?.workspace?.id).toBe(workspaceId))
    expect(store.findSession("legacy")?.worktree?.id).toBe("legacy-tree")
    expect(store.machines[0]!.sessions.some(s => s.id === "legacy")).toBe(false)
    mode.value = false
    expect(store.findSession("legacy")?.workspace).toBeUndefined()
    expect(store.findSession("legacy")?.worktree?.id).toBe("legacy-tree")
    expect(useAgentSessionsStore().sessions.legacy!.workspaceId).toBeUndefined()
  } finally { mode.value = false }
})
